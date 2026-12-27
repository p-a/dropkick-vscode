import { hex, palette } from "./hardware";
export const formats = [
  "Sprites",
  "Multicolor sprites",
  "Charset",
  "Screen",
  "Multicolor screen",
  "Bitmap",
  "Multicolor bitmap",
  "Koala",
];
export function raster(
  kind: string,
  b: Uint8Array,
  screen?: Uint8Array,
  color?: Uint8Array,
  bg = [0, 5, 14, 1],
  shared?: number[],
  spriteColors?: number[],
) {
  const multi = kind.startsWith("Multicolor") || kind === "Koala",
    sprites = /sprites/i.test(kind),
    chars = kind === "Charset",
    bitmap = /bitmap/i.test(kind) || kind === "Koala";
  const count = sprites
    ? Math.min(256, Math.floor((b.length + 1) / 64))
    : chars
      ? Math.min(256, b.length >> 3)
      : 1000;
  if (!count || (bitmap && b.length < 8000)) throw Error("Insufficient data for " + kind);
  const cols = sprites ? Math.min(count, 8) : chars ? 16 : 40,
    w = sprites ? 24 : 8,
    h = sprites ? 21 : 8,
    width = w * cols,
    height = h * Math.ceil(count / cols);
  const pixels = new Array<number>(width * height).fill(0);
  for (let cell = 0; cell < count; cell++) {
    const code = screen?.[cell] ?? (bitmap ? 16 : cell),
      ink = (spriteColors?.[cell] ?? color?.[cell] ?? bg[3]) & 15;
    const pair = multi && (bitmap || sprites || ink >= 8);
    const colors = bitmap
      ? pair
        ? [bg[0], code >> 4, code & 15, ink]
        : [code & 15, code >> 4]
      : pair
        ? sprites
          ? [bg[0], shared?.[0] ?? bg[1], ink, shared?.[1] ?? bg[2]]
          : [...bg.slice(0, 3), ink & 7]
        : [bg[0], multi ? ink & 7 : ink];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const byte = b[sprites ? cell * 64 + y * 3 + (x >> 3) : (bitmap ? cell : code) * 8 + y];
        pixels[(Math.floor(cell / cols) * h + y) * width + (cell % cols) * w + x] =
          colors[pair ? (byte >> (6 - (x & 6))) & 3 : (byte >> (7 - x)) & 1] & 15;
      }
  }
  return { width, height, pixels, palette };
}
function gcr(view: DataView, trackNumber = 18) {
  const start = view.getUint32(12 + (trackNumber - 1) * 8, true);
  if (!start) throw Error("Missing directory track");
  const track = new Uint8Array(view.buffer, view.byteOffset + start + 2, view.getUint16(start, true));
  const bits = Array.from(track, (n) => n.toString(2).padStart(8, "0")).join("");
  const table = [10, 11, 18, 19, 14, 15, 22, 23, 9, 25, 26, 27, 13, 29, 30, 21];
  const sectors = new Map<number, Uint8Array>();
  let id = -1;
  const stream = bits + bits + bits;
  for (const sync of stream.matchAll(/1{10,}(?=0)/g)) {
    if (sync.index! >= 2 * bits.length) break;
    let pos = sync.index! + sync[0].length;
    const nibble = () => {
      const v = table.indexOf(parseInt(stream.slice(pos, pos + 5), 2));
      pos += 5;
      if (v < 0) throw Error("Invalid GCR");
      return v;
    };
    const byte = () => nibble() * 16 + nibble();
    const type = byte();
    if (type === 8) {
      byte();
      id = byte();
      if (byte() !== trackNumber) id = -1;
    } else if (type === 7 && id >= 0) {
      sectors.set(id, Uint8Array.from({ length: 256 }, byte));
      id = -1;
    }
  }
  return sectors;
}
export interface DiskFile {
  name: string;
  track: number;
  sector: number;
  type: number;
}
export function describe(kind: string, b: Uint8Array, files: DiskFile[] = []) {
  const view = new DataView(b.buffer, b.byteOffset, b.length);
  const str = (start: number, size: number) =>
    Buffer.from(b.subarray(start, start + size))
      .toString("latin1")
      .split("\x00")[0];
  if (kind === "sid") {
    if (!["PSID", "RSID"].includes(str(0, 4)) || b.length < 118) throw Error("Invalid SID header");
    const word = (n: number) => view.getUint16(n);
    return [
      str(0, 4) + " v" + word(4),
      str(22, 32),
      str(54, 32),
      str(86, 32),
      "Songs " + word(14) + " · default " + word(16),
      "Load " +
        hex(word(8) || view.getUint16(word(6), true)) +
        " · init " +
        hex(word(10)) +
        " · play " +
        hex(word(12)),
    ].join("\n");
  }
  const large = kind === "d81",
    sectors = kind === "g64" ? gcr(view) : undefined;
  const lines: string[] = [],
    seen = new Set<number>();
  let sector = large ? 3 : 1;
  while (true) {
    const start = ((large ? 39 * 40 : 17 * 21) + sector) * 256;
    const data = sectors ? sectors.get(sector) : b.subarray(start, start + 256);
    if (!data || data.length !== 256 || seen.has(sector) || sector >= (large ? 40 : 19))
      throw Error("Invalid directory chain");
    seen.add(sector);
    for (let n = 0; n < 256; n += 32) {
      const type = data[n + 2];
      if (!type) continue;
      const name = Buffer.from(data.subarray(n + 5, n + 21))
        .toString("latin1")
        .split("\xa0")[0];
      if (type & 7) files.push({ name, track: data[n + 3], sector: data[n + 4], type: type & 7 });
      lines.push(
        String(data[n + 30] + 256 * data[n + 31]).padStart(5) +
          "  " +
          (["DEL", "SEQ", "PRG", "USR", "REL", "CBM", "DIR"][type & 7] ?? "???") +
          "  " +
          name,
      );
    }
    if (!data[0]) break;
    if (data[0] !== (large ? 40 : 18)) throw Error("Unsupported directory track");
    sector = data[1];
  }
  return lines.join("\n") || "Empty directory";
}

export function extract(kind: string, bytes: Uint8Array, file: DiskFile) {
  const visited = new Set<number>(),
    out: number[] = [];
  const tracks = new Map<number, Map<number, Uint8Array>>();
  const sectors = (track: number) =>
    kind === "d81" ? 40 : track <= 17 ? 21 : track <= 24 ? 19 : track <= 30 ? 18 : 17;
  let { track, sector } = file;
  if (!track) throw Error("Missing file chain");
  while (track) {
    const id = track * 256 + sector;
    if (visited.has(id) || track > (kind === "d81" ? 80 : 40) || sector >= sectors(track))
      throw Error("Invalid file chain");
    visited.add(id);
    let data: Uint8Array | undefined = undefined;
    if (kind === "g64") {
      if (!tracks.has(track))
        tracks.set(track, gcr(new DataView(bytes.buffer, bytes.byteOffset, bytes.length), track));
      data = tracks.get(track)?.get(sector);
    } else {
      let offset = sector;
      for (let t = 1; t < track; t++) offset += sectors(t);
      data = bytes.subarray(offset * 256, offset * 256 + 256);
    }
    if (data?.length !== 256 || (!data[0] && !data[1])) throw Error("Truncated file sector");
    out.push(...data.subarray(2, data[0] ? 256 : data[1] + 1));
    track = data[0];
    sector = data[1];
  }
  return Uint8Array.from(out);
}
export function pixelOffset(kind: string, x: number, y: number, width: number, screen?: Uint8Array) {
  if (/sprites/i.test(kind))
    return (
      (Math.floor(y / 21) * (width / 24) + Math.floor(x / 24)) * 64 + (y % 21) * 3 + Math.floor((x % 24) / 8)
    );
  const cell = (y >> 3) * (width / 8) + (x >> 3);
  return (screen?.[cell] ?? cell) * 8 + (y & 7);
}
export function overlay(frame: ReturnType<typeof raster>, v: Uint8Array, n: number, bytes: Uint8Array) {
  const mask = 1 << n;
  const x0 = v[2 * n] + (v[16] & mask ? 256 : 0) - 24,
    y0 = v[2 * n + 1] - 50;
  const dx = v[29] & mask ? 2 : 1,
    dy = v[23] & mask ? 2 : 1;
  const multi = !!(v[28] & mask);
  const colors = [0, v[37], v[39 + n], v[38]];
  for (let y = 0; y < 21 * dy; y++)
    for (let x = 0; x < 24 * dx; x++) {
      const sx = x0 + x,
        sy = y0 + y;
      if (sx < 0 || sx >= 320 || sy < 0 || sy >= 200) continue;
      const px = Math.floor(x / dx);
      const byte = bytes[Math.floor(y / dy) * 3 + (px >> 3)];
      const index = multi ? (byte >> (6 - (px & 6))) & 3 : ((byte >> (7 - (px & 7))) & 1) * 2;
      const pos = sy * 320 + sx;
      if (index && (!(v[27] & mask) || frame.pixels[pos] === (v[33] & 15)))
        frame.pixels[pos] = colors[index] & 15;
    }
}

export function editPixel(
  bytes: Uint8Array,
  kind: string,
  offset: number,
  x: number,
  y: number,
  width: number,
  ink: number,
) {
  const pair = kind === "Multicolor sprites";
  if (
    !Number.isInteger(ink) ||
    ink < 0 ||
    ink > (pair ? 3 : 1) ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    x >= width ||
    y < 0
  )
    throw Error("Invalid pixel");
  const pos = offset + pixelOffset(kind, x, y, width);
  if (pos >= bytes.length) throw Error("Outside asset");
  const shift = pair ? 6 - (x & 6) : 7 - (x & 7);
  bytes[pos] = (bytes[pos] & ~((pair ? 3 : 1) << shift)) | (ink << shift);
}
