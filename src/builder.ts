import {analysis,extractSourceImports} from "./symbolIndex";
import {nativeReport,inspectReport} from "./nativeReport";
import {remember} from "./projectTools";
import {engineVersion} from "./kit";
import {promisify} from "node:util";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { assemblyOptionsError, DropkickConfig, resolveLibDirs } from "./config";
import {
  normalizePosixPath,
  ParsedDiagnostic,
  parseDiagnostics,
  parseWarnings,
} from "./diagnosticsParser";
import { locateMissingImports } from "./missingImports";
import { OutputFile, writeOutputFiles } from "./outputFiles";
import { formatViceSymbolsFromSym } from "./viceSymbols";
import { DropkickWasmHost, WasmAssembleResult } from "./wasmHost";

export interface BuildResult {
  /** Reuse the exact assembly that produced the output, including random macros. */
  assembly?: WasmAssembleResult;
  ok: boolean;
  backend: "cli" | "wasm";
  entryPath: string;
  outDir: string;
  /** The PRG to run. Unset if the build failed or wrote no `.prg` file. */
  prgPath?: string;
  vsPath: string;
  symPath?: string;
  prgBytes?: Uint8Array;
  symText?: string;
  diagnostics: ParsedDiagnostic[];
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      return true;
    }
    await fs.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find the program of `dropkick.executablePath`: a path in the workspace, or a name on PATH. */
async function findConfiguredCli(
  setting: string,
  workspaceRoot?: string,
): Promise<string | undefined> {
  const isPath = path.isAbsolute(setting) || /[\\/]/.test(setting);
  const file = isPath && workspaceRoot ? path.resolve(workspaceRoot, setting) : setting;
  const names = process.platform === "win32" && !path.extname(file) ? [`${file}.exe`, file] : [file];
  for (const name of names) {
    const found = isPath
      ? (await isExecutableFile(name)) && name
      : await findOnPath(name);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * Locate the native `dropkick` CLI binary via explicit setting, PATH, or local Cargo target paths.
 */
export async function findDropkickCli(
  config: DropkickConfig,
  workspaceRoot?: string,
): Promise<string | undefined> {
  if(vscode.workspace.isTrusted===false)return undefined;
  if (config.executablePath) {
    return findConfiguredCli(config.executablePath, workspaceRoot);
  }

  const onPath = await findOnPath(process.platform === "win32" ? "dropkick.exe" : "dropkick");
  const compatible=async(file:string)=>{
    try{
      const {stdout}=await promisify(execFile)(file,["--version"],{timeout:2000,maxBuffer:1024});
      return stdout.trim()===engineVersion();
    }catch{return false;}
  };
  if (onPath && await compatible(onPath)) {
    return onPath;
  }

  const binaryName = process.platform === "win32" ? "dropkick.exe" : "dropkick";
  const localCandidates = [
    ...(workspaceRoot
      ? [
          path.join(workspaceRoot, "target", "release", binaryName),
          path.join(workspaceRoot, "native", "target", "release", binaryName),
        ]
      : []),
  ];

  for (const candidate of localCandidates) {
    if (await isExecutableFile(candidate) && await compatible(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

async function findOnPath(executable: string): Promise<string | undefined> {
  if (path.isAbsolute(executable)) {
    return (await isExecutableFile(executable)) ? executable : undefined;
  }
  const envPath = process.env.PATH ?? "";
  const dirs = envPath.split(path.delimiter).filter((d) => d.length > 0);
  for (const dir of dirs) {
    const candidate = path.join(dir, executable);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function runCliProcess(
  cliPath: string,
  args: string[],
  cwd: string,signal?:AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, args, { cwd, windowsHide: true,signal });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/** Only native builds read source from disk. Follow source imports in loader order. */
export async function saveDirtyDropkickDocs(entry:string, libs:string[] = []): Promise<void> {
  const dirty=new Map(vscode.workspace.textDocuments.filter(d=>d.uri.scheme==="file" && d.isDirty)
    .map(d=>[path.resolve(d.uri.fsPath),d]));
  if (!dirty.size) return;
  const queue=new Set([path.resolve(entry)]);
  for(const file of queue) {
    const doc=dirty.get(file);
    if(doc && !(await doc.save())) throw Error("Build stopped because saving failed for "+file);
    const text=doc?.getText() ?? await fs.readFile(file,"utf8").catch(()=>undefined);
    if(!text)continue;
    for(const ref of extractSourceImports(text)){
      for(const dir of [path.dirname(file),path.dirname(entry),...libs]){
        const candidate=path.resolve(dir,normalizePosixPath(ref));
        if(dirty.has(candidate)||await fs.stat(candidate).then(s=>s.isFile(),()=>false)){
          queue.add(candidate);break;
        }
      }
    }
  }
}

export interface OutputPaths {
  outDir: string;
  prgPath: string;
  vsPath: string;
  symPath: string;
}

/** Where a build of `entryPath` puts its default outputs. */
export function getOutputPaths(entryPath: string, config: DropkickConfig): OutputPaths {
  const outDir = path.resolve(path.dirname(entryPath), config.outputDir);
  const base = path.join(outDir, path.basename(entryPath, path.extname(entryPath)));
  return { outDir, prgPath: `${base}.prg`, vsPath: `${base}.vs`, symPath: `${base}.sym` };
}

/** Modification times of the PRG files in a folder and the folders in it, in nanoseconds. */
async function prgFileTimes(dir: string): Promise<Map<string, bigint>> {
  const names = (await fs.readdir(dir, { recursive: true })).filter(isPrg);
  const times = await Promise.all(
    names.map(async (name) => {
      const file = path.join(dir, name);
      const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
      return stat?.isFile() && stat.size > 2n ? ([file, stat.mtimeNs] as const) : undefined;
    }),
  );
  return new Map(times.filter((entry) => entry !== undefined));
}

function isPrg(file: string): boolean {
  return file.toLowerCase().endsWith(".prg");
}

/** The named files that a program writes, with their full paths. */
export function namedOutputs(result: WasmAssembleResult, outDir: string): OutputFile[] {
  return result.files.map(({ name, bytes }) => ({
    file: path.resolve(outDir, normalizePosixPath(name)),
    data: bytes,
  }));
}

/**
 * Prefer the default output, then the first named PRG. A two-byte load address alone
 * is a valid file in strict mode but has no program to run.
 */
function pickPrg(result: WasmAssembleResult, paths: OutputPaths): string | undefined {
  return result.prg && result.prg.length > 2
    ? paths.prgPath
    : namedOutputs(result, paths.outDir).find(({ file, data }) => isPrg(file) && data.length > 2)?.file;
}

/** Whether a file has the content that the bundled assembler gives it. */
async function isCurrent(
  file: string,
  result: WasmAssembleResult,
  paths: OutputPaths,
): Promise<boolean> {
  const expected =
    file === paths.prgPath && result.prg
      ? result.prg
      : namedOutputs(result, paths.outDir).find((output) => output.file === file)?.data;
  const actual = await fs.readFile(file).catch(() => undefined);
  return expected instanceof Uint8Array && actual !== undefined && actual.equals(expected);
}

/**
 * Find the PRG to start after a build with the native CLI, which doesn't say what it wrote.
 * If its files leave a choice, the bundled assembler knows their order and which is the default.
 */
async function findCliPrg(
  timesBefore: Map<string, bigint>,
  paths: OutputPaths,
  assemble: () => Promise<WasmAssembleResult>,
): Promise<string | undefined> {
  const times = await prgFileTimes(paths.outDir);
  const written = Array.from(times)
    .filter(([file, time]) => timesBefore.get(file) !== time)
    .sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file]) => file);
  if (written.length === 1) {
    return written[0];
  }
  const result = await assemble();
  const known = result.ok ? pickPrg(result, paths) : undefined;
  if (known && (written.includes(known) || (await isCurrent(known, result, paths)))) {
    return known;
  }
  return written.includes(paths.prgPath) ? paths.prgPath : written[0];
}

function describePrg(prgPath: string | undefined, bytes: Uint8Array | undefined): string {
  if (!prgPath || !bytes || bytes.byteLength < 2) {
    return "the program's output files (no .prg among them)";
  }
  const load = (bytes[0] | (bytes[1] << 8)).toString(16).padStart(4, "0");
  return `${prgPath} (${bytes.byteLength} bytes, load $${load})`;
}

/** Which addresses each output uses, like the CLI's `-showmem` but without the names of blocks. */
export function formatMemoryMap(result: WasmAssembleResult, paths: OutputPaths): string {
  const outputs = [
    ...(result.prg ? [{ index: -1, name: path.basename(paths.prgPath) }] : []),
    ...result.files.map(({ name }, index) => ({ index, name })),
  ];
  const hex = (n: number): string => `$${n.toString(16).padStart(4, "0")}`;
  const lines = outputs.flatMap(({ index, name }) => {
    const { data } = result.lineTable!(index);
    const ranges = Array.from({ length: data.length / 5 }, (_, i) => ({
      start: data[i * 5],
      end: data[i * 5] + data[i * 5 + 1],
    }))
      .filter(({ start, end }) => end > start)
      .sort((a, b) => a.start - b.start)
      .reduce<Array<{ start: number; end: number }>>((merged, { start, end }) => {
        const last = merged.at(-1);
        if (last && start <= last.end) {
          last.end = Math.max(last.end, end);
        } else {
          merged.push({ start, end });
        }
        return merged;
      }, []);
    return [`  ${name}`, ...ranges.map(({ start, end }) => `    ${hex(start)}-${hex(end - 1)}`)];
  });
  return ["Memory Map", "----------", ...lines].join("\n");
}

export async function buildDropkickProject(
  entryPath: string,
  config: DropkickConfig,
  wasmHost: DropkickWasmHost,
  output: vscode.OutputChannel,
  workspaceRoot?: string,signal?:AbortSignal,
): Promise<BuildResult> {
  signal?.throwIfAborted();
  const paths = getOutputPaths(entryPath, config);
  const { outDir, vsPath } = paths;
  const symPath = config.emitSymbolFile ? paths.symPath : undefined;
  await fs.mkdir(outDir, { recursive: true });

  const cliPath = config.preferWasmBuild ? undefined : await findDropkickCli(config, workspaceRoot);

  if (cliPath) {
    await saveDirtyDropkickDocs(entryPath,[workspaceRoot ?? path.dirname(entryPath), ...resolveLibDirs(config, workspaceRoot)]);
    return buildWithCli({
      cliPath,
      entryPath,
      outDir,
      paths,
      vsPath,
      symPath,
      config,
      wasmHost,
      output,
      workspaceRoot,signal,
    });
  }

  if (config.executablePath && !config.preferWasmBuild) {
    const message = `\`dropkick.executablePath\` is "${config.executablePath}", but there is no such program. Using the bundled assembler instead.`;
    output.appendLine(`[dropkick] Warning: ${message}`);
    void vscode.window.showWarningMessage(message);
  }

  return buildWithWasm({
    entryPath,
    outDir,
    paths,
    vsPath,
    symPath,
    config,
    wasmHost,
    output,
    workspaceRoot,signal,
  });
}

async function buildWithCli(params: {
  cliPath: string;
  entryPath: string;
  outDir: string;
  paths: OutputPaths;
  vsPath: string;
  symPath?: string;
  config: DropkickConfig;
  wasmHost: DropkickWasmHost;
  output: vscode.OutputChannel;
  workspaceRoot?: string;signal?:AbortSignal;
}): Promise<BuildResult> {
  const { cliPath, entryPath, outDir, paths, vsPath, symPath, config } = params;
  const { wasmHost, output, workspaceRoot } = params;

  // Without `-o`, a program that only writes named files gets no empty default PRG
  const args: string[] = [entryPath, "-odir", outDir, "-vicesymbols"];

  if (config.emitSymbolFile) {
    args.push("-symbolfile");
  }
  if (config.showMemoryMap) {
    args.push("-showmem");
  }
  if (config.allowExecPlugins) {
    args.push("--allow-exec-plugins");
  }
  const problem = assemblyOptionsError(config);
  if (problem) {
    output.appendLine(problem);
    return { ok: false, backend: "cli", entryPath, outDir, vsPath, symPath,
      diagnostics: parseDiagnostics(problem, entryPath) };
  }
  const settings={strictKickass:config.strictKickass,seed:config.seed,defines:config.defines,libDirs:resolveLibDirs(config,workspaceRoot)};
  const flags=analysis().analysis({op:"compilerArgs",settings});
  if(!Array.isArray(flags))throw Error("Invalid compiler options");
  args.push(...flags);
  config.plugins.forEach((spec) => {
    args.push("-plugin", spec);
  });

  output.appendLine(`[dropkick cli] ${cliPath} ${args.join(" ")}`);
  // Keep the variable values out of the output channel.
  Object.entries(config.cmdLineVars).forEach(([name, value]) => args.push(":" + name + "=" + value));
  const cwd = workspaceRoot ?? path.dirname(entryPath);
  const timesBefore = await prgFileTimes(outDir);
  const auxiliary=[vsPath,...(symPath?[symPath]:[])];
  const stamp=(file:string)=>fs.stat(file,{bigint:true}).then(s=>s.mtimeNs,()=>undefined);
  const before=await Promise.all(auxiliary.map(stamp));
  const report=await nativeReport(cliPath,entryPath,outDir,paths.prgPath,config,cwd);
  let result:Awaited<ReturnType<typeof runCliProcess>>,assembly:WasmAssembleResult|undefined;
  try {
    if(report)args.push("--build-report",report.file);
    result=await runCliProcess(cliPath,args,cwd,params.signal);
    if(result.stdout.trim())output.appendLine(result.stdout.trimEnd());
    if(result.stderr.trim())output.appendLine(result.stderr.trimEnd());
    if(report){
      assembly=await inspectReport(
        ()=>result.code===0 ? report.load() : report.failure(),
        message=>output.appendLine("[dropkick cli] "+message),
      );
    }
  } finally {await report?.dispose()}

  if (result.code !== 0) {
    const cliDirs = [cwd, ...resolveLibDirs(config, workspaceRoot)];
    const diagnostics = await locateMissingImports(
      assembly?.diagnostics.length ? assembly.diagnostics : parseDiagnostics(result.stderr || result.stdout, entryPath),
      entryPath,
      cliDirs,
      (file) => fs.readFile(file, "utf8").catch(() => undefined),
    );
    output.appendLine(`[dropkick cli] Build failed (exit ${result.code}).`);
    return {
      ok: false,
      backend: "cli",assembly,
      entryPath,
      outDir,
      vsPath,
      symPath,
      diagnostics,
    };
  }

  const startPrg = assembly ? pickPrg(assembly,paths) : await findCliPrg(timesBefore, paths, () =>
    wasmHost.assemble(entryPath, config, workspaceRoot,params.signal),
  );
  const prgBytes = startPrg ? new Uint8Array(await fs.readFile(startPrg)) : undefined;

  let symText: string | undefined;
  if (symPath) {
    try {
      symText = await fs.readFile(symPath, "utf8");
    } catch {
      // Optional
    }
  }

  output.appendLine(`[dropkick cli] Built ${describePrg(startPrg, prgBytes)}`);

  const after=await Promise.all(auxiliary.map(stamp));
  const written=Array.from(await prgFileTimes(outDir)).filter(([file,time])=>timesBefore.get(file)!==time).map(([file])=>file);
  await remember(entryPath,outDir,[...written.filter(file=>file===startPrg||file===paths.prgPath),...auxiliary.filter((_,n)=>after[n]!==before[n])]);
  return {
    ok: true,
    backend: "cli",assembly,
    entryPath,
    outDir,
    prgPath: startPrg,
    vsPath,
    symPath,
    prgBytes,
    symText,
    diagnostics: assembly?.diagnostics??parseWarnings(result.stderr, entryPath),
  };
}

async function buildWithWasm(params: {
  entryPath: string;
  outDir: string;
  paths: OutputPaths;
  vsPath: string;
  symPath?: string;
  config: DropkickConfig;
  wasmHost: DropkickWasmHost;
  output: vscode.OutputChannel;
  workspaceRoot?: string;signal?:AbortSignal;
}): Promise<BuildResult> {
  const { entryPath, outDir, paths, vsPath, symPath, config } = params;
  const { wasmHost, output, workspaceRoot } = params;

  output.appendLine(`[dropkick wasm] Assembling ${entryPath}...`);
  const res = await wasmHost.assemble(entryPath, config, workspaceRoot,params.signal);

  if (res.log) {
    output.appendLine(res.log);
  }

  const failed = (diagnostics: ParsedDiagnostic[]): BuildResult => {
    diagnostics.forEach((d) => {
      output.appendLine(`  ${d.severity.toUpperCase()} (${d.file}:${d.line}:${d.col}): ${d.message}`);
    });
    output.appendLine("[dropkick wasm] Build failed.");
    return { ok: false, backend: "wasm", entryPath, outDir, vsPath, symPath, diagnostics };
  };
  if (!res.ok) {
    return failed(res.diagnostics);
  }

  res.diagnostics.forEach((d) => {
    output.appendLine([d.severity.toUpperCase(), d.file, d.line, d.col, d.message].join(": "));
  });
  const programs: OutputFile[] = [
    ...namedOutputs(res, outDir),
    ...(res.prg ? [{ file: paths.prgPath, data: res.prg }] : []),
  ];
  const sidecars: OutputFile[] = [
    ...(symPath ? [{ file: symPath, data: res.symText }] : []),
    { file: vsPath, data: formatViceSymbolsFromSym(res.symText) },
  ];
  try {
    params.signal?.throwIfAborted();
    await writeOutputFiles(outDir, [...programs, ...sidecars], res.loadedFiles);
    await remember(entryPath,outDir,[...programs,...sidecars].map(p=>p.file));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failed([
      { severity: "error", file: normalizePosixPath(entryPath), line: 1, col: 1, message },
    ]);
  }

  const startPrg = pickPrg(res, paths);
  const prgBytes = programs.find(({ file }) => file === startPrg)?.data as Uint8Array | undefined;
  if (config.showMemoryMap) {
    output.appendLine(formatMemoryMap(res, paths));
  }
  output.appendLine(`[dropkick wasm] Built ${describePrg(startPrg, prgBytes)}`);

  return {
    ok: true,
    backend: "wasm",
    assembly: res,
    entryPath,
    outDir,
    prgPath: startPrg,
    vsPath,
    symPath,
    prgBytes,
    symText: res.symText,
    diagnostics: res.diagnostics,
  };
}
