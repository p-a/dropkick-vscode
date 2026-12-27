import { analysis } from "./symbolIndex";
import { pc, decode, Emission } from "./execution";
import { hex } from "./hardware";
import type { TraceStep } from "./machineState";
import type { BuildSession } from "./buildSession";
export function studio<T>(studio: string, input: object): T {
  const value = analysis().analysis({ op: "execution", input: { studio, version: 1, ...input } }) as T & {
    error?: string;
  };
  if (value?.error) throw Error(value.error);
  return value;
}
type Change = { file: string; line: number; changes: string[] };
export function impact(a: BuildSession, b: BuildSession) {
  if (a.truncated || b.truncated) throw Error("Incomplete listing");
  const sites = (s: BuildSession) =>
    s.emissions.map((e) => ({
      file: e.file,
      line: e.line,
      pc: pc(e),
      mode: e.mode ?? "",
      cycles: e.cycles ?? "?",
      bytes: e.bytes,
    }));
  return studio<Change[]>("impact", { before: sites(a), after: sites(b) });
}
export function divergence(left: TraceStep[], right: TraceStep[]) {
  const path = (steps: TraceStep[]) => steps.map((t) => t[0]);
  return studio<{ first: number | null }>("compare", { left: path(left), right: path(right) }).first;
}
export type Layout = { ddr: number; port: number; cia: number; pointer: number; spriteAddresses?: number[] };
export function banks({
  ddr = 47,
  port = 55,
  cia = 3,
  pointer = 20,
  spriteAddresses = [],
}: Partial<Layout> = {}) {
  const b = studio<{
    basic: boolean;
    kernal: boolean;
    d000: string;
    base: number;
    screen: number;
    charset: number;
    bitmap: number;
    sprites: number;
    shadow: boolean;
    screenShadow: boolean;
    bitmapShadow: boolean;
  }>("banking", { ddr, port, cia, pointer });
  const issues = spriteAddresses.flatMap((a) =>
    a % 64 || a < b.base || a >= b.base + 16384
      ? [hex(a) + " sprite outside bank or unaligned"]
      : [
          hex(a) +
            " sprite pointer " +
            (a - b.base) / 64 +
            ((a & 0x7000) === 0x1000 ? " (character ROM)" : ""),
        ],
  );
  return {
    ...b,
    info: [
      "CPU · " + (b.basic ? "BASIC" : "RAM") + " / " + b.d000 + " / " + (b.kernal ? "KERNAL" : "RAM"),
      "VIC bank " +
        hex(b.base) +
        " · screen " +
        hex(b.screen) +
        (b.screenShadow ? " (character ROM)" : "") +
        " · charset " +
        hex(b.charset) +
        (b.shadow ? " (ROM)" : "") +
        " · bitmap " +
        hex(b.bitmap) +
        (b.bitmapShadow ? " (overlaps character ROM)" : "") +
        " · pointers " +
        hex(b.sprites),
      ...issues,
    ],
  };
}
export function relocation(code: Emission[], start: number, span: number, delta: number) {
  const moves = (a: number) => a >= start && a < start + span;
  return code.flatMap((e) => {
    const source = pc(e),
      { next, target } = decode(e);
    if (!moves(source) && !moves(target)) return [];
    const dest = target + (moves(target) ? delta : 0),
      end = next + (moves(source) ? delta : 0);
    if (e.mode === "Relative") {
      if (dest - end < -128 || dest - end > 127) return [hex(source) + " branch out of range"];
      const d = Number(end >> 8 !== dest >> 8) - Number(next >> 8 !== target >> 8);
      if (d) return [hex(source) + " taken branch " + (d > 0 ? "+1" : "-1") + " cycle"];
    } else if (
      moves(target) &&
      ((e.mode?.startsWith("ZeroPage") && dest > 255) || (e.mode?.startsWith("Absolute") && dest <= 255))
    )
      return [hex(source) + " recheck addressing mode and timing"];
    return [];
  });
}
