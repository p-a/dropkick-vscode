import type { MachineState } from "./machineState";
import { vicLayout, hex, mapping } from "./hardware";
import { raster, overlay } from "./assets";
import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";

export async function inspectMachine(
  client: Pick<ViceBinaryMonitorClient, "getMemory" | "banks">,
  { registers: regs, trace: history }: Pick<MachineState, "registers" | "trace"> = {
    registers: {},
    trace: [],
  },
) {
  const banks = await client.banks();
  const read = async (addr: number, len: number, bank = "io") => {
    const id = banks.get(bank);
    if (id === undefined) throw Error("VICE has no " + bank + " bank");
    const b = await client.getMemory(addr, addr + len - 1, 0, id, false);
    if (b.length !== len) throw Error("Short read at " + hex(addr));
    return b;
  };
  const v = await read(0xd000, 47),
    cia1 = await read(0xdc00, 16),
    cia2 = await read(0xdd00, 16);
  const sid = await read(0xd41b, 2);
  const { bank, base, screen, charset, bitmap } = vicLayout(cia2[0], v[24]);
  const bitmapMode = !!(v[17] & 32),
    multi = !!(v[22] & 16),
    extended = !!(v[17] & 64);
  const mode = (multi ? "Multicolor " : "") + (bitmapMode ? "Bitmap" : "Screen");
  const video = async (addr: number, n: number) => {
    const ram = await read(addr, n, "ram");
    for (let i = 0; i < n; i += 2048)
      if (mapping(addr + i).vic === "Character ROM")
        ram.set(await read(0xd000 + ((addr + i) & 4095), Math.min(2048, n - i), "rom"), i);
    return ram;
  };
  const lines = [
    "Bank " + bank + " · screen " + hex(screen) + " · charset " + hex(charset) + " · bitmap " + hex(bitmap),
    "Raster " +
      (v[18] + ((v[17] & 128) << 1)) +
      " · raster IRQ " +
      (v[26] & 1 ? "enabled" : "disabled") +
      " · " +
      (v[25] & 1 ? "pending" : "clear"),
    ...Array.from(
      { length: 8 },
      (_, n) =>
        "Sprite " +
        n +
        "   " +
        ((v[21] >> n) & 1 ? "on " : "off") +
        "  x " +
        (v[n * 2] + ((v[16] >> n) & 1) * 256) +
        "  y " +
        v[n * 2 + 1] +
        "  color " +
        (v[39 + n] & 15),
    ),
    ...[cia1, cia2].flatMap((c, n) =>
      [0, 1].map(
        (t) =>
          "CIA " +
          (n + 1) +
          " timer " +
          "AB"[t] +
          "  " +
          hex(c[4 + 2 * t] + 256 * c[5 + 2 * t]) +
          "  " +
          (c[14 + t] & 1 ? "running" : "stopped") +
          (c[14 + t] & 8 ? " · one shot" : " · continuous"),
      ),
    ),
    "SID voice 3 · waveform output " + sid[0] + " · envelope " + sid[1],
    "Voice settings and raster compare are write-only.",
  ];
  const frame = extended
    ? undefined
    : raster(
        mode,
        await video(bitmapMode ? bitmap : charset, bitmapMode ? 8000 : 2048),
        await video(screen, 1000),
        await read(0xd800, 1000),
        Array.from(v.slice(33, 37)),
      );
  const pointers = await video(screen + 1016, 8);
  if (frame && v[21]) {
    for (let n = 7; n >= 0; n--)
      if (v[21] & (1 << n)) overlay(frame, v, n, await video(base + pointers[n] * 64, 63));
  }
  const port = (await client.getMemory(1, 1, 0, 0, false))[0];
  const flags = regs.FL ?? regs.P;
  const cpu = [
    "CPU $01 " +
      hex(port) +
      " · BASIC " +
      ((port & 3) === 3 ? "ROM" : "RAM") +
      " · KERNAL " +
      (port & 2 ? "ROM" : "RAM") +
      " · $D000 " +
      (!(port & 3) ? "RAM" : port & 4 ? "I/O" : "character ROM"),
    "VIC " +
      hex(base) +
      "–" +
      hex(base + 16383) +
      " · " +
      (bank % 2 ? "RAM" : "character ROM at " + hex(base + 4096)),
    ...Object.entries(regs).map(([k, n]) => k + " " + hex(n)),
    ...(flags === undefined
      ? []
      : [Array.from("NV-BDIZC", (k, n) => k + ((flags >> (7 - n)) & 1)).join(" ")]),
    ...(regs.SP === undefined || regs.SP === 255
      ? []
      : [
          "Stack above SP " +
            Array.from(await read(257 + regs.SP, Math.min(16, 255 - regs.SP), "ram"), hex).join(" "),
        ]),
  ];
  const fields = (b: number) => "%" + b.toString(2).padStart(8, "0");
  const sections: Record<string, string[]> = {
    CPU: cpu,
    VIC: [
      lines[0],
      lines[1],
      "D011 " + fields(v[17]) + " · display " + !!(v[17] & 16) + " · Y scroll " + (v[17] & 7),
      "D016 " + fields(v[22]) + " · X scroll " + (v[22] & 7),
      "IRQ status / mask (light pen, sprite, background, raster) " + fields(v[25]) + " / " + fields(v[26]),
    ],
    Sprites: Array.from(
      pointers,
      (ptr, n) =>
        lines[n + 2] +
        " · " +
        hex(base + ptr * 64) +
        " · " +
        [
          [23, "2×Y"],
          [29, "2×X"],
          [27, "behind"],
          [28, "multi"],
          [30, "sprite collision"],
          [31, "background collision"],
        ]
          .filter(([r]) => v[+r] & (1 << n))
          .map((x) => x[1])
          .join(" "),
    ),
    CIA: [
      ...lines.slice(10, 14),
      ...[cia1, cia2].map(
        (c, n) =>
          "CIA " +
          (n + 1) +
          " ports A/B " +
          fields(c[0]) +
          " " +
          fields(c[1]) +
          " · DDR " +
          fields(c[2]) +
          " " +
          fields(c[3]) +
          " · pending " +
          fields(c[13]) +
          " · mask write-only",
      ),
    ],
    SID: [
      ...lines.slice(-2),
      "Sampled CPU stores (I/O mapping unverified)",
      ...history.flatMap(([pc, , , addr, val]) =>
        addr !== null && val !== null && addr >= 0xd400 && addr < 0xd419
          ? [hex(pc) + " → " + hex(addr) + " " + hex(val)]
          : [],
      ),
    ],
    History: history.map(([pc, c, r]) => hex(pc) + " · " + c + "c · A X Y SP " + r.map(hex).join(" ")),
  };
  return {
    banking: { port, base, charset, screen, bitmap },
    sections,
    title: "C64 · Paused",
    summary: extended
      ? "Extended color mode · preview unavailable"
      : mode + " · sprite overlay · static PAL layout",
    info: lines.join("\n"),
    frame,
  };
}
