import { decode, pc, Emission } from "./execution";
import type { Ready, Row } from "./inspection";
import { hex } from "./hardware";
// A bounded walk through single-successor paths. Unknown calls, merges and
// indirect transfers terminate the proof. Entry register values may be inputs.
export function flowReview(program: Ready) {
  const { emissions, blocks, truncated } = program.snapshot;
  const code = emissions.map((i) => ({ ...decode(i), i, address: pc(i), op: i.mnemonic ?? "" }));
  const at = new Map(code.map((r) => [r.address, r]));
  if (truncated || at.size !== code.length) return [];
  const notes: Row[] = [];
  const incoming = new Map<number, number>(),
    starts = new Set<number>(),
    bytes = new Set<number>();
  const edge = (a: number) => incoming.set(a, (incoming.get(a) ?? 0) + 1);
  const falls = (op: string) => !["jmp", "bra", "brk", "rts", "rti", "kil", "stp"].includes(op);
  const warn = (origin: Emission, id: string, message: string) =>
    notes.push({ origin, text: "[" + id + "] " + origin.address + " · " + message });
  for (const r of code) {
    r.bytes.forEach((_, n) => bytes.add(r.address + n));
    if (falls(r.op)) edge(r.next);
    if (r.i.mode === "Relative" || (["jmp", "jsr"].includes(r.op) && r.i.mode === "Absolute")) edge(r.target);
    if (r.op === "jsr") starts.add(r.target);
  }
  const data = new Uint8Array(65536);
  for (const b of blocks)
    if (!b.virtual && b.start >= 0 && b.start < 65536)
      data.fill(1, b.start, Math.min(65536, b.start + b.size));
  const aliases = new Map<number, string>();
  const zp = new Map(code.filter((r) => r.i.mode?.startsWith("ZeroPage")).map((r) => [r.target, r]));
  for (const [name, value] of program.symbols ?? []) {
    if (value < 2 || value > 255) continue;
    const old = aliases.get(value);
    if (old) {
      const use = zp.get(value);
      if (use) warn(use.i, "ZP", "Check aliases " + old + " and " + name + " at " + hex(value));
    }
    aliases.set(value, name);
  }
  const visited = new Set<number>();
  for (const r of code) {
    if (r.i.mode === "Relative" && r.next >> 8 !== r.target >> 8)
      warn(r.i, "PAGE", "Taken branch crosses a page. Same-page placement can save 1 cycle per taken branch");
    if (falls(r.op) && data[r.next] && !at.has(r.next))
      warn(r.i, "DATA", "Control may fall into data at " + hex(r.next));
    if (
      ["sta", "stx", "sty", "inc", "dec"].includes(r.op) &&
      ["Absolute", "ZeroPage"].includes(r.i.mode ?? "") &&
      bytes.has(r.target)
    )
      warn(r.i, "SMC", "Possible code write at " + hex(r.target));
    if (visited.has(r.address)) continue;
    const seen = new Set<string>(),
      dirty = new Set<string>();
    let depth = 0,
      stackKnown = true,
      previous: typeof r | undefined;
    let row: typeof r | undefined = r;
    while (row && !visited.has(row.address)) {
      visited.add(row.address);
      const { op, i, target, next, bytes } = row;
      const reg = (
        {
          sta: "A",
          stx: "X",
          sty: "Y",
          tax: "A",
          tay: "A",
          txa: "X",
          tya: "Y",
          pha: "A",
          inx: "X",
          dex: "X",
          iny: "Y",
          dey: "Y",
          adc: "A",
          sbc: "A",
          cmp: "A",
          cpx: "X",
          cpy: "Y",
        } as Record<string, string>
      )[op];
      if (reg && !seen.has(reg) && !incoming.has(r.address))
        warn(i, "INPUT", "Reads " + reg + " before local initialization. Verify caller input");
      if (reg) seen.add(reg);
      const written = (
        {
          lda: "A",
          ldx: "X",
          ldy: "Y",
          pla: "A",
          txa: "A",
          tya: "A",
          tax: "X",
          tay: "Y",
          inx: "X",
          dex: "X",
          iny: "Y",
          dey: "Y",
          adc: "A",
          sbc: "A",
        } as Record<string, string>
      )[op];
      if (written) {
        seen.add(written);
        dirty.add(written);
      }
      if (["pha", "php", "phx", "phy"].includes(op)) depth++;
      if (["pla", "plp", "plx", "ply"].includes(op)) depth--;
      if (op === "txs") stackKnown = false;
      if (
        ["rti", "rts"].includes(op) &&
        stackKnown &&
        depth &&
        (starts.has(r.address) || !incoming.has(r.address))
      )
        warn(i, "STACK", "Stack imbalance of " + depth + " byte(s) on return");
      if (op === "rti" && dirty.size && !depth && !incoming.has(r.address))
        warn(i, "IRQ", "Verify IRQ restoration of " + [...dirty].join(", "));
      if (previous) {
        const p = previous.op;
        if (
          [
            ["clc", "sec"],
            ["cli", "sei"],
            ["cld", "sed"],
          ].some((pair) => pair.includes(p) && pair.includes(op))
        )
          warn(i, "FLAG", "Prior processor flag setting overwritten");
        if (
          ["sta", "stx", "sty"].includes(op) &&
          ["sta", "stx", "sty"].includes(p) &&
          ["Absolute", "ZeroPage"].includes(i.mode ?? "") &&
          i.mode === previous.i.mode &&
          target === previous.target &&
          target >= 2 &&
          target < 0xd000
        )
          warn(i, "STORE", "Prior store to " + hex(target) + " overwritten before read on this path");
        if (
          p === op &&
          op.match(/^ld[axy]$/) &&
          i.mode === "Immediate" &&
          previous.i.mode === "Immediate" &&
          previous.bytes[1] !== bytes[1]
        )
          warn(i, "LOAD", "Previous immediate load overwritten before use. Potential saving 2 bytes / 2 cycles");
      }
      if (
        op === "jsr" ||
        i.mode === "Relative" ||
        (!falls(op) && op !== "jmp") ||
        (op === "jmp" && i.mode !== "Absolute")
      )
        break;
      const dest: number = op === "jmp" ? target : next;
      if (incoming.get(dest) !== 1 || starts.has(dest)) break;
      if (op !== "jmp" && op !== "nop") previous = row;
      row = at.get(dest);
    }
  }
  return notes;
}
export function filterNotes(notes: Row[], files: Map<string, string[]>, disabled: string[]) {
  return notes.filter(({ origin, text }) => {
    const code = /^\[(\w+)\]/.exec(text)?.[1] ?? "OPT";
    if (disabled.includes(code)) return false;
    const lines = origin && files.get(origin.file);
    const comment = origin && lines?.[origin.line]?.split("//").slice(1).join("//");
    return !comment
      ?.match(/dropkick-ignore\s+([A-Z, ]+)/)?.[1]
      .split(/[, ]+/)
      .includes(code);
  });
}
