import { analyze, selectionTiming } from "./execution";
import * as vscode from "vscode";
import type { AssemblySnapshot, Origin } from "../vendor/dropkick.mjs";
import type { Ready, Row } from "./inspection";
import { normalizePosixPath } from "./diagnosticsParser";

type Emission = AssemblySnapshot["emissions"][number];

export function callers(program: Ready, instruction: Emission): Origin[] {
  const { files, calls } = program.snapshot.lines;
  const stack: Origin[] = [];
  let call = instruction.call;
  while (call) {
    const n = (call - 1) * 3;
    stack.push({ file: files[calls[n]], line: calls[n + 1] - 1 });
    call = calls[n + 2];
  }
  return stack;
}

const byLine = new WeakMap<AssemblySnapshot, Map<string, Map<number, Emission[]>>>();
const order = new WeakMap<AssemblySnapshot, Map<Emission, number>>();
export function selection(program: Ready, editor: vscode.TextEditor, wholeFile: boolean) {
  const file = normalizePosixPath(editor.document.uri.fsPath);
  const { start, end, isEmpty } = editor.selection;

  let index = byLine.get(program.snapshot);
  if (!index) {
    index = new Map();
    for (const ins of program.snapshot.emissions)
      for (const o of [ins, ...callers(program, ins)]) {
        const lines = index.get(o.file) ?? new Map<number, Emission[]>();
        index.set(o.file, lines);
        const list = lines.get(o.line) ?? [];
        if (list.at(-1) !== ins) list.push(ins);
        lines.set(o.line, list);
      }
    byLine.set(program.snapshot, index);
    order.set(program.snapshot, new Map(program.snapshot.emissions.map((e, n) => [e, n])));
  }
  const lines = index.get(file);
  if (!lines) return [];
  if (start.line === end.line && !(isEmpty && wholeFile)) return lines.get(start.line) ?? [];
  const matches = new Set<Emission>();
  if (isEmpty && wholeFile) for (const items of lines.values()) items.forEach((e) => matches.add(e));
  else
    for (let n = start.line; n <= end.line - Number(!end.character); n++)
      lines.get(n)?.forEach((e) => matches.add(e));
  const offsets = order.get(program.snapshot)!;
  return [...matches].sort((a, b) => offsets.get(a)! - offsets.get(b)!);
}

export function estimate(code: Emission[]) {
  const { min, max } = analyze(code);
  return { min, max };
}

export async function timing(
  program: Ready,
  editor: vscode.TextEditor,
  request: import("./languageClient").EditorRequest,
): Promise<Row[]> {
  const code = selection(program, editor, true);
  if (!code.length) return [];
  const result = await selectionTiming(request, code, program.snapshot.emissions, program.snapshot.blocks);
  const cfg = vscode.workspace.getConfiguration("dropkick.timing", editor.document.uri);
  const budget = cfg.get<number>("budget", 0);
  // VIC-II bus slots, excluding BA lead time and instruction-specific stalls.
  const dma = 40 * cfg.get<number>("badLines", 0) + 2 * cfg.get<number>("spriteLines", 0);
  const rows: Row[] = [
    { text: "Paths from " + code[0].address + " until leaving selection. Local calls included." },
  ];
  if (!result || !Number.isFinite(result.min) || program.snapshot.truncated) {
    rows.push({
      text:
        result.unknown ??
        "Unknown timing — duplicate addresses, incomplete listing, loop or unsupported instruction.",
    });
  } else {
    rows.push({
      text: result.unknown
        ? "Incomplete — " + result.unknown
        : result.min === result.max
          ? "Exact CPU path"
          : "Estimated cycle range",
    });
    const min = result.min + dma;
    const max = result.max + dma;
    const range = (unit: number) =>
      (min / unit).toFixed(2) + "–" + (Number.isFinite(max) ? (max / unit).toFixed(2) : "?");
    rows.push({
      text:
        "Cycles " +
        min +
        "–" +
        (Number.isFinite(max) ? max : "unknown (loop or indirect jump)") +
        "   DMA allowance " +
        dma +
        "   PAL lines " +
        range(63) +
        "   NTSC lines " +
        range(65),
    });
    if (budget && !result.unknown) {
      const warning = max > budget;
      const message = (warning ? "May exceed" : "Within") + " budget of " + budget + " cycles";
      rows.push({ text: message });
      if (warning) void vscode.window.showWarningMessage(message);
    }
  }
  if (result.best.length && !result.unknown) {
    for (const [title, trace] of [
      ["Best", result.best],
      ["Worst", result.worst],
    ] as const) {
      rows.push({ text: title + " path (" + trace.length + " instructions)" });
      let total = dma;
      for (const step of trace.slice(0, 2048)) {
        const cost = title === "Worst" ? step.high : step.low;
        total += cost;
        rows.push({
          origin: step.instruction,
          text:
            (budget && total > budget ? "⚠ over budget  " : "") +
            step.instruction.address +
            "  " +
            step.instruction.mnemonic +
            "  +" +
            cost +
            "c   " +
            total +
            "c",
        });
      }
      if (trace.length > 2048) rows.push({ text: "Path display limited to 2048 steps" });
      if (result.min === result.max) break;
    }
  }
  rows.push({ text: "Selected instructions" });
  return rows.concat(
    code.map((i) => ({
      origin: i,
      text: [i.address, i.bytes, i.mnemonic, (i.cycles ?? "?") + "c"].join("    "),
    })),
  );
}
