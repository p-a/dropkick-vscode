import * as path from "node:path";
import * as vscode from "vscode";
import type { LiveMemory, MemoryStop } from "./liveMemory";
import type { MappedLocation } from "./lineMap";

export interface CpuStop {
  text: { full: string; compact: string };
  changes?: string[];
  location?: MappedLocation;
  memory: MemoryStop;
}

export type ShowCpu = (sessionId: string, stop?: CpuStop) => void;

export function decode6502Flags(value: number): string {
  return [..."NV-BDIZC"].map((flag, i) =>
    flag === "-" || (value & (0x80 >> i)) ? flag : "."
  ).join("");
}

/** A missing register is unknown, never an implied zero. */
export function cpuText(pc: number, read: (name: string) => number | undefined, delta?: ReturnType<typeof cpuChanges>): CpuStop["text"] {
  const mark = (name: string) => (delta?.changed.includes(name) ? "•" : "") + name + " ";
  const hex = (value: number, digits = 2) => "$" + value.toString(16).padStart(digits, "0");
  const address = "PC " + hex(pc, 4);
  const parts = [address];
  const sp = read("SP");
  if (sp !== undefined) parts.push(mark("SP") + hex(sp));
  const flags = read("FL") ?? read("P");
  const status = flags === undefined ? "" : mark("P") + hex(flags) + " " + decode6502Flags(flags)
    + (delta?.flags.length ? " " + delta.flags.join(" ") : "");
  if (status) parts.push(status);
  for (const name of ["A", "X", "Y"]) {
    const value = read(name);
    if (value !== undefined) parts.push(mark(name) + hex(value));
  }
  const line = read("LIN");
  const cycle = read("CYC");
  if (line !== undefined && cycle !== undefined) parts.push("Raster " + line + ":" + cycle);
  return { full: parts.join("  "), compact: status ? address + "  " + status : address };
}

export type CpuSample = Record<string, number | undefined>;

export function cpuChanges(previous: CpuSample, current: CpuSample) {
  const changes: string[] = [];
  const changed: string[] = [];
  const flags: string[] = [];
  for (const name of ["PC", "A", "X", "Y", "SP", "P", "00", "01"]) {
    const from = previous[name], to = current[name];
    if (from === undefined || to === undefined || from === to) continue;
    const hex = (n: number) => "$" + n.toString(16).padStart(name === "PC" ? 4 : 2, "0");
    changes.push(name + "   " + hex(from) + " → " + hex(to));
    changed.push(name);
    if (name !== "P") continue;
    [..."NV-BDIZC"].forEach((flag, i) => {
      const mask = 128 >> i;
      if (flag === "-" || !((from ^ to) & mask)) return;
      flags.push(flag + (to & mask ? "+" : "−"));
      changes.push(flag + (to & mask ? "   0 → 1" : "   1 → 0"));
    });
  }
  return { changes, changed, flags };
}

/** The debugger can stop before VS Code opens the corresponding source editor. */
export function registerCpuDisplay(context: vscode.ExtensionContext, memory?: LiveMemory): ShowCpu {
  const stops = new Map<string, CpuStop>();
  const inline = vscode.window.createTextEditorDecorationType({
    after: {
      margin: "0 0 0 2em",
      color: new vscode.ThemeColor("editor.inlineValuesForeground"),
      backgroundColor: new vscode.ThemeColor("editor.inlineValuesBackground"),
    },
  });
  const bar = vscode.window.createStatusBarItem("dropkick.cpu", vscode.StatusBarAlignment.Left, 120);
  bar.name = "Dropkick CPU";
  bar.command = "dropkick.goToPc";
  bar.tooltip = "Click to go to the paused instruction · 6510 registers · NV-BDIZC · dots indicate clear flags · raster line:cycle";
  let decorated: vscode.TextEditor[] = [];
  let disposed = false;

  function render() {
    if (disposed) return;
    const session = vscode.debug.activeDebugSession;
    const stop = session && stops.get(session.id);
    memory?.select(session?.type === "dropkick-vice" ? session.id : undefined, stop?.memory);
    const loc = stop?.location;
    const mode = stop && vscode.workspace.getConfiguration("dropkick",
      loc ? vscode.Uri.file(loc.file) : session?.workspaceFolder?.uri
    ).get<string>("vice.registerDisplay", "inline");
    const editors = (mode === "inline" || mode === "both") && loc
      ? vscode.window.visibleTextEditors.filter(({ document }) =>
          document.uri.scheme === "file" && path.relative(document.uri.fsPath, loc.file) === "" &&
          loc.line >= 1 && loc.line <= document.lineCount)
      : [];

    decorated.filter(editor => !editors.includes(editor)).forEach(editor => editor.setDecorations(inline, []));
    decorated = editors;
    if (!stop || mode === "off") return bar.hide();
    const hover = ["Click to go to the paused instruction · NV-BDIZC · dots indicate clear flags", ...(stop.changes ?? [])].join("\n");
    bar.tooltip = hover;
    if (mode === "both" || !editors.length) {
      bar.text = stop.text.full;
      bar.show();
    } else {
      bar.hide();
    }
    if (!loc) return;
    const contentText = mode === "both" ? stop.text.compact : stop.text.full;
    editors.forEach(editor => {
      const row = loc.line - 1;
      const end = editor.document.lineAt(row).text.length;
      editor.setDecorations(inline, [{
        range: new vscode.Range(row, 0, row, end),
        hoverMessage: stop.changes?.join("  \n"),
        renderOptions: { after: { contentText } },
      }]);
    });
  }

  context.subscriptions.push(
    inline, bar,
    vscode.debug.onDidChangeActiveDebugSession(render),
    vscode.window.onDidChangeVisibleTextEditors(render),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("dropkick.vice.registerDisplay")) render();
    }),
    { dispose() { disposed = true; stops.clear(); decorated = []; } },
  );
  return (id, stop) => {
    if (disposed) return;
    if (stop) stops.set(id, stop);
    else if (!stops.delete(id)) return;
    if (vscode.debug.activeDebugSession?.id === id) render();
  };
}
