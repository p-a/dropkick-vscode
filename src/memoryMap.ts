import type { Ready, Row } from "./inspection";
import type { AssemblySnapshot } from "../vendor/dropkick.mjs";

import { hex } from "./hardware";
export { hex };
const extent = (a: number, b: number) => hex(a) + "–" + hex(b - 1);

export function layout(blocks: AssemblySnapshot["blocks"]) {
  const regions: Row[] = [];
  let cursor = 0;
  let free = 0;
  function gap(end: number) {
    if (cursor >= end) return;
    free += end - cursor;
    regions.push({ text: extent(cursor, end) + "   Free    " + (end - cursor) + " B" });
  }
  [...blocks]
    .sort((a, b) => a.start - b.start)
    .forEach((b) => {
      const end = Math.min(65536, b.start + b.size);
      if (b.start >= end) return;
      gap(b.start);
      const overlap = b.start < cursor ? "  OVERLAP " + extent(b.start, Math.min(cursor, end)) : "";
      const name = [b.segment, b.name, b.virtual ? "(virtual)" : ""].filter(Boolean).join(" ");
      regions.push({
        text: extent(b.start, end) + "   " + name + "   " + (end - b.start) + " B" + overlap,
        origin: b,
      });
      cursor = Math.max(cursor, end);
    });
  gap(65536);
  return { used: 65536 - free, free, regions };
}

export function memoryMap(program: Ready): Row[] {
  const { used, free, regions } = layout(program.snapshot.blocks);
  const delta =
    program.previousUsed === undefined
      ? ""
      : "   Change " + (used - program.previousUsed >= 0 ? "+" : "") + (used - program.previousUsed) + " B";
  const labels = Array.from(program.symbols ?? []).sort((a, b) => a[1] - b[1]);
  const origins = new Map<number, Row["origin"]>();
  const { files, data: entries } = program.snapshot.lines;
  for (let n = 0; n < entries.length; n += 5) {
    origins.set(entries[n], { file: files[entries[n + 2]], line: entries[n + 3] - 1 });
  }
  return [
    { text: "C64  " + used + " B allocated   " + free + " B unallocated" + delta },
    { text: "VIC banks    0 $0000–$3FFF    1 $4000–$7FFF    2 $8000–$BFFF    3 $C000–$FFFF" },
    {
      text: "Default mapping    $0000–$0001 CPU port    $0100–$01FF stack    $A000–$BFFF BASIC    $D000–$DFFF I/O    $E000–$FFFF KERNAL",
    },
    { text: "Free space includes banked RAM. Virtual allocations count toward usage." },
    { text: "" },
    ...regions,
    { text: "\u2500 Labels" },
    ...labels.map(([name, addr]) => ({ text: hex(addr) + "  " + name, origin: origins.get(addr) })),
    { text: "\u2500 Asset references" },
    ...program.snapshot.source
      .filter((s) => /\bLoad(Binary|Picture|Sid|File)\s*\(|\.import\s/i.test(s.text))
      .map((origin) => ({ text: origin.text.trim(), origin })),
  ];
}
