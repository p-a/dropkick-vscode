import { analysis } from "./symbolIndex";
import type { AssemblySnapshot } from "../vendor/dropkick.mjs";
export type Emission = AssemblySnapshot["emissions"][number];
export const pc = (i: Emission) => parseInt(i.address.slice(1), 16);

// Shared by emitted instructions and the debugger's live disassembly.
export function relativeTarget(next: number, offset: number) {
  return (next + ((offset << 24) >> 24)) & 65535;
}
export function decode(i: Emission) {
  const bytes = Uint8Array.from(i.bytes.split(" "), (v) => parseInt(v, 16));
  const next = (pc(i) + bytes.length) & 65535;
  const target = i.mode === "Relative" ? relativeTarget(next, bytes[1]) : bytes[1] + 256 * (bytes[2] ?? 0);
  return { bytes, next, target };
}

export function rows(all: Emission[], selection = all) {
  const selected = new Set(selection);
  return all.map((i) => [
    pc(i),
    i.mnemonic ?? "",
    i.mode ?? "",
    Array.from(decode(i).bytes),
    i.cycles,
    selected.has(i),
  ]);
}
type Step = [number, number, number];
export function analyze(
  code: Emission[],
  all = code,
  blocks: AssemblySnapshot["blocks"] = [],
  stop?: number,
) {
  const input = {
    code: rows(all, code),
    start: code.length ? pc(code[0]) : 65536,
    last: code.length ? pc(code[code.length - 1]) : 0,
    stop,
    ranges: blocks.filter((b) => !b.virtual).map((b) => [b.start, b.start + b.size]),
  };
  return unpack(all, analysis().analysis({ op: "execution", input }));
}
let serial = Date.now();
const indices = new WeakMap<Emission[], { session: number; index: Map<Emission, number> }>();
export async function selectionTiming(
  request: import("./languageClient").EditorRequest,
  code: Emission[],
  all: Emission[],
  blocks: AssemblySnapshot["blocks"],
  stop?: number,
) {
  let graph = indices.get(all);
  const install = !graph;
  if (!graph) {
    graph = { session: ++serial, index: new Map(all.map((e, n) => [e, n])) };
    indices.set(all, graph);
  }
  const input = {
    session: graph.session,
    stop,
    start: pc(code[0]),
    last: pc(code[code.length - 1]),
    selected: code.map((e) => graph.index.get(e)),
  };
  const send = (full: boolean) =>
    request<{ miss?: boolean }>({
      op: "execution",
      input: full
        ? {
            ...input,
            code: rows(all),
            ranges: blocks.filter((b) => !b.virtual).map((b) => [b.start, b.start + b.size]),
          }
        : input,
    });
  const result = await send(install);
  return unpack(all, result.miss ? await send(true) : result);
}
function unpack(all: Emission[], raw: unknown) {
  const r = raw as {
    min?: number;
    max?: number;
    unknown?: string;
    best?: Step[];
    worst?: Step[];
  };
  const path = (steps: Step[] = []) => steps.map(([n, low, high]) => ({ instruction: all[n], low, high }));
  return {
    min: r.min ?? Infinity,
    max: r.unknown ? Infinity : (r.max ?? Infinity),
    unknown: r.unknown ?? undefined,
    best: path(r.best),
    worst: path(r.worst),
  };
}
