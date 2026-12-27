import {Video,geometry} from "./machineState";
import { divergence } from "./studioAnalysis";
import { exportTrace } from "./trace";
import { headless, viceBackend } from "./emulator";
import { hex } from "./hardware";
import { sha, checkSnapshots, SnapshotCheck } from "./regression";
import { measure } from "./measurements";
import { analyze, pc } from "./execution";
import type { WasmAssembleResult } from "./wasmHost";
type Value = number | string;
export interface ExecutionCase {
  location?: { line: number; column: number };
  name: string;
  goldenSha256?: string;
  snapshots?: SnapshotCheck[];
  screenSha256?: string;
  raster?: { minLine?: number; maxLine?: number; frames?: number };

  start: Value;
  stop: Value;
  registers?: Record<string, Value>;
  memory?: Record<string, Value>;
  maxCycles?: number;
  measuredCycles?: number;
  backend?: "vice" | "headless" | "both";
  performance?: {
    maxCycles?: number;
    maxBytes?: number;
    baseline?: string;
    runs?: number;
    regressionTolerance?: number;
  };
  timeoutMs?: number;
  maxSteps?: number;
  initial?: Record<string, Value>;
  initialMemory?: Record<string, Value>;
}
function value(n: Value, max = 65535) {
  const v =
    typeof n === "number"
      ? n
      : typeof n === "string" && /^(?:\$[\da-f]+|\d+)$/i.test(n)
        ? Number(n.replace("$", "0x"))
        : NaN;
  if (!Number.isInteger(v) || v < 0 || v > max) throw Error("Invalid test value " + n);
  return v;
}

export function needsExecution(test:ExecutionCase){
  return !!(test.raster||test.screenSha256||test.snapshots||test.performance||test.backend==="both"||
    test.measuredCycles!==undefined||Object.keys(test.memory??{}).length||Object.keys(test.registers??{}).length);
}

export async function execute(
  test: ExecutionCase,
  result: WasmAssembleResult,
  vice?: string,
  baseline?: { cycles: number; bytes: number },
  signal?: AbortSignal,
  override?: import("./emulator").Emulator,
  forceTrace = false,
  ntsc:Video = false,
) {
  signal?.throwIfAborted();
  const addr = (v: Value) => value(typeof v === "string" ? (result.parsedSym.flat.get(v) ?? v) : v);
  const start = addr(test.start),
    stop = addr(test.stop);
  const failures: string[] = [];
  const golden = result.prg && sha(result.prg);
  if (test.goldenSha256 && test.goldenSha256 !== golden)
    failures.push("Golden PRG mismatch. Actual " + (golden ?? "missing PRG"));


  if (test.maxCycles !== undefined) {
    if (result.snapshot?.truncated) throw Error("Timing unavailable for truncated listing");
    const code = result.snapshot!.emissions;
    const selected = code.filter((i) => pc(i) >= start && pc(i) < stop).sort((a, b) => pc(a) - pc(b));
    if (!selected.length || pc(selected[0]) !== start || !code.some((i) => pc(i) === stop))
      throw Error("Budget needs instruction boundaries");
    const cost = analyze(selected, code, result.snapshot!.blocks, stop);
    if (cost.unknown || cost.max > value(test.maxCycles, Number.MAX_SAFE_INTEGER))
      failures.push(cost.unknown || "Worst path " + cost.max + " cycles exceeds " + test.maxCycles);
  }

  if (
    !needsExecution(test)
  ) {
    if (test.maxCycles === undefined && !test.goldenSha256) throw Error("No expectations");
    return { golden, failure: failures.join("\n") };
  }
  const backend =
    override ??
    (test.backend === "headless" || test.backend === "both"
      ? headless
      : vice
        ? viceBackend(vice)
        : undefined);
  if (!backend) throw Error("Set a VICE executable to run register or memory tests");
  const bytes = result.prg;
  if (!bytes || bytes.length < 3) throw Error("Execution tests need a default PRG");
  const load = bytes[0] + 256 * bytes[1];
  if (
    load + bytes.length - 2 > 65536 ||
    [start, stop].some((v) => v < load || v >= load + bytes.length - 2) ||
    start === stop
  )
    throw Error("Invalid PRG test range");

  const observe = Object.keys(test.memory ?? {}).map(addr);
  for (const s of test.snapshots ?? []) {
    const from = addr(s.address);
    if (from + s.bytes.length > 65536) throw Error("Snapshot exceeds RAM");
    s.bytes.forEach((_, n) => observe.push(from + n));
  }
  const perf = test.performance;
  const request: import("./emulator").Request = {
    ntsc,
    screenshot: !!test.screenSha256,
    signal,
    prg: Array.from(bytes),
    start,
    stop,
    observe,
    trace:
      forceTrace ||
      !!process.env.DROPKICK_TRACE_DIR ||
      !!(test.raster || test.screenSha256) ||
      !!perf ||
      test.backend === "both" ||
      test.measuredCycles !== undefined ||
      test.maxSteps !== undefined,
    initial: Object.fromEntries(Object.entries(test.initial ?? {}).map(([k, v]) => [k, value(v, 255)])),
    memory: Object.entries(test.initialMemory ?? {}).map(([a, n]) => [addr(a), value(n, 255)]),
    timeout: test.timeoutMs ?? 10000,
    limit: test.maxSteps ?? 50000,
  };
  if (test.backend === "both") request.initial = { A: 0, X: 0, Y: 0, SP: 255, ...request.initial };
  const run = await backend.run(request);
  if (process.env.DROPKICK_TRACE_DIR && run.trace.length) {
    const path = await import("node:path");
    const fs = await import("node:fs/promises");
    const dir = process.env.DROPKICK_TRACE_DIR;
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(
      dir,
      test.name.replace(/[^a-z0-9_-]/gi, "_").slice(0, 64) +
        "-" +
        (await import("node:crypto")).randomUUID() +
        ".jsonl",
    );
    await exportTrace(file, run.trace, {
      standard: backend === headless ? "flat" : geometry(ntsc).name,
      revision: result.session?.id,
      origins: Object.fromEntries(
        (result.snapshot?.emissions ?? []).map((e) => [pc(e), { file: e.file, line: e.line + 1 }]),
      ),
    });
  }
  const samples: number[] = [];
  let differential: { headless?: number; vice?: number } | undefined;
  const validate = async (sample: typeof run, n: number) => {
    if (test.backend === "both") {
      try {
        if (!vice) throw Error("Set a VICE executable for differential tests");
        const other = await viceBackend(vice).run(request);
        differential = { headless: sample.cycles, vice: other.cycles };
        for (const k of ["A", "X", "Y", "SP", "PC"])
          check("VICE " + k, other.registers[k], sample.registers[k]);
        // VICE can retain the stacked B bit after PLP. Compare the six live
        // status flags, keeping raw bytes available in traces and diagnostics.
        const expected = test.registers?.P === undefined ? sample.registers.P : value(test.registers.P, 255);
        checkStatus("VICE P", other.registers.P, expected);
        for (const a of observe) check("VICE " + hex(a), other.ram[a], sample.ram[a]);
        const first = divergence(sample.trace, other.trace);
        if (first !== null) {
          const at = (row?: import("./machineState").TraceStep) => (row ? hex(row[0]) : "end");
          failures.push(
            "Run " +
              n +
              " · VICE instruction path differs at step " +
              (first + 1) +
              " · headless " +
              at(sample.trace[first]) +
              " vs VICE " +
              at(other.trace[first]),
          );
        }
      } catch (e) {
        signal?.throwIfAborted();
        failures.push(String(e));
      }
    }

    failures.push(
      ...checkSnapshots(test.snapshots ?? [], addr, sample.ram).map((m) => "Run " + n + " · " + m),
    );
    if (test.screenSha256 && sample.display?.hash !== test.screenSha256)
      failures.push("Screen mismatch. Actual " + sample.display?.hash);
    if (test.raster) {
      const line = sample.registers.LIN;
      if (line === undefined || line < (test.raster.minLine ?? 0) || line > (test.raster.maxLine ?? 311))
        failures.push("Unexpected stop raster line " + line);
      if (test.raster.frames !== undefined && sample.frames !== test.raster.frames)
        failures.push("Unexpected frame crossings " + sample.frames);
    }

    const prefix = n > 1 ? "Run " + n + " · " : "";
    for (const [key, v] of Object.entries(test.registers ?? {})) {
      if (key === "P") checkStatus(prefix + key, sample.registers[key], value(v, 255));
      else check(prefix + key, sample.registers[key], value(v));
    }
    for (const [key, v] of Object.entries(test.memory ?? {}))
      check(prefix + hex(addr(key)), sample.ram[addr(key)], value(v, 255));
    if (
      test.measuredCycles !== undefined &&
      (sample.cycles === undefined || sample.cycles > test.measuredCycles)
    )
      failures.push(prefix + "Measured " + sample.cycles + " cycles exceeds " + test.measuredCycles);
    if (perf && sample.cycles === undefined) failures.push(prefix + "No cycle measurement");
    if (sample.cycles !== undefined) samples.push(sample.cycles);
  };
  await validate(run, 1);
  for (let n = 2; n <= (perf?.runs ?? 1); n++) {
    signal?.throwIfAborted();
    await validate(await backend.run(request), n);
  }
  signal?.throwIfAborted();
  const size = bytes.length - 2;
  const {
    min,
    max: peak,
    average,
    delta,
    points,
    regressions,
  } = measure(run.trace, samples, size, baseline, perf?.regressionTolerance);
  const metrics = perf
    ? { min, max: peak, average, samples, bytes: size, baseline, delta: baseline ? delta : undefined }
    : undefined;
  function checkStatus(label: string, actual: number, expected: number) {
    if (actual === undefined || ((actual ^ expected) & 0xcf) !== 0) check(label, actual, expected);
  }
  function check(label: string, actual: number, expected: number) {
    if (actual !== expected) failures.push(label + " expected " + expected + " got " + actual);
  }
  if (perf) {
    if (peak > (perf.maxCycles ?? Infinity))
      failures.push("Peak cycles " + peak + " exceeds " + perf.maxCycles);
    if (size > (perf.maxBytes ?? Infinity))
      failures.push("PRG payload " + size + " exceeds " + perf.maxBytes);
    if (baseline)
      for (const key of regressions)
        failures.push(
          perf.baseline +
            " regression in " +
            key +
            ": " +
            baseline[key] +
            " → " +
            (key === "cycles" ? peak : size),
        );
  }
  const hit = new Set(run.trace.map((r) => r[0]));
  const coverage = result.snapshot?.emissions
    .filter((i) => hit.has(pc(i)))
    .map((i) => ({ file: i.file, line: i.line }));
  const instructions = (result.snapshot?.emissions ?? []).filter((i) => pc(i) >= start && pc(i) < stop);
  const outcomes = instructions
    .filter((i) => i.mode === "Relative" && i.mnemonic !== "bra")
    .map((i) => {
      const [, , taken, fallthrough, unknown] = points[pc(i)] ?? [0, 0, 0, 0, 0];
      return {
        address: i.address,
        taken: taken > 0,
        fallthrough: fallthrough > 0,
        takenCount: taken,
        fallthroughCount: fallthrough,
        unknown,
      };
    });
  const counts = run.trace.length
    ? {
        executed: instructions.filter((i) => hit.has(pc(i))).length,
        total: instructions.length,
        branches: outcomes,
      }
    : undefined;
  const statements = run.trace.length
    ? instructions.map((e) => ({ file: e.file, line: e.line, hits: points[pc(e)]?.[0] ?? 0 }))
    : undefined;
  return {
    golden,
    display: run.display,
    frames: run.frames,
    stopLine: run.registers.LIN,
    statements,
    baselineName: perf?.baseline,
    metrics,
    differential,
    counts,
    cycles: run.cycles,
    coverage,
    failure: failures.join("\n"),
  };
}
