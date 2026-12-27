import { studio } from "./studioAnalysis";
import { createHash } from "node:crypto";
import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";
export const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// VICE binary monitor API v2 Display Get. Hash only the visible indexed image.
export async function screen(client: Pick<ViceBinaryMonitorClient, "sendCommand">) {
  const { body } = await client.sendCommand(0x84, Buffer.from([1, 0]));
  if (body.length < 21) throw Error("Unsupported VICE screen buffer");
  const data = 4 + body.readUInt32LE(0),
    stride = body.readUInt16LE(4),
    rows = body.readUInt16LE(6),
    x = body.readUInt16LE(8),
    y = body.readUInt16LE(10),
    w = body.readUInt16LE(12),
    h = body.readUInt16LE(14);
  const bufferStart = data + 4;
  const missing = bufferStart + stride * rows - body.length;
  // Homebrew VICE 3.10 omits the final four border bytes. Never accept a
  // short response if it cuts into the last visible scanline.
  const visibleEnd = bufferStart + (y + h - 1) * stride + x + w;
  if (
    body[16] !== 8 ||
    w === 0 ||
    h === 0 ||
    x + w > stride ||
    y + h > rows ||
    data < 17 ||
    bufferStart > body.length ||
    body.readUInt32LE(data) !== stride * rows ||
    (missing > 0 && missing !== 4) ||
    body.length < visibleEnd
  )
    throw Error("Unsupported VICE screen buffer");
  const pixels = Buffer.alloc(w * h);
  for (let n = 0; n < h; n++) {
    const pos = bufferStart + (y + n) * stride + x;
    body.copy(pixels, n * w, pos, pos + w);
  }
  return { width: w, height: h, hash: sha(pixels), indexed: pixels.toString("base64") };
}
export type SnapshotCheck = { address: number | string; bytes: number[]; mask?: number[] };
export function checkSnapshots(checks: SnapshotCheck[], addr: (n: number | string) => number, ram: number[]) {
  const issues: string[] = [];
  for (const test of checks) {
    const start = addr(test.address);
    const actualBytes = test.bytes.map((_, n) => ram[start + n] ?? 0);
    const mismatches = new Set(
      studio<number[]>("check", {
        actual: actualBytes,
        expected: test.bytes,
        mask: test.mask ?? test.bytes.map(() => 255),
      }),
    );
    test.bytes.forEach((v, n) => {
      const mask = test.mask?.[n] ?? 255,
        actual = ram[start + n];
      if (actual === undefined || mismatches.has(n))
        issues.push(
          "Memory $" + (start + n).toString(16) + " expected " + v + " mask " + mask + " got " + actual,
        );
    });
  }
  return issues;
}
