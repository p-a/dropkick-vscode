import { createHash } from "node:crypto";
import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";
export type TraceStep = [
  number,
  number,
  number[],
  number | null,
  number | null,
  number,
  number?,
  number?,
  boolean?,number?,
];
export type MachineState = {
  registers: Record<string, number>;
  ram: number[];
  trace: TraceStep[];
  display?:{width:number;height:number;hash:string};frames?:number;
  cycles?: number;
  error?: string;
  capabilities?: readonly string[];
  video?: number[];
};
export type Video = boolean | "ntscold" | "paln";
export function geometry(ntsc: Video) {
  if(ntsc==="ntscold")return {name:"NTSC-OLD",lines:262,width:64};
  if(ntsc==="paln")return {name:"PAL-N",lines:312,width:65};
  return ntsc ? { name: "NTSC", lines: 263, width: 65 } : { name: "PAL", lines: 312, width: 63 };
}
export function identity(build: string, state: MachineState) {
  return createHash("sha256")
    .update(JSON.stringify([build, state.registers, state.video]))
    .update(Uint8Array.from(state.ram))
    .digest("hex");
}
/** A full 64 KiB response would overflow VICE's 16-bit length field. */
export async function readBank(client: ViceBinaryMonitorClient, bank: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(65536);
  for (let a = 0; a < 65536; a += 16384) {
    const chunk = await client.getMemory(a, a + 16383, 0, bank, false);
    if (chunk.length !== 16384) throw Error("Short memory snapshot");
    bytes.set(chunk, a);
  }
  return bytes;
}

export async function snapshot(
  client: ViceBinaryMonitorClient,
  registers: Record<string, number>,
  trace: TraceStep[],
): Promise<MachineState> {
  const banks = await client.banks(),
    ram = banks.get("ram"),
    io = banks.get("io");
  if (ram === undefined || io === undefined) throw Error("VICE RAM or I/O bank unavailable");
  const bytes = await readBank(client, ram);
  const video = Array.from(await client.getMemory(0xd000, 0xd02e, 0, io, false));
  const peripherals = Array.from(await client.getMemory(0xdc00, 0xdc0f, 0, io, false)).concat(
    Array.from(await client.getMemory(0xdd00, 0xdd0f, 0, io, false)),
  );
  return {
    registers,
    trace,
    ram: Array.from(bytes),
    video: [...video, ...peripherals],
    capabilities: ["hardware", "trace", "cycles"],
  };
}
