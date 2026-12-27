import type { MachineState } from "./machineState";
import type { ExecutionCase } from "./executionTest";
import { palette } from "./hardware";
import { sha } from "./regression";
export function fixture(name: string, start: MachineState, end: MachineState, address: number, size: number) {
  if (
    !Number.isInteger(address) ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > 1024 ||
    address < 0 ||
    address + size > 65536
  )
    throw Error("Choose 1–1024 RAM bytes inside the C64");
  if (start.registers.PC === end.registers.PC) throw Error("Stop at a different instruction");
  const regs = (s: MachineState) => Object.fromEntries(["A", "X", "Y", "SP"].map((k) => [k, s.registers[k]]));
  const bytes = (s: MachineState) => s.ram.slice(address, address + size);
  return {
    name,
    start: start.registers.PC,
    stop: end.registers.PC,
    backend: "vice",
    initial: {...regs(start), P:start.registers.FL??start.registers.P??0x24},
    registers: regs(end),
    initialMemory: Object.fromEntries(bytes(start).map((b, i) => [address + i, b])),
    snapshots: [{ address, bytes: bytes(end) }],
  };
}
export type Replay = {
  start: number;
  stop: number;
  initial: Record<string, number>;
  memory: [number, number][];
  digest: string;
};
export function replay(test: ExecutionCase, symbols: Map<string, number>, prg: Uint8Array): Replay {
  const resolve = (v: string | number) =>
    typeof v === "number" ? v : (symbols.get(v) ?? Number(v.replace("$", "0x")));
  const start = resolve(test.start),
    stop = resolve(test.stop);
  return {
    start,
    stop,
    initial: {
      A:0,X:0,Y:0,SP:255,P:0x24,
      ...Object.fromEntries(Object.entries(test.initial ?? {}).map(([k, v]) => [k, resolve(v)])),
    },
    memory: Object.entries(test.initialMemory ?? {}).map(([k, v]) => [resolve(k), resolve(v)]),
    digest: sha(prg),
  };
}
export function validateReplay(r: Replay, prg: Uint8Array) {
  const load = prg[0] + 256 * prg[1];
  const valid = (n: number, limit: number) => Number.isInteger(n) && n >= 0 && n < limit;
  if (
    !r ||
    r.digest !== sha(prg) ||
    load + prg.length - 2 > 65536 ||
    r.start === r.stop ||
    ![r.start, r.stop].every((n) => valid(n - load, prg.length - 2)) ||
    !Object.entries(r.initial).every(([k, n]) => ["A", "X", "Y", "SP","P"].includes(k) && valid(n, 256)) ||
    !r.memory.every(([a, v]) => valid(a, 65536) && valid(v, 256))
  )
    throw Error("Invalid test state or PRG changed. Refresh Test Explorer");
}
export function screenDiff(a: Uint8Array, b: Uint8Array, width: number, height: number) {
  if (a.length !== b.length || a.length !== width * height) throw Error("Screen dimensions differ");
  let changed = 0;
  const pixels: number[] = [];
  for (let y = 0; y < height; y++) {
    const start = y * width;
    pixels.push(...a.subarray(start, start + width), ...b.subarray(start, start + width));
    for (let i = start; i < start + width; i++) {
      const diff = a[i] !== b[i];
      if (diff) changed++;
      pixels.push(diff ? 2 : 0);
    }
  }
  return { changed, frame: { pixels, width: width * 3, height, palette } };
}
