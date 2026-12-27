import type { AssemblySnapshot } from "../vendor/dropkick.mjs";
export const hex = (n: number) => "$" + n.toString(16).toUpperCase().padStart(4, "0");
export const palette = [
  "#000000",
  "#ffffff",
  "#813338",
  "#75cec8",
  "#8e3c97",
  "#56ac4d",
  "#2e2c9b",
  "#edf171",
  "#8e5029",
  "#553800",
  "#c46c71",
  "#4a4a4a",
  "#7b7b7b",
  "#a9ff9f",
  "#706deb",
  "#b2b2b2",
];
export function mapping(addr: number) {
  const bank = addr >>> 14;
  const cpu =
    addr >= 0xe000
      ? "KERNAL ROM"
      : addr >= 0xd000
        ? "I/O"
        : addr >= 0xa000 && addr < 0xc000
          ? "BASIC ROM"
          : addr < 2
            ? "CPU port"
            : addr >= 256 && addr < 512
              ? "Stack"
              : "RAM";
  const vic = (addr & 0x7000) === 0x1000 ? "Character ROM" : "RAM";
  return { bank, cpu, vic };
}
export function image(blocks: AssemblySnapshot["blocks"]) {
  const data = new Uint8Array(65536),
    owner = new Int32Array(65536).fill(-1);
  blocks.forEach((b, index) => {
    const end = Math.min(65536, b.start + b.size);
    for (let addr = b.start; addr < end; addr++) {
      const n = (addr - b.start) * 2;
      if (!b.virtual && n < b.bytes.length) data[addr] = parseInt(b.bytes.slice(n, n + 2), 16);
      owner[addr] = owner[addr] === -1 ? index : -2;
    }
  });
  return { data, owner };
}
export function vicLayout(port: number, pointer: number) {
  const bank = ~port & 3;
  const base = bank * 16384;
  return {
    bank,
    base,
    screen: base + (pointer >>> 4) * 1024,
    charset: base + ((pointer >> 1) & 7) * 2048,
    bitmap: base + (pointer & 8) * 1024,
  };
}
