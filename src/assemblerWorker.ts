// Runs the bundled assembler in a thread of its own, because a program can take seconds.
import { parentPort } from "node:worker_threads";
import type { DropkickConfig } from "./config";
import { AssemblySnapshot, DropkickDiagnostic, DropkickLineTable, DropkickWasm } from "../vendor/dropkick.mjs";

/** Start with a new program, or else add files to the current one. Both assemble it. */
export interface AssembleRequest {
  program?: Pick<DropkickConfig, "strictKickass" | "seed" | "cmdLineVars"> & {
    collectTests:boolean;
    wasm: Uint8Array;
    entryPath: string;
    defines: string[];
    libDirs: string[];
    plugins: Array<{ name: string | null; bytes: Uint8Array }>;
  };
  files: Array<[path: string, data: string | Uint8Array]>;
}

export interface AssembleReply {
  output?: {
    prg: Uint8Array;
    snapshot: AssemblySnapshot;
    files: Array<{ name: string; bytes: Uint8Array }>;
    symText: string;
    /** Of the default output, and then of each of `files` */
    lineTables: DropkickLineTable[];
  };
  /** Set if there is no output */
  error?: string;
  diagnostics?: DropkickDiagnostic[];
  crashed?: boolean;
  log: string;
  /** The files that Dropkick looked for */
  lookups: { found: string[]; missing: string[] };
}

let dropkick: DropkickWasm;
let entryPath: string;

/** Every program gets an instance of its own, so that a crash can't affect the next one. */
async function startProgram(program: NonNullable<AssembleRequest["program"]>): Promise<void> {
  dropkick = await DropkickWasm.instantiate(program.wasm);
  entryPath = program.entryPath;
  dropkick.enableListing();
  dropkick.collectTests(program.collectTests);
  dropkick.setStrictKickass(program.strictKickass);
  if (program.seed != null) dropkick.setSeed(BigInt(program.seed));
  Object.entries(program.cmdLineVars).forEach(([key, value]) => dropkick.addCmdLineVar(key, value));
  program.defines.forEach((name) => dropkick.addDefine(name));
  program.libDirs.forEach((dir) => dropkick.addLibDir(dir));
  program.plugins.forEach(({ name, bytes }) => {
    try {
      dropkick.registerWasmPlugin(bytes, name);
    } catch {
      // Dropkick reports the plugin as unknown if the program uses it
    }
  });
}

function assemble(): AssembleReply {
  try {
    const prg = dropkick.assemble(entryPath);
    const files = dropkick.lastFiles();
    return {
      output: {
        prg,
        snapshot: dropkick.lastSnapshot()!,
        files,
        symText: dropkick.lastSymbols(),
        lineTables: [dropkick.lastLines(), ...files.map((_, i) => dropkick.lastLines(i))],
      },
      diagnostics: dropkick.lastDiagnostics(),
      log: dropkick.lastLog(),
      lookups: dropkick.lastLookups(),
    };
  } catch (err) {
    const { name, message } = err as Error;
    const crashed = name === "RuntimeError" || name === "RangeError"; // a WASM trap
    return {
      error: message,
      diagnostics: crashed ? [] : dropkick.lastDiagnostics(),
      crashed,
      log: crashed ? "" : dropkick.lastLog(),
      lookups: crashed ? { found: [], missing: [] } : dropkick.lastLookups(),
    };
  }
}

parentPort!.on("message", async ({ program, files }: AssembleRequest) => {
  if (program) {
    await startProgram(program);
  }
  files.forEach(([path, data]) => dropkick.addFile(path, data));
  parentPort!.postMessage(assemble());
});
