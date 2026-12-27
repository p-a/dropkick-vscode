import { headless } from "./emulator";
import { raster } from "./assets";
// Input $1000, output $5000, source/destination pointers at $fb and $fd.
export async function benchmark(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > 4096) throw Error("Benchmark supports 1–4096 bytes");
  const packed: number[] = [];
  for (let n = 0; n < bytes.length;) {
    const start = n++;
    while (n < bytes.length && n - start < 255 && bytes[n] === bytes[start]) n++;
    packed.push(n - start, bytes[start]);
  }
  packed.push(0);
  // LDY #0 / read count and value / write X bytes / advance pointers / loop
  const code = [
    0xa0, 0, 0xb1, 0xfb, 0xf0, 30, 0xaa, 0xc8, 0xb1, 0xfb, 0x88, 0x91, 0xfd, 0xe6, 0xfd, 0xd0, 2, 0xe6, 0xfe,
    0xca, 0xd0, 0xf5, 0x18, 0xa5, 0xfb, 0x69, 2, 0x85, 0xfb, 0x90, 2, 0xe6, 0xfc, 0x4c, 2, 8, 0x60,
  ];
  const run = await headless.run({
    prg: [0, 8, ...code, ...Array(2048 - code.length).fill(0), ...packed],
    initial: {},
    start: 2048,
    stop: 2084,
    memory: [
      [252, 16],
      [254, 80],
    ],
    trace: true,
    observe: [],
    limit: 100000,
    timeout: 10000,
  });
  if (!bytes.every((b, i) => run.ram[20480 + i] === b)) throw Error("Decoder verification failed");
  return { packed: packed.length, cycles: run.cycles };
}
// Convert row-major indexed C64 pixels to a two-color-per-cell hires screen.
export function hires(pixels: Uint8Array) {
  if (pixels.length !== 64000 || pixels.some((v) => v > 15))
    throw Error("Expected 320×200 indexed C64 pixels (0–15)");
  const bytes = new Uint8Array(9000);
  let conflicts = 0;
  for (let cell = 0; cell < 1000; cell++) {
    const at = (n: number) =>
      Math.floor(cell / 40) * 2560 + (cell % 40) * 8 + Math.floor(n / 8) * 320 + (n % 8);
    const counts = Array<number>(16).fill(0);
    for (let n = 0; n < 64; n++) counts[pixels[at(n)]]++;
    const [bg, fg, third] = counts.map((_, i) => i).sort((a, b) => counts[b] - counts[a]);
    if (counts[third]) conflicts++;
    bytes[8000 + cell] = bg + 16 * fg;
    for (let n = 0; n < 64; n++) if (pixels[at(n)] === fg) bytes[cell * 8 + (n >> 3)] |= 128 >> (n & 7);
  }
  return { bytes, conflicts, frame: raster("Bitmap", bytes, bytes.subarray(8000)) };
}
