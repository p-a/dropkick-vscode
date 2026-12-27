import {opportunities} from "./optimization";
import {listen} from "./panelMessages";
import { getDropkickConfig } from "./config";
import { screenDiff } from "./fixtures";
import * as vscode from "vscode";
import { analysis } from "./symbolIndex";
import { frameRows, exportTrace } from "./trace";
import { measure } from "./measurements";
import { selectionTiming, pc } from "./execution";
import type { TraceStep } from "./emulator";
import { panel } from "./panels";
import { hex } from "./hardware";
import type { DropkickSymbolRegistry } from "./languageFeatures";
import { normalizePosixPath } from "./diagnosticsParser";
type Counts = Record<string, number>;
type Profile = {
  total: number;
  instructions: Record<number, [number, number]>;
  routines: Counts;
  calls: Counts;
  lines: Counts;
  memory: Counts;
  frames: number[];
  stackWarnings: number[];
};
export function summarize(trace: TraceStep[]) {
  return analysis().analysis({ op: "execution", input: { trace } }) as Profile;
}
// Only compare returns with calls that were actually observed in this trace.
export function stackIssues(trace: TraceStep[]) {
  const calls: { address: number; sp: number }[] = [],
    issues: string[] = [];
  trace.forEach(([pc, , regs, , , opcode], index) => {
    if (opcode === 0x20) calls.push({ address: (pc + 3) & 65535, sp: regs[3] });
    if (opcode === 0x60 && calls.length) {
      const expected = calls.pop()!,
        next = trace[index + 1];
      if (regs[3] !== ((expected.sp - 2) & 255) || (next && next[0] !== expected.address))
        issues.push(hex(pc) + " expected return to " + hex(expected.address));
    }
  });
  return issues;
}
type Location = { file: string; line: number };
type Capture = {
  build?: import("./buildSession").BuildSession;
  fingerprint?: string;
  video?: number[];
  standard?: { width: number; lines: number; name: string };
  trace: TraceStep[];
  origins: Record<number, Location>;
  symbols: [number, string][];
  ram?: number[];
  summary: string;
  changes: string[];
};
export const actions = {
  profile: "Profile Next Instructions",
  record: "Record Step",
  back: "Reverse Recorded Step",
  history: "Show Instruction History",
  compare: "Compare RAM Snapshots",
};
export function registerProfiler(context: vscode.ExtensionContext, registry: DropkickSymbolRegistry) {
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.captureTest", async () => {
      const session = vscode.debug.activeDebugSession;
      if (session?.type !== "dropkick-vice") throw Error("Pause a local VICE launch");
      const request = (mode: string, data = {}) =>
        session.customRequest("dropkick.rewind", { mode, ...data });
      const { names } = await request("bookmarks");
      if (!names.length) throw Error("Save a bookmark at the start of the routine, then pause at the end");
      const label = await vscode.window.showQuickPick(names as string[], {
        title: "Initial state · current pause supplies expected values",
      });
      if (!label) return;
      const range = await vscode.window.showInputBox({
        title: "RAM start and byte count (max 1024)",
        value: "$c000 16",
      });
      if (!range) return;
      const [address, size] = range
        .trim()
        .split(/\s+/)
        .map((s) => Number(s.replace("$", "0x")));
      const { test } = await request("fixture", { label, address, size });
      await vscode.window.showTextDocument(
        await vscode.workspace.openTextDocument({
          language: "json",
          content: JSON.stringify({ version: 1, execution: [test] }, null, 2) + "\n",
        }),
      );
    }),
    vscode.commands.registerCommand("dropkick.screenDiff", async () => {
      const session = vscode.debug.activeDebugSession;
      if (session?.type !== "dropkick-vice") throw Error("Pause local VICE first");
      const { indexed, hash, width, height } = await session.customRequest("dropkick.rewind", {
        mode: "screen",
      });
      const pixels = Buffer.from(indexed, "base64");
      const choice = await vscode.window.showQuickPick(
        ["Save expected indexed screen", "Compare with saved screen"],
        { title: "Visible screen SHA256 · " + hash },
      );
      if (!choice) return;
      if (choice.startsWith("Save")) {
        const uri = await vscode.window.showSaveDialog({ filters: { Indexed: ["idx"] } });
        if (uri) await vscode.workspace.fs.writeFile(uri, pixels);
        return;
      }
      const uri = (
        await vscode.window.showOpenDialog({ canSelectMany: false, filters: { Indexed: ["idx"] } })
      )?.[0];
      if (!uri) return;
      const diff = screenDiff(await vscode.workspace.fs.readFile(uri), pixels, width, height);
      panel(context, "Screen comparison", {
        title: "Expected · Current · Difference",
        summary: diff.changed + " changed pixels · " + hash,
        frame: diff.frame,
      });
    }),
    vscode.commands.registerCommand("dropkick.rewind", async () => {
      const session = vscode.debug.activeDebugSession;
      if (session?.type !== "dropkick-vice") throw Error("Pause a local VICE launch");
      const choices = {
        bookmark: "Save bookmark",
        restore: "Restore bookmark",
        diff: "Compare bookmark with current state",
        reverseOver: "Reverse step over",
        reverseOut: "Reverse step out to caller",
        reverseContinue: "Previous breakpoint address",
        lastWrite: "Last recorded store to address",
      };
      const pick = await vscode.window.showQuickPick(
        Object.entries(choices).map(([mode, label]) => ({ mode, label })),
        { title: "Recorded execution" },
      );
      if (!pick) return;
      const { mode } = pick;
      let label: string | undefined = "";
      if (mode === "restore" || mode === "diff") {
        const { names } = await session.customRequest("dropkick.rewind", { mode: "bookmarks" });
        if (!names.length) throw Error("Save a bookmark first");
        label = await vscode.window.showQuickPick(names as string[], { title: pick.label });
      } else if (mode === "bookmark" || mode === "lastWrite")
        label = await vscode.window.showInputBox({
          title: mode === "bookmark" ? "Bookmark name" : "Address ($d020) or symbol",
        });
      if (label === undefined) return;
      const id = String(Date.now());
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: pick.label, cancellable: true },
        async (_, token) => {
          const pending = session.customRequest("dropkick.rewind", { mode, label, id });
          const listener = token.onCancellationRequested(
            () => void session.customRequest("dropkick.cancelTrace", { id }),
          );
          try {
            return await pending;
          } finally {
            listener.dispose();
          }
        },
      );
      if (result.changes)
        panel(context, "Bookmark changes", {
          title: label,
          summary: result.changes.length + " register and RAM changes",
          info: result.changes.join("\n"),
        });
      else if (mode === "bookmark") void vscode.window.showInformationMessage("Saved " + label);
    }),
  );
  const previous = new Map<string, number>();
  const heat = vscode.window.createTextEditorDecorationType?.({ isWholeLine: true });
  if (heat) context.subscriptions.push(heat);
  for (const action of Object.keys(actions) as (keyof typeof actions)[]) {
    context.subscriptions.push(
      vscode.commands.registerCommand("dropkick." + action, async () => {
        const session = vscode.debug.activeDebugSession;
        if (session?.type !== "dropkick-vice")
          return vscode.window.showWarningMessage("Pause a Dropkick VICE debug session first.");
        const editor = vscode.window.activeTextEditor;

        const count =
          action === "profile"
            ? await vscode.window.showInputBox({
                title: "Advance VICE by up to 20000 instructions",
                value: "256",
              })
            : "1";
        if (!count) return;
        const id = String(Date.now());
        const capture = () => session.customRequest("dropkick.trace", { action, count: Number(count), id });
        const data: Capture =
          action === "profile"
            ? await vscode.window.withProgress(
                {
                  location: vscode.ProgressLocation.Notification,
                  title: "Profiling up to " + count + " instructions",
                  cancellable: true,
                },
                async (_, token) => {
                  const pending = capture();
                  const listener = token.onCancellationRequested(
                    () => void session.customRequest("dropkick.cancelTrace", { id }),
                  );
                  try {
                    return await pending;
                  } finally {
                    listener.dispose();
                  }
                },
              )
            : await capture();
        if (action === "record" || action === "back") return;
        const rows = data.build?.emissions ?? [];
        const labels = new Map(data.symbols);
        const label = (n: number) => labels.get(n) ?? hex(n);
        if (data.ram) {
          const modified = rows.flatMap((i) =>
            i.bytes.split(" ").flatMap((b, n) => {
              const addr = pc(i) + n;
              return parseInt(b, 16) !== data.ram![addr]
                ? [label(addr) + "  " + b + " → " + data.ram![addr].toString(16)]
                : [];
            }),
          );
          panel(context, "Dropkick · RAM", {
            title: "Memory changes",
            summary: data.summary,
            info: [
              "RAM vs assembled instructions (" + modified.length + ")",
              ...modified.slice(0, 512),
              "Since previous snapshot (first 1024)",
              ...data.changes,
            ].join("\n"),
          });
          return;
        }
        const trace = data.trace;
        if (!trace.length)
          return vscode.window.showInformationMessage("Run Profile or Record Step to capture instructions.");
        const profile = summarize(trace);
        const { points } = measure(trace);
        const probability = (addr: number) => {
          const [, , taken, fall] = points[addr] ?? [];
          return taken + fall ? " · " + ((100 * taken) / (taken + fall)).toFixed(1) + "% taken" : "";
        };
        const key = session.id + ":" + data.fingerprint + ":" + trace.length;
        const last = action === "profile" && data.fingerprint ? previous.get(key) : undefined;
        if (action === "profile" && data.fingerprint) {
          previous.set(key, profile.total);
          if (previous.size > 64) previous.delete([...previous.keys()][0]);
        }
        const byAddress = new Map(rows.map((i) => [pc(i), i]));
        const listing = trace.map(([addr, cost, regs, mem, store, opcode, line], index) => {
          const i = byAddress.get(addr);
          const changed = i && parseInt(i.bytes.slice(0, 2), 16) !== opcode;
          return {
            addr,
            text: [
              hex(addr),
              changed ? "modified" : (i?.mnemonic ?? hex(opcode)),
              cost + "c",
              "L" + line,
              ...regs.map(
                (v, n) =>
                  ["A", "X", "Y", "SP"][n] + " " + v + (index && trace[index - 1][2][n] !== v ? "*" : ""),
              ),
              mem === null ? "" : label(mem) + (store === null ? "" : " ← " + store),
            ].join("  "),
          };
        });
        const sort = (counts: Counts, describe: (s: string) => string) =>
          Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 64)
            .map(([k, v]) => describe(k) + "   " + v);
        const hot = Object.entries(profile.instructions).sort((a, b) => b[1][1] - a[1][1]);
        const advice=opportunities(trace).filter(r=>r.penalty);
        const hints=new Map(advice.map(r=>[r.address," · "+r.penalty+" page-cross cycles · "+r.reason]));
        const max = hot[0][1][1];
        if (heat && editor && !editor.document.isDirty)
          editor.setDecorations(
            heat,
            hot.flatMap(([k, [hits, cycles]]) => {
              const loc = data.origins[+k];
              if (
                !loc ||
                normalizePosixPath(loc.file) !== normalizePosixPath(editor.document.uri.fsPath) ||
                loc.line > editor.document.lineCount
              )
                return [];
              return [
                {
                  range: editor.document.lineAt(loc.line - 1).range,
                  renderOptions: {
                    after: {
                      contentText: "  " + hits + "× · " + cycles + "c" + probability(+k)+(hints.get(+k)??""),
                      color: "hsl(" + Math.round(100 - (100 * cycles) / max) + ",80%,60%)",
                    },
                  },
                },
              ];
            }),
          );
        const code = rows.filter((i) => profile.instructions[pc(i)]);
        const first = byAddress.get(trace[0][0]);
        const timing =
          first &&
          (await selectionTiming(
            registry.request,
            [first, ...code.filter((i) => i !== first)],
            rows,
            data.build?.blocks ?? [],
          ));
        const info = [
          ...stackIssues(trace).map((msg) => "Possible stack corruption · " + msg),
          "Optimization candidates · observed page penalties, excluding VIC stalls. Re-profile after layout changes.",
          ...advice.slice(0,20).map(r=>{
            const loc=data.origins[r.address];
            return label(r.address)+(loc?" · "+loc.file+":"+loc.line:"")+hints.get(r.address);
          }),
          "Routine self cycles",
          ...sort(profile.routines, (k) => label(+k)),
          "Call graph",
          ...sort(profile.calls, (k) => k.split(":").map(Number).map(label).join(" → ")),
          "Direct and indexed memory accesses",
          ...sort(profile.memory, (k) => label(+k)),
          "Raster lines by cycles starting there",
          ...sort(profile.lines, (k) => k),
          "Captured cycles per frame (edges may be partial)",
          profile.frames.join(" / "),
          "Stack near exhaustion at " + (profile.stackWarnings.map(hex).join(", ") || "no sampled PCs"),
          "Static CPU estimate for visited instructions: " +
            (timing && !timing.unknown ? timing.min + "–" + timing.max : "unknown"),
        ];
        const summary =
          trace.length +
          " instructions · " +
          profile.total +
          " " +
          (data.standard?.name ?? "raster") +
          " cycles" +
          (last === undefined
            ? ""
            : profile.total > last
              ? " · slower by " + (profile.total - last) + " cycles"
              : " · change " + (profile.total - last) + " cycles");
        const view = panel(context, "Dropkick · " + actions[action], {
          title: "6510 trace",
          chart: data.standard
            ? {
                ...data.standard,
                lineRows: frameRows(trace, data.standard.name === "NTSC",data.standard.name),
                estimates: Object.fromEntries(rows.map((e) => [pc(e), e.cycles])),
                labels: Object.fromEntries(data.symbols),
                trace,
                video: data.video ?? [],
                budget:
                  getDropkickConfig(data.build ? vscode.Uri.file(data.build.entry) : undefined).studio
                    ?.budget ?? vscode.workspace.getConfiguration("dropkick.timing").get("budget", 0),
              }
            : undefined,
          summary,
          info: info.join("\n"),
          hot: hot.map(([addr, [hits, cost]]) => ({
            addr: +addr,
            text: label(+addr) + " · " + hits + " hits · " + cost + " cycles" + probability(+addr)+(hints.get(+addr)??""),
            weight: cost / max,
          })),
          listing,
        });
        listen(view.webview,async (msg) => {
          if (msg.exportTrace) {
            const file = await vscode.window.showSaveDialog({
              filters: { Trace: ["jsonl"] },
              saveLabel: "Export new trace",
            });
            if (file)
              await exportTrace(file.fsPath, trace, {
                origins: data.origins,
                revision: data.build?.id,
                standard: data.standard?.name ?? "unknown",
                machine: data.video,
              });
            return;
          }
          const loc = data.origins[msg.address];
          if (!loc?.file) return;
          const pos = new vscode.Position(loc.line - 1, 0);
          await vscode.window.showTextDocument(vscode.Uri.file(loc.file), {
            viewColumn: vscode.ViewColumn.One,
            selection: new vscode.Range(pos, pos),
          });
        });
        view.onDidDispose(() => {
          if (heat) editor?.setDecorations(heat, []);
        });
      }),
    );
  }
}
