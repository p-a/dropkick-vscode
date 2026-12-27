import { banks, Layout, studio } from "./studioAnalysis";
import type { AssemblySnapshot } from "../vendor/dropkick.mjs";
import { hex } from "./hardware";
import { decode } from "./execution";
export type Reservation = { name: string; start: number; size: number };
export function planMemory(
  snapshot: Pick<AssemblySnapshot, "blocks" | "emissions"> & { truncated?: boolean },
  reserved: Reservation[] = [],
  budgets: Record<string, number> = {},
  previous: Record<string, number> = {},
  layout: Partial<Layout> = {},
) {
  if (snapshot.truncated) throw Error("Incomplete listing: memory recommendations unavailable");
  const map = banks(layout);
  const blocks = snapshot.blocks;
  const ranges: [number, number][] = [[0, 2]];
  const occupied = new Uint8Array(65536),
    warnings: string[] = [];
  const segments = new Map<string, number>();
  const reserve = (start: number, size: number, name: string, check: boolean) => {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(size) ||
      start < 0 ||
      size < 0 ||
      start + size > 65536
    ) {
      warnings.push("Outside C64 memory · " + name);
      return;
    }
    if (check && occupied.subarray(start, start + size).some(Boolean))
      warnings.push(name + " overlaps reserved or allocated bytes at " + hex(start));
    if (size) ranges.push([start, size]);
    occupied.fill(1, start, start + size);
  };
  for (const r of reserved) reserve(r.start, r.size, r.name, false);
  for (const b of blocks) {
    reserve(b.start, b.size, b.segment, true);
    segments.set(b.segment, (segments.get(b.segment) ?? 0) + b.size);
    const end = b.start + b.size;
    if (!b.virtual && b.size) {
      if (
        (map.basic && b.start < 0xc000 && end > 0xa000) ||
        (map.d000 !== "RAM" && b.start < 0xe000 && end > 0xd000) ||
        (map.kernal && end > 0xe000)
      )
        warnings.push(b.segment + " · check CPU ROM/I/O banking at " + hex(b.start));
      if (
        (map.base === 0 && b.start < 0x2000 && end > 0x1000) ||
        (map.base === 0x8000 && b.start < 0xa000 && end > 0x9000)
      )
        warnings.push(b.segment + " · VIC character ROM shadow");
    }
  }
  const zp = new Set<number>();
  for (const e of snapshot.emissions)
    if (e.mode?.startsWith("ZeroPage") || e.mode === "IndirectY" || e.mode === "IndirectX") {
      const n = decode(e).bytes[1];
      if (n !== undefined) {
        zp.add(n);
        if (e.mode.includes("Indirect")) zp.add((n + 1) & 255);
      }
    }
  for (const n of zp) ranges.push([n, 1]);
  occupied.fill(1, 0, 2);
  const gaps = studio<{ start: number; size: number }[]>("gaps", { ranges });
  const free = gaps.reduce((s, g) => s + g.size, 0),
    largest = gaps.reduce((s, g) => Math.max(s, g.size), 0);
  const rows = Array.from(segments, ([name, size]) => {
    const limit = budgets[name],
      delta = Object.hasOwn(previous, name) ? size - previous[name] : 0;
    if (limit !== undefined && size > limit)
      warnings.push(name + " exceeds budget by " + (size - limit) + " B");
    return { name, size, limit, delta };
  });
  return {
    gaps,
    free,
    largest,
    fragmentation: free ? Math.round((1 - largest / free) * 100) : 0,
    warnings,
    rows,
    zp: [...zp].sort((a, b) => a - b).map(hex),
  };
}
export function placements(gaps: { start: number; size: number }[], size: number, alignment: number) {
  if (!Number.isInteger(size) || size <= 0 || !Number.isInteger(alignment) || alignment <= 0) return [];
  return gaps
    .flatMap((g) => {
      const start = Math.ceil(Math.max(0x200, g.start) / alignment) * alignment;
      return start + size <= g.start + g.size
        ? [
            {
              start,
              end: start + size - 1,
              padding: start - Math.max(0x200, g.start),
              remaining: g.start + g.size - start - size,
            },
          ]
        : [];
    })
    .sort((a, b) => a.remaining - b.remaining);
}
