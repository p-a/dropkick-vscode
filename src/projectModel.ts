import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { DropkickConfig } from "./config";
import type { BuildResult } from "./builder";
import type { ExecutionCase } from "./executionTest";

export const version = 1;
export type Suite = { root: string; entry: string; config: DropkickConfig; entries: string[] };
export async function discover(
  root: string,
  config: DropkickConfig,
  explicit: string[] = [],
): Promise<Suite[]> {
  let entries = config.entryFile && !explicit.length ? [config.entryFile] : [];
  if (!entries.length) {
    const files = await fs.readdir(root, { withFileTypes: true });
    if (!explicit.length && files.some((f) => f.isFile() && f.name === "main.asm")) entries = ["main.asm"];
    else {
      const visit = async (dir: string): Promise<void> => {
        for (const item of await fs.readdir(dir, { withFileTypes: true })) {
          const file = path.join(dir, item.name);
          if (item.isDirectory() && !["node_modules", ".git", "build"].includes(item.name) && file!==path.resolve(root,config.outputDir))
            await visit(file);
          if (item.isFile() && item.name.endsWith(".asm")) entries.push(file);
        }
      };
      await visit(root);
    }
  }
  // A runner filter selects suites, while validation still needs to recognize
  // test cases belonging to other project entries.
  const paths = (files: string[]) => [...new Set(files.map((f) => path.resolve(root, f)))].sort();
  const selected = paths(explicit.length ? explicit : entries);
  entries = paths([...entries, ...explicit, ...(config.entryFile ? [config.entryFile] : [])]);
  return selected.map((entry) => ({ root, entry, config, entries }));
}

function object(value: unknown, label: string, keys?: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(label + " must be an object");
  for (const key of Object.keys(value))
    if (keys && !keys.includes(key)) throw Error("Unknown " + label + " property " + key);
}
// JSON.parse validates the input first. Associate opening delimiters with their
// objects in source order, including identical cases and strings containing braces.
function locations(text: string, root: unknown) {
  const result = new WeakMap<object, { line: number; column: number }>();
  const stack: unknown[] = [root];
  let line = 0,
    base = 0;
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s,{}\[\]:"]+|\n/g)) {
    const raw = token[0];
    if (raw === "\n") {
      line++;
      base = token.index! + 1;
      continue;
    }
    if (raw === "]" || raw === "}" || raw === "," || raw === ":") continue;
    if (raw.startsWith('"') && /^\s*:/.test(text.slice(token.index! + raw.length))) continue;
    const obj = stack.pop();
    if (obj && typeof obj === "object") {
      result.set(obj, { line, column: token.index! - base });
      // Object.keys reorders integer keys. Test objects use named keys.
      const children = Object.values(obj);
      for (let n = children.length - 1; n >= 0; n--) stack.push(children[n]);
    }
  }
  return result;
}
export function specification(text: string, suite: Suite): ExecutionCase[] {
  const spec: unknown = JSON.parse(text);
  object(spec, "test file", ["version", "execution"]);
  if (spec.version !== undefined && spec.version !== version) throw Error("Unsupported test format");
  if (!Array.isArray(spec.execution)) throw Error("Expected execution array");
  const positions = locations(text, spec);
  const tests: ExecutionCase[] = [];

  const allowed = [
    "entry",
    "name",
    "start",
    "stop",
    "maxCycles",
    "registers",
    "memory",
    "initial",
    "initialMemory",
    "backend",
    "measuredCycles",
    "performance",
    "goldenSha256",
    "snapshots",
    "raster",
    "screenSha256",
    "timeoutMs",
    "maxSteps",
  ];
  for (const base of spec.execution) {
    object(base, "execution", [...allowed, "cases"]);
    if (typeof base.name !== "string" || !base.name.trim()) throw Error("Expected test name");
    if (base.cases !== undefined && (!Array.isArray(base.cases) || !base.cases.length))
      throw Error("Expected nonempty cases");
    for (const [index, variant] of (Array.isArray(base.cases) ? base.cases : [{}]).entries()) {
      object(variant, "case", allowed);
      const test = { ...base, ...variant };
      if (variant.name !== undefined && (typeof variant.name !== "string" || !variant.name.trim()))
        throw Error("Expected case name");
      if (base.cases) test.name = base.name + " / " + (variant.name ?? String(index + 1));
      if (
        test.backend !== undefined &&
        test.backend !== "headless" &&
        test.backend !== "vice" &&
        test.backend !== "both"
      )
        throw Error("Invalid backend");
      for (const field of ["screenSha256", "goldenSha256"])
        if (
          test[field] !== undefined &&
          (typeof test[field] !== "string" || !/^[a-f0-9]{64}$/.test(test[field]))
        )
          throw Error("Invalid SHA-256 " + field);
      if (test.snapshots !== undefined) {
        if (!Array.isArray(test.snapshots) || !test.snapshots.length) throw Error("Expected snapshots");
        const valid = (v: unknown): v is number[] =>
          Array.isArray(v) &&
          v.length > 0 &&
          v.length <= 65536 &&
          v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
        for (const s of test.snapshots) {
          object(s, "snapshot", ["address", "bytes", "mask"]);
          if (
            !["string", "number"].includes(typeof s.address) ||
            !valid(s.bytes) ||
            (s.mask !== undefined && (!valid(s.mask) || s.bytes.length !== s.mask.length))
          )
            throw Error("Invalid snapshot bytes or mask");
        }
      }
      if (test.raster !== undefined) {
        object(test.raster, "raster", ["minLine", "maxLine", "frames"]);
        if (
          !Object.keys(test.raster).length ||
          Object.entries(test.raster).some(
            ([k, v]) => typeof v !== "number" || !Number.isInteger(v) || v < 0 || (k !== "frames" && v > 311),
          )
        )
          throw Error("Invalid raster expectation");
      }
      if ((test.raster || test.screenSha256) && test.backend !== undefined && test.backend !== "vice")
        throw Error("Screen and raster tests require VICE");
      if (test.performance !== undefined) {
        const p = test.performance;
        object(p, "performance", ["maxCycles", "maxBytes", "baseline", "runs", "regressionTolerance"]);
        if (p.maxBytes === undefined && p.maxCycles === undefined && p.baseline === undefined)
          throw Error("Missing performance budget");
        if (p.baseline !== undefined && (typeof p.baseline !== "string" || !p.baseline.trim()))
          throw Error("Invalid baseline");
        for (const [k, n] of Object.entries(p))
          if (
            k !== "baseline" &&
            (typeof n !== "number" ||
              !Number.isFinite(n) ||
              n < (k === "runs" ? 1 : 0) ||
              n > (k === "runs" ? 20 : k === "regressionTolerance" ? 1 : 1e9) ||
              (k !== "regressionTolerance" && !Number.isInteger(n)))
          )
            throw Error("Invalid " + k);
        if (p.regressionTolerance !== undefined && !p.baseline) throw Error("Tolerance requires a baseline");
      }
      for (const [k, max] of Object.entries({
        maxCycles: 1e9,
        measuredCycles: 1e9,
        timeoutMs: 120000,
        maxSteps: 100000,
      })) {
        const n = test[k];
        if (
          n !== undefined &&
          (typeof n !== "number" || !Number.isInteger(n) || n < (k.endsWith("Cycles") ? 0 : 1) || n > max)
        )
          throw Error("Invalid " + k);
      }
      for (const k of ["registers", "initial", "memory", "initialMemory"]) {
        const obj = test[k];
        if (obj === undefined) continue;
        object(obj, k, k === "initial" || k === "registers" ? ["A", "X", "Y", "SP", "P"] : undefined);
        for (const [key, n] of Object.entries(obj)) {
          if (
            !key ||
            !(
              (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255) ||
              (typeof n === "string" &&
                /^(?:\$[0-9a-f]{1,2}|\d{1,3})$/i.test(n) &&
                Number(n.replace("$", "0x")) <= 255)
            )
          )
            throw Error("Invalid byte in " + k);
        }
      }
      if (
        test.entry !== undefined &&
        (typeof test.entry !== "string" || !suite.entries.includes(path.resolve(suite.root, test.entry)))
      )
        throw Error("Unmatched test entry " + test.entry);
      if (test.start === undefined || test.stop === undefined)
        throw Error("Missing start or stop for " + test.name);
      if (
        !test.goldenSha256 &&
        !test.raster &&
        !test.snapshots &&
        !test.screenSha256 &&
        !test.performance &&
        test.backend !== "both" &&
        test.maxCycles === undefined &&
        test.measuredCycles === undefined &&
        ![test.memory, test.registers].some((obj) => obj && Object.keys(obj).length)
      )
        throw Error("No expectations for " + test.name);
      if (test.backend === "headless" && test.timeoutMs !== undefined)
        throw Error("Use maxSteps for headless tests");
      if (
        test.backend === "headless" &&
        !test.snapshots &&
        !test.performance &&
        test.measuredCycles === undefined &&
        !test.memory &&
        !test.registers
      )
        throw Error("Headless tests require runtime expectations");
      if (!test.entry || path.resolve(suite.root, String(test.entry)) === suite.entry)
        tests.push({
          ...test,
          location: positions.get(base.cases ? variant : base),
        } as unknown as ExecutionCase);
    }
  }
  return tests;
}

export function buildRecord(result: BuildResult, config: DropkickConfig, elapsed: number) {
  const a = result.assembly;
  const prg =
    result.ok && result.prgBytes && result.prgBytes.length <= 65538 ? result.prgBytes.slice() : undefined;
  const digest = prg && createHash("sha256").update(prg).digest("hex");
  return {
    version,
    target: config.buildTarget,
    segments: a?.snapshot?.blocks.reduce<Record<string, number>>((out, b) => {
      out[b.segment] = (out[b.segment] ?? 0) + b.size;
      return out;
    }, Object.create(null)),
    digest,
    sessionId: a?.session?.id,session:a?.session,
    prg,
    entry: result.entryPath,
    profile: config.profile,
    backend: result.backend,
    elapsed,
    ok: result.ok,
    dependencies: a?.loadedFiles,
    artifacts: [
      result.prgPath,
      result.symPath,
      result.vsPath,
      ...(a?.files.map((f) => path.resolve(result.outDir, f.name)) ?? []),
    ].filter(Boolean),
    size: result.prgBytes?.length,
    diagnostics: result.diagnostics.length,
    created: Date.now(),
  };
}
export const history: ReturnType<typeof buildRecord>[] = [];

export function changes(a: Uint8Array, b: Uint8Array) {
  const load = (bytes: Uint8Array) => bytes[0] + 256 * bytes[1];
  const begin = load(a),
    other = load(b);
  const out: { address: number; before?: number; after?: number }[] = [];
  for (
    let address = Math.min(begin, other);
    address < Math.max(begin + a.length - 2, other + b.length - 2);
    address++
  ) {
    const before = address >= begin ? a[address - begin + 2] : undefined;
    const after = address >= other ? b[address - other + 2] : undefined;
    if (before !== after) out.push({ address, before, after });
  }
  return out;
}
