import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssemblySnapshot, DropkickDiagnostic } from "../vendor/dropkick.mjs";
import { sessionFor } from "./buildSession";
import { parseSymFile } from "./viceSymbols";
import { fromWasmDiagnostic, normalizePosixPath } from "./diagnosticsParser";
import type { DropkickConfig } from "./config";
import type { WasmAssembleResult } from "./wasmHost";
import { analysis } from "./symbolIndex";

export class OutputIntegrityError extends Error {}

// A report is optional metadata. Never let a verified output mismatch fall
// through to the legacy PRG picker, which could launch a changed file.
export async function inspectReport<T>(read: () => Promise<T>, warn: (message: string) => void) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof OutputIntegrityError) throw error;
    warn("Studio build report unavailable: " + String(error));
    return undefined;
  }
}
export type Capabilities = {
  product: string;
  source: string;
  analysis: number;
  execution: number;
  buildReport: number;
  features: string[];
};
export function engine() {
  return analysis().analysis({ op: "capabilities" }) as Capabilities;
}
export function accepts(other: Capabilities) {
  const own = engine();
  return (
    other?.analysis === own.analysis &&
    other.execution === own.execution &&
    other.buildReport === own.buildReport &&
    own.features.every((f) => other.features?.includes(f))
  );
}
type Digest = { size: number; sha256: string };
type Report = {
  log: string;
  artifacts: { path: string; sha256: string }[];
  version: number;
  engine: Capabilities;
  ok: boolean;
  inputs: Record<string, string>;
  named: (Digest & { name: string })[];
  default: Digest;
  diagnostics: DropkickDiagnostic[];
  snapshot: AssemblySnapshot;
  symText: string;
  lines: { calls: number[]; files: string[]; tables: number[][] };
};
export async function nativeReport(
  cli: string,
  entry: string,
  outDir: string,
  prgPath: string,
  config: DropkickConfig,
  cwd: string,
) {
  // An explicitly configured older CLI can still build without Studio metadata.
  let capabilities: Capabilities;
  try {
    const { stdout } = await promisify(execFile)(cli, ["--capabilities"], {
      timeout: 2500,
      maxBuffer: 16384,
      windowsHide: true,
    });
    capabilities = JSON.parse(stdout);
  } catch {
    return;
  }
  if (!accepts(capabilities)) return;
  const dir = await fs.mkdtemp(path.join(tmpdir(), "dropkick-report-"));
  const file = path.join(dir, "build.json");
  // CLI working-directory fallbacks can be relative. Resolve them before
  // constructing the session so source links and IDs agree with the WASM host.
  const source = (name: string) =>
    name && !name.startsWith("<") ? normalizePosixPath(path.resolve(cwd, name)) : name;
  function parse(text: string): Report {
    const r: Report = JSON.parse(text);
    r.inputs = Object.fromEntries(Object.entries(r.inputs).map(([f, digest]) => [source(f), digest]));
    for (const d of r.diagnostics) d.file = source(d.file);
    if (r.ok) {
      r.lines.files = r.lines.files.map(source);
      const s = r.snapshot;
      for (const rows of [
        s.checks,
        Object.values(s.definitions),
        s.listing,
        s.emissions,
        s.blocks,
        s.source,
      ]) {
        for (const row of rows) row.file = source(row.file);
      }
    }
    return r;
  }
  return {
    file,
    dispose: () => fs.rm(dir, { recursive: true, force: true }),
    async failure(): Promise<WasmAssembleResult | undefined> {
      const text = await fs.readFile(file, "utf8").catch(() => undefined);
      if (!text) return;
      const r = parse(text);
      if (r.ok || r.version !== 1 || !accepts(r.engine) || r.engine.source !== capabilities.source) return;
      const entryPath = normalizePosixPath(entry);
      return {
        ok: false,
        entryPath,
        files: [],
        loadedFiles: Object.keys(r.inputs),
        inputHashes: r.inputs,
        symText: "",
        parsedSym: parseSymFile(""),
        diagnostics: r.diagnostics.map((d) => fromWasmDiagnostic(d, entryPath)),
        execPlugins: [],
        log: r.log,
      };
    },
    async load(): Promise<WasmAssembleResult> {
      const r = parse(await fs.readFile(file, "utf8"));
      if (!r.ok || r.version !== 1 || !accepts(r.engine) || r.engine.source !== capabilities.source)
        throw Error("Incompatible Dropkick build report");
      const read = async (name: string, d: Digest) => {
        const target = path.resolve(outDir, name),
          relative = path.relative(outDir, target);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
          throw new OutputIntegrityError("Output outside build directory");
        const bytes = await fs.readFile(target).catch(() => {
          throw new OutputIntegrityError("Build output unavailable during inspection: " + name);
        });
        if (bytes.length !== d.size || createHash("sha256").update(bytes).digest("hex") !== d.sha256)
          throw new OutputIntegrityError("Build output changed before inspection: " + name);
        return bytes;
      };
      const files = await Promise.all(
        r.named.map(async (d) => ({ name: d.name, bytes: await read(d.name, d) })),
      );
      const emitted = r.artifacts.some(
        (a) => path.resolve(a.path) === path.resolve(prgPath) && a.sha256 === r.default.sha256,
      );
      const prg =
        emitted && (r.default.size > 2 || !files.length) ? await read(prgPath, r.default) : undefined;
      const entryPath = normalizePosixPath(entry);
      const calls = Uint32Array.from(r.lines.calls);
      return {
        ok: true,
        entryPath,
        files,
        prg,
        snapshot: r.snapshot,
        listing: r.snapshot.listing,
        session: sessionFor(entryPath, config, r.inputs, prg ?? new Uint8Array(2), files, r.snapshot),
        loadedFiles: Object.keys(r.inputs),
        inputHashes: r.inputs,
        symText: r.symText,
        parsedSym: parseSymFile(r.symText),
        diagnostics: r.diagnostics.map((d) => fromWasmDiagnostic(d, entryPath)),
        execPlugins: [],
        log: r.log,
        lineTable: (index = -1) => ({
          calls,
          files: r.lines.files,
          data: Uint32Array.from(r.lines.tables[index + 1] ?? []),
        }),
      };
    },
  };
}
