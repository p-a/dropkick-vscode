import type { TraceStep } from "./machineState";
import { hex } from "./hardware";
// Use live effective addresses. Modified code and VIC stalls invalidate estimates from cycle counts alone.
export function opportunities(trace: TraceStep[]) {
  const result = new Map<
    number,
    { address: number; count: number; cycles: number; penalty: number; reason: string }
  >();
  trace.forEach(([address, cost, regs, mem, , opcode, , , interrupt], j) => {
    const row = result.get(address) ?? { address, count: 0, cycles: 0, penalty: 0, reason: "" };
    result.set(address, row);
    row.count++;
    row.cycles += cost;
    if (interrupt) return;
    const x = [0x1d, 0x3d, 0x5d, 0x7d, 0xbd, 0xbc, 0xdd, 0xfd].includes(opcode);
    const y = [
      0x19, 0x39, 0x59, 0x79, 0xb9, 0xbe, 0xd9, 0xf9, 0x11, 0x31, 0x51, 0x71, 0xb1, 0xd1, 0xf1,
    ].includes(opcode);
    if (mem !== null && (x || y)) {
      const index = regs[x ? 1 : 2];
      if ((mem & 255) < index) {
        row.penalty++;
        const base = (mem - index) & 65535;
        row.reason =
          "indexed read crossed a page · try aligning data at " +
          hex(base) +
          " (up to " +
          (256 - (base & 255)) +
          " bytes of padding)";
      }
    }
    const next = trace[j + 1]?.[0],
      fall = (address + 2) & 65535;
    if (
      (opcode & 31) === 16 &&
      next !== undefined &&
      next >> 8 !== fall >> 8 &&
      ((next - fall + 128) & 65535) < 256
    ) {
      row.penalty++;
      row.reason = "taken branch crossed a page · place its target on the page of " + hex(fall);
    }
  });
  return [...result.values()].sort((a, b) => b.penalty - a.penalty || b.cycles - a.cycles);
}
