import { studio } from "./studioAnalysis";
import type { TraceStep } from "./machineState";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
export type Origins = Record<number, { file: string; line: number }>;
export type TraceContext = { revision?: string; standard: string; origins: Origins; machine?: number[] };
export function* events(steps: TraceStep[], ctx: TraceContext) {
  yield JSON.stringify({
    version: 1,
    standard: ctx.standard,
    revision: ctx.revision,
    machine: ctx.machine,
    retained: Math.min(steps.length, 100000),
    dropped: Math.max(0, steps.length - 100000),
  }) + "\n";
  let previous: Record<string, number | undefined> | undefined;
  for (let index = Math.max(0, steps.length - 100000); index < steps.length; index++) {
    const [pc, cycles, regs, address, write, opcode, line, cycle, interrupt, status] = steps[index];
    const registers = Object.fromEntries(
      ["A", "X", "Y", "SP", "P"].map((k, n) => [k, n === 4 ? status : regs[n]]),
    );
    const changed = Object.keys(registers).filter((k) => previous && previous[k] !== registers[k]);
    previous = registers;
    yield JSON.stringify({
      index,
      pc,
      opcode,
      cycles,
      registers,
      changed,
      source: ctx.origins[pc],
      address,
      write,
      line,
      cycle,
      interrupt,
    }) + "\n";
  }
}
export async function exportTrace(file: string, steps: TraceStep[], ctx: TraceContext) {
  await pipeline(events(steps, ctx), createWriteStream(file, { flags: "wx" }));
}
export function frameRows(steps: TraceStep[], ntsc: boolean, standard?:string) {
  return studio<{ frame: number; line: number; cycles: number; first: number }[]>("frames", { steps, ntsc,standard });
}
