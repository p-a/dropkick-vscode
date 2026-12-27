import * as path from "node:path";
import { CpuOp, parseRegisterValues, type ViceBinaryMonitorClient } from "./viceBinaryMonitor";
import { access, disassemble6502, indirectPointer } from "./disasm6502";
import type { MappedLocation } from "./lineMap";

const hex = (n: number, width = 4) => "$" + n.toString(16).padStart(width, "0");
export interface Checkpoint {
  address: number;
  isExec: boolean;
  operation: number;
  last?: number;
  line?: number;
}

export function historyRows(body: Buffer) {
  const count = body.readUInt32LE(0);
  const rows = [];
  let pos = 4;
  for (let i = 0; i < count; i++) {
    const end = pos + 1 + body[pos];
    if (end > body.length || end < pos + 13) throw Error("Invalid VICE history row");
    const registers = parseRegisterValues(body.subarray(++pos, end));
    const size = body.readUInt16LE(pos);
    pos += 2;
    for (let r = 0; r < size && pos < end; r++) pos += 1 + body[pos];
    pos += 8; // CPU clock
    if (pos >= end || body[pos] < 3 || pos + 1 + body[pos] > end) throw Error("Invalid VICE history opcode");
    rows.push({ registers, bytes: body.subarray(pos + 1, pos + 4) });
    pos = end;
  }
  return rows;
}

/** Optional in VICE. Only attribute a stop to an instruction known to end at this PC. */
async function responsible(
  client: ViceBinaryMonitorClient,
  pc: number,
  address: number,
  ids: Map<string, number>,
) {
  const { body } = await client.sendCommand(0x86, Buffer.of(0, 1, 0, 0, 0), 500);
  const row = historyRows(body).at(-1);
  if (!row) return;
  const reg = (name: string) => row.registers.get(ids.get(name) ?? -1);
  const at = reg("PC"),
    x = reg("X"),
    y = reg("Y");
  if (at === undefined || x === undefined || y === undefined) return;
  const instruction = disassemble6502(row.bytes, at, 1)[0];
  if (((at + instruction.bytes.length) & 65535) !== pc) return;
  if (indirectPointer(row.bytes, x) === null && access(row.bytes, x, y) !== address) return;
  return instruction;
}

export async function observedByte(client: ViceBinaryMonitorClient, address: number) {
  return client.getMemory(address, address, 0, 0, false).then(
    (bytes) => bytes[0],
    () => undefined,
  );
}

export async function explainHit(
  client: ViceBinaryMonitorClient,
  point: Checkpoint,
  pc: number,
  ids: Map<string, number>,
  source: (pc: number) => MappedLocation | undefined,
) {
  const { address, operation, line } = point;
  let instruction = point.isExec ? pc : undefined;
  const parts: string[] = [];
  if (line !== undefined) return "Raster breakpoint on line " + line;
  if (point.isExec) parts.push("Breakpoint at " + hex(pc));
  else {
    const kind = operation === CpuOp.Store ? "Write" : operation === CpuOp.Load ? "Read" : "Read/write";
    parts.push(kind + " breakpoint at " + hex(address));
    const value = await observedByte(client, address);
    if (value !== undefined) {
      parts.push(
        (point.last === undefined ? "" : "last seen " + hex(point.last, 2) + " → ") + "now " + hex(value, 2),
      );
      point.last = value;
    }
    const ins = await responsible(client, pc, address, ids).catch(() => undefined);
    if (ins) {
      instruction = ins.address;
      parts.push(hex(ins.address) + " " + ins.text);
    }
  }
  const loc = instruction === undefined ? undefined : source(instruction);
  if (loc) parts.push(path.basename(loc.file) + ":" + loc.line);
  return parts.join(" · ");
}
