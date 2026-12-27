import type { TraceStep } from "./machineState";
import { hex } from "./hardware";
import type { MachineState } from "./machineState";
function latest(trace: TraceStep[], accept: (r: TraceStep) => boolean) {
  for (let n = trace.length - 1; n >= 0; n--) if (accept(trace[n])) return n;
  return -1;
}
export function destination(trace: TraceStep[], mode: string, addresses: number[] = []) {
  if (mode === "reverseContinue") return latest(trace, (r) => addresses.includes(r[0]));
  if (mode === "lastWrite") return latest(trace, (r) => r[3] === addresses[0] && r[4] !== null);
  let depth = 0;
  for (let n = trace.length - 1; n >= 0; n--) {
    const op = trace[n][5];
    if (op === 96) depth++;
    if (op === 32) {
      if (depth === 0) return n;
      depth--;
    }
    if (mode === "reverseOver" && !depth) return n;
  }
  return -1;
}
export function compareStates(a: MachineState, b: MachineState) {
  const rows: string[] = [];
  for (const k of Object.keys(a.registers))
    if (a.registers[k] !== b.registers[k])
      rows.push(k + " " + hex(a.registers[k]) + " → " + hex(b.registers[k]));
  a.ram.forEach((v, n) => {
    if (v !== b.ram[n]) rows.push(hex(n) + " " + hex(v) + " → " + hex(b.ram[n]));
  });
  return rows;
}
