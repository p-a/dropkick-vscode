import type { Outcome } from "./assemblyTests";
import * as path from "node:path";
export function affected(entry: string, root: string, deps: Set<string> | undefined, files: string[]) {
  return files.some(
    (f) =>
      f === entry ||
      deps?.has(f) ||
      (path.dirname(f) === root &&
        /^dropkick(?:\.(tests|studio|baselines))?\.json$/.test(path.basename(f))) ||
      (!deps && f.startsWith(root + path.sep)),
  );
}
export type Summary = Pick<Outcome, "file" | "line" | "id" | "name" | "passed" | "cycles"> & {
  bytes?: number;
  label: string;
};
export function summarize(o: Outcome, old?: Summary): Summary {
  const cycles = o.metrics?.max ?? o.cycles,
    bytes = o.metrics?.bytes;
  const metric = (n: number | undefined, p: number | undefined, u: string) =>
    n === undefined
      ? ""
      : " · " + n + " " + u + (p === undefined || n === p ? "" : " (" + (n > p ? "+" : "") + (n - p) + ")");
  return {
    id: o.id,
    file: o.file,
    line: o.line,
    name: o.name,
    passed: o.passed,
    cycles,
    bytes,
    label:
      (o.passed ? (old?.passed === false ? "Fixed" : "Passed") : old?.passed ? "New failure" : "Failed") +
      metric(cycles, old?.cycles, "cycles") +
      metric(bytes, old?.bytes, "bytes"),
  };
}
export function explainIssue(message: string, line: string) {
  const distance = /out of range \((-?\d+) bytes\)/i.exec(message);
  const branch = /^\s*(bne|beq|bcc|bcs|bmi|bpl|bvc|bvs)\s+([\w.]+)\s*(?:\/\/.*)?$/i.exec(line);
  if (distance && /branch/i.test(message)) {
    const n = Number(distance[1]);
    const inverse: Record<string, string> = {
      bne: "beq",
      beq: "bne",
      bcc: "bcs",
      bcs: "bcc",
      bmi: "bpl",
      bpl: "bmi",
      bvc: "bvs",
      bvs: "bvc",
    };
    if (!branch)
      return "Check the displacement from the end of the instruction against the selected CPU's branch width. Move the destination closer.";
    return (
      "The signed displacement from the next instruction must be −128…127. Move the target at least " +
      Math.max(n - 127, -128 - n, 0) +
      " bytes closer, or preview this longer sequence (+3 bytes). Choose a unique label and recheck timing.\n\n    " +
      inverse[branch[1].toLowerCase()] +
      " dkSkip\n    jmp " +
      branch[2] +
      "\ndkSkip:"
    );
  }
  for (const [pattern, hint] of [
    [
      /overlap|collision/i,
      "Inspect the memory map for intersecting segments, including alignment padding. Move one segment or shorten its fill.",
    ],
    [
      /zero.page|truncat/i,
      "Check the final address after adding offsets. Zero page keeps only $00…$ff. Remove the forced mode if an absolute operand is required.",
    ],
    [
      /addressing|operand|opcode|instruction/i,
      "Check the active .cpu and mnemonic. # selects an immediate value. ($fb),y reads a pointer before adding Y. Check the encoded bytes in Addressing Modes.",
    ],
    [
      /unknown|undefined|unresolved|not defined/i,
      "Check spelling, namespace and conditional imports. Verify the selected target defines and library search paths.",
    ],
    [
      /cycle|budget|deadline/i,
      "Profile the routine and inspect taken branches, indexed page crossings and the current video standard.",
    ],
    [
      /bank|shadow/i,
      "Check $01 for CPU visibility and $dd00 and $d018 for VIC-II fetches. Inspect the active memory layout.",
    ],
    [
      /macro|argument/i,
      "Check the expansion site and argument count, then inspect the macro definition and local label scope.",
    ],
  ] as const)
    if (pattern.test(message)) return hint;
  return "Check the first error in Problems and inspect its source location. Rebuild the selected entry after fixing it to rule out follow-on errors.";
}
