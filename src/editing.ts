import * as vscode from "vscode";
import { analysis, indexSourceDocument, referencesAt } from "./symbolIndex";
import { getDropkickConfig, getWorkspaceRoot } from "./config";
import type { DropkickWasmHost, WasmAssembleResult } from "./wasmHost";
import { flowReview, filterNotes } from "./flowReview";
import { rows, selectionTiming, decode } from "./execution";
import { callers, selection } from "./timing";
import { normalizePosixPath } from "./diagnosticsParser";
import type { Ready, Row } from "./inspection";
import type { DropkickSymbolRegistry } from "./languageFeatures";
import { hex } from "./hardware";

export function review(program: Ready): Row[] {
  const { emissions, source } = program.snapshot;
  const candidates = analysis().analysis({ op: "execution", input: { review: rows(emissions) } }) as [
    number,
    string,
  ][];
  const result: Row[] = candidates.map(([n, message]) => ({
    text: emissions[n].address + " · " + message,
    origin: emissions[n],
  }));
  const files = new Map<string, string[]>();
  for (const line of source) {
    if (!files.has(line.file)) files.set(line.file, []);
    if (line.line < 1000000) files.get(line.file)![line.line] = line.text;
  }
  const docs = Array.from(files, ([file, text]) => indexSourceDocument(file, text.join("\n")));
  for (const doc of docs)
    for (const d of doc.flat) {
      if (
        ["label", "const", "macro", "function"].includes(d.kind) &&
        !referencesAt(docs, d.file, d.line, d.startCol, false).length
      )
        result.push({
          origin: d,
          text: "No resolved uses · " + d.kind + " " + d.fullName + " (check external references)",
        });
    }
  const visible = filterNotes(
    [...result, ...flowReview(program)],
    files,
    vscode.workspace.getConfiguration("dropkick.analysis").get<string[]>("disabled", []),
  );
  return visible.length ? visible : [{ text: "No optimization candidates found." }];
}
export function explain(program: Ready, editor: vscode.TextEditor): Row[] {
  return selection(program, editor, false).map((i) => {
    const { bytes, target } = decode(i);
    const reason =
      i.mode === "Immediate"
        ? "Literal operand after #"
        : i.mode === "Relative"
          ? "Signed displacement to " + hex(target)
          : i.mode?.startsWith("ZeroPage")
            ? "One-byte address in page zero"
            : i.mode?.startsWith("Absolute")
              ? hex(target) +
                (target > 255
                  ? " needs a 16-bit address"
                  : " encoded as 16 bits · check forced mode and CPU forms")
              : i.mode?.includes("Indirect")
                ? "Address read through a pointer"
                : "CPU instruction form";
    return {
      origin: i,
      text: [i.address, i.mnemonic, i.mode, reason, bytes.length + " B", i.cycles + " cycles"].join(" · "),
    };
  });
}
export function transform(source: string, start: number, end: number, kind: string, name: string) {
  if (!/^[a-zA-Z_]\w*$/.test(name)) throw Error("Choose a simple identifier");
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  const selected = source.slice(start, end);
  if (kind === "constant") {
    if (!/^(?:\$[0-9a-f]+|%[01]+|\d+)$/i.test(selected)) throw Error("Select a complete numeric literal");
    return ".const " + name + " = " + selected + nl + source.slice(0, start) + name + source.slice(end);
  }
  if (
    !selected.trim() ||
    source.slice(0, start).split("\n").at(-1)?.trim() ||
    (!selected.endsWith("\n") && source.slice(end).split("\n")[0].trim())
  )
    throw Error("Select complete source lines");
  const body = selected.trimEnd();
  const macro = kind === "macro";
  if (
    !macro &&
    body.split(/\r?\n/).some((line) => {
      const code = line.split("//")[0].trim();
      return (
        code &&
        !/^(lda|sta|ldx|stx|ldy|sty|and|ora|eor|adc|sbc|cmp|cpx|cpy|bit|dex|dey|inx|iny|tax|tay|txa|tya|asl|lsr|rol|ror|inc|dec|clc|sec|nop)\b/i.test(
          code,
        )
      );
    })
  )
    throw Error("Subroutines need straight-line instructions without labels or stack operations");
  const rest = source.slice(end);
  const lineEnd = selected.endsWith("\n") ? nl : "";
  if (macro)
    return (
      ".macro " +
      name +
      "() {" +
      nl +
      body +
      nl +
      "}" +
      nl +
      source.slice(0, start) +
      name +
      "()" +
      lineEnd +
      rest
    );
  if (!/(?:^|\s)(?:rts|rti|jmp\s+\S+)\s*$/i.test(source.replace(/\/\/[^\n]*/g, "").trimEnd()))
    throw Error("End the file with RTS, RTI or JMP so execution cannot fall into the new routine");
  return (
    source.slice(0, start) +
    "jsr " +
    name +
    lineEnd +
    rest +
    nl +
    name +
    ":" +
    nl +
    body +
    nl +
    "    rts" +
    nl
  );
}
function outputs(r: WasmAssembleResult) {
  return JSON.stringify([
    r.prg && Buffer.from(r.prg).toString("base64"),
    ...r.files.map((f) => [f.name, Buffer.from(f.bytes).toString("base64")]),
  ]);
}
export function listing(r: WasmAssembleResult) {
  return (r.snapshot?.emissions ?? [])
    .map((i) => [i.address, i.bytes.padEnd(10), i.mnemonic, i.mode, i.cycles].join("  "))
    .join("\n");
}
export function registerEditing(
  context: vscode.ExtensionContext,
  registry: DropkickSymbolRegistry,
  host: DropkickWasmHost,
) {
  if (!vscode.workspace.registerTextDocumentContentProvider) return;
  const docs = new Map<string, string>();
  let sequence = 0;
  const virtual = (name: string, text: string) => {
    const uri = vscode.Uri.from({ scheme: "dropkick-preview", path: "/" + name, query: String(++sequence) });
    docs.set(uri.toString(), text);
    return uri;
  };
  const decoration = vscode.window.createTextEditorDecorationType({ after: { margin: "0 0 0 3em" } });
  let revision = 0;
  async function inline() {
    const current = revision;
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "dropkick") return;
    editor.setDecorations(decoration, []);
    const program = registry.program(normalizePosixPath(editor.document.uri.fsPath));
    if (!program?.snapshot) return;
    const ready = { ...program, snapshot: program.snapshot };
    const code = selection(ready, editor, false);
    if (!code.length) return;
    const cfg = vscode.workspace.getConfiguration("dropkick.timing", editor.document.uri);
    const budget = cfg.get<number>("budget", 0);
    let text = "",
      warning = false;
    if (editor.selection.isEmpty) {
      if (!vscode.workspace.getConfiguration("dropkick", editor.document.uri).get("inlineExpansion", true))
        return;
      if (!code[0].call || !callers(ready, code[0]).length) return;
      text =
        code
          .slice(0, 5)
          .map((i) => i.mnemonic + " " + i.bytes)
          .join("  ·  ") + (code.length > 5 ? " …" : "");
    } else {
      const result = await selectionTiming(
        registry.request,
        code,
        program.snapshot.emissions,
        program.snapshot.blocks,
      );
      if (current !== revision) return;
      const cycles = result.max + 40 * cfg.get<number>("badLines", 0) + 2 * cfg.get<number>("spriteLines", 0);
      warning = budget > 0 && cycles > budget;
      text =
        result.unknown || program.snapshot.truncated
          ? "Timing incomplete"
          : cycles +
            "c · PAL " +
            Math.floor(cycles / 63) +
            " lines + " +
            (cycles % 63) +
            "c   " +
            (budget
              ? "▰".repeat(Math.min(12, Math.ceil((cycles * 12) / budget))) +
                " " +
                (warning ? "over by " + (cycles - budget) : budget - cycles + " left")
              : "");
    }
    editor.setDecorations(decoration, [
      {
        range: editor.document.lineAt(editor.selection.start.line).range,
        renderOptions: { after: { contentText: text, color: warning ? "#f58b67" : "#70bca4" } },
      },
    ]);
  }
  let timer: NodeJS.Timeout;
  const update = () => {
    clearTimeout(timer);
    revision++;
    timer = setTimeout(() => void inline().catch((e) => console.warn("Timing unavailable", e)), 140);
  };
  context.subscriptions.push(
    decoration,
    { dispose: () => clearTimeout(timer) },
    registry.onListing(update),
    vscode.workspace.onDidChangeConfiguration(update),
    vscode.window.onDidChangeTextEditorSelection(update),
    vscode.workspace.registerTextDocumentContentProvider("dropkick-preview", {
      provideTextDocumentContent: (uri) => docs.get(uri.toString()),
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => docs.delete(doc.uri.toString())),
    vscode.commands.registerCommand("dropkick.extract", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const { document, selection } = editor;
      const original = document.getText(),
        version = document.version;
      const kind = await vscode.window.showQuickPick(["constant", "macro", "subroutine"], {
        title: "Extract selection",
      });
      if (!kind) return;
      const name = await vscode.window.showInputBox({ title: "New " + kind + " name" });
      if (!name) return;
      try {
        const text = transform(
          original,
          document.offsetAt(selection.start),
          document.offsetAt(selection.end),
          kind,
          name,
        );
        const file = normalizePosixPath(document.uri.fsPath);
        const entry = registry.program(file)?.entryPath ?? file;
        const cfg = getDropkickConfig(document.uri);
        const build = (source: string) =>
          host.assemble(entry, cfg, getWorkspaceRoot(document.uri), undefined, false, { file, text: source });
        const [before, after] = await Promise.all([build(original), build(text)]);
        if (!before.ok || !after.ok)
          throw Error(
            [...before.diagnostics, ...after.diagnostics].map((d) => d.message).join("\n") ||
              "Cannot verify preview",
          );
        if (
          !after.loadedFiles.includes(file) ||
          after.snapshot?.truncated ||
          before.snapshot?.truncated ||
          after.execPlugins.length
        )
          throw Error("Cannot verify all outputs");
        const same = outputs(before) === outputs(after);
        if (kind !== "subroutine" && !same)
          throw Error("Generated bytes changed. Check random seeds, scope and addressing.");
        const show = (a: string, b: string, title: string) =>
          vscode.commands.executeCommand("vscode.diff", virtual("Before", a), virtual("After", b), title);
        await show(original, text, "Extract " + name);
        const notice = same
          ? "Generated files match."
          : "Subroutine changes addresses and adds JSR/RTS (12 cycles). Review relocation and stack usage.";
        let choice = await vscode.window.showInformationMessage(notice, "Apply", "Compare assembly");
        if (choice === "Compare assembly") {
          await show(listing(before), listing(after), "Generated instructions");
          choice = await vscode.window.showInformationMessage(notice, "Apply");
        }
        if (choice !== "Apply") return;
        if (document.isClosed || document.version !== version || document.getText() !== original)
          throw Error("Source changed during preview");
        const check = await build(text);
        if (!check.ok || outputs(check) !== outputs(after)) throw Error("Build changed during preview");
        const change = new vscode.WorkspaceEdit();
        change.replace(
          document.uri,
          new vscode.Range(document.positionAt(0), document.positionAt(original.length)),
          text,
        );
        if (!(await vscode.workspace.applyEdit(change))) throw Error("Editor rejected change");
      } catch (e) {
        void vscode.window.showErrorMessage(String(e));
      }
    }),
  );
}
