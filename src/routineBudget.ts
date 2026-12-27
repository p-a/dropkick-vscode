import {Video,geometry} from "./machineState";
import {ntscArgs} from "./viceProcess";
import * as vscode from "vscode";
import { getDropkickConfig } from "./config";
import { selectionTiming, pc, Emission } from "./execution";
import type { AssembledProgram, DropkickSymbolRegistry } from "./languageFeatures";
import { normalizePosixPath } from "./diagnosticsParser";
import { project } from "./projectSession";
import { changed } from "./dashboard";
import { LatestJob } from "./jobs";

export type Budget = {
  start: string;
  stop: string;
  cycles?: number;
  bytes?: number;
  deadlineLine?: number;
  startLine?: number;
};
export function describeBudget(
  name: string,
  b: Budget,
  min: number,
  max: number,
  bytes: number,
  ntsc:Video,
  previous?: number,
) {
  const limit =
    b.deadlineLine === undefined ? Infinity : (b.deadlineLine - (b.startLine ?? 0)) * geometry(ntsc).width;
  const warning = max > (b.cycles ?? Infinity) || max > limit || bytes > (b.bytes ?? Infinity);
  const delta =
    previous !== undefined && previous !== max
      ? " · Δ " + (max > previous ? "+" : "") + (max - previous) + "c"
      : "";
  return {
    warning,
    text:
      name +
      " · " +
      (min === max ? max : min + "–" + max) +
      "c · " +
      bytes +
      " B" +
      delta +
      (max > limit ? " · raster deadline missed by " + (max - limit) + "c" : "") +
      (warning ? " · OVER" : ""),
  };
}
export function rangeFor(program: AssembledProgram, b: Budget) {
  const addr = (s: string) =>
    /^\$[0-9a-f]{1,4}$/i.test(s) ? parseInt(s.slice(1), 16) : program.symbols?.get(s);
  const start = addr(b.start),
    stop = addr(b.stop);
  if (start === undefined || stop === undefined || stop <= start) return;
  const code = program
    .snapshot!.emissions.filter((e) => pc(e) >= start && pc(e) < stop)
    .sort((a, b) => pc(a) - pc(b));
  if (!code.length || pc(code[0]) !== start) return;
  return { code, stop, size: stop - start };
}
export function registerBudgets(context: vscode.ExtensionContext, registry: DropkickSymbolRegistry) {
  const text = vscode.window.createTextEditorDecorationType({ after: { margin: "0 0 0 3em" } });
  const fast = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(64,183,130,0.18)",
    isWholeLine: true,
  });
  const slow = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(239,149,62,0.18)",
    isWholeLine: true,
  });
  const both = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(89,149,235,0.14)",
    isWholeLine: true,
  });
  const job = new LatestJob(),
    last = new Map<string, { id: string; max: number; prior?: number }>();
  let timer: NodeJS.Timeout;
  const update = () => {
    clearTimeout(timer);
    job.dispose();
    timer = setTimeout(
      () =>
        void job
          .run(async (signal) => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.document.languageId !== "dropkick") return;
            for (const d of [text, fast, slow, both]) editor.setDecorations(d, []);
            const file = normalizePosixPath(editor.document.uri.fsPath),
              p = registry.program(file);
            if (!p?.snapshot || !p.session || p.snapshot.truncated) {
              if (p) {
                project(p.entryPath, p.session?.profile, p.session?.target).timing = undefined;
                changed.fire();
              }
              return;
            }
            const cfg = vscode.workspace.getConfiguration("dropkick", editor.document.uri);
            const budgets = cfg.get<Record<string, Budget>>("timing.routines", {});
            const locations: { label: string; file: string; line: number }[] = [];
            const annotations: vscode.DecorationOptions[] = [],
              summaries: string[] = [];
            const best = new Set<number>(),
              worst = new Set<number>();
            const line = (e: Emission) =>
              e.file === file && e.line >= 0 && e.line < editor.document.lineCount;
            for (const [name, b] of Object.entries(budgets)) {
              signal.throwIfAborted();
              const span = rangeFor(p, b);
              if (!span) {
                summaries.push(name + " · unresolved boundaries");
                continue;
              }
              const result = await selectionTiming(
                registry.request,
                span.code,
                p.snapshot.emissions,
                p.snapshot.blocks,
                span.stop,
              );
              signal.throwIfAborted();
              if (result.unknown || !Number.isFinite(result.max)) {
                summaries.push(name + " · " + (result.unknown ?? "unknown timing"));
                continue;
              }
              const key = JSON.stringify([p.entryPath, p.session.profile, p.session.target, name, b]),
                old = last.get(key);
              const prior = old?.id === p.session.id ? old.prior : old?.max;
              const d = describeBudget(
                name,
                b,
                result.min,
                result.max,
                span.size,
                ntscArgs(getDropkickConfig(editor.document.uri).viceArgs),
                prior,
              );
              last.set(key, { id: p.session.id, max: result.max, prior });
              if (last.size > 256) last.delete([...last.keys()][0]);
              summaries.push(d.text);
              const at = span.code[0];
              locations.push({ label: d.text, file: at.file, line: at.line });
              if (line(at))
                annotations.push({
                  range: editor.document.lineAt(at.line).range,
                  renderOptions: { after: { contentText: d.text, color: d.warning ? "#f58b67" : "#70bca4" } },
                });
              if (cfg.get("timing.highlightPaths", false))
                for (const [steps, set] of [
                  [result.best, best],
                  [result.worst, worst],
                ] as const)
                  for (const step of steps) if (line(step.instruction)) set.add(step.instruction.line);
            }
            signal.throwIfAborted();
            if (editor !== vscode.window.activeTextEditor) return;
            const ranges = (lines: Set<number>, filter: (n: number) => boolean) =>
              [...lines].filter(filter).map((n) => editor.document.lineAt(n).range);
            editor.setDecorations(text, annotations);
            editor.setDecorations(
              fast,
              ranges(best, (n) => !worst.has(n)),
            );
            editor.setDecorations(
              slow,
              ranges(worst, (n) => !best.has(n)),
            );
            editor.setDecorations(
              both,
              ranges(best, (n) => worst.has(n)),
            );
            project(p.entryPath, p.session.profile, p.session.target).timing = {
              revision: p.session.id,
              rows: summaries,
              locations,
            };
            changed.fire();
          })
          .catch((e) => {
            if (e.name !== "AbortError") console.warn("Budget evaluation failed", e);
          }),
      180,
    );
  };
  context.subscriptions.push(
    text,
    fast,
    slow,
    both,
    job,
    registry.onListing(update),
    vscode.workspace.onDidChangeConfiguration(update),
    vscode.window.onDidChangeActiveTextEditor(update),
    { dispose: () => clearTimeout(timer) },
  );
  update();
}
