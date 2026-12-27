import * as vscode from "vscode";
import * as path from "node:path";
import { getDropkickConfig, getWorkspaceRoot } from "./config";
import { analysis } from "./symbolIndex";
import { normalizePosixPath } from "./diagnosticsParser";
import type { DropkickWasmHost } from "./wasmHost";
import type { DropkickSymbolRegistry, AssembledProgram } from "./languageFeatures";
import { decode } from "./execution";
import { binaries } from "./artifact";
import { selection } from "./timing";

const forms: Record<string, string> = {
  Immediate: "#value",
  ZeroPage: "$20",
  ZeroPageX: "$20,x",
  ZeroPageY: "$20,y",
  Absolute: "$2000",
  AbsoluteX: "$2000,x",
  AbsoluteY: "$2000,y",
  Indirect: "($2000)",
  IndirectX: "($20,x)",
  IndirectY: "($20),y",
  IndirectZ: "($20),z",
  Relative: "label",
  ZeroPageIndirect: "($20)",
  AbsoluteIndirectX: "($2000,x)",
  ZeroPageRelative: "$20,label",
  Implied: "",
  Accumulator: "",
  StackY: "($20,sp),y",
  Long: "[$20]",
  LongZ: "[$20],z",
};
const directives: Record<string, string> = {
  byte: "$00",
  word: "$1000",
  fill: "256, 0",
  const: "name = 0",
  label: "name = $1000",
  text: '"text"',
  macro: "name() {\n    \n}",
  function: "name(value) {\n    .return value\n}",
  align: "$100",
  cpu: "_6502",
  import: 'binary "file.bin"',
};
export function reference(cpu: string) {
  const rows = analysis().analysis({ op: "reference", cpu }) as [string, string, number | null][];
  return rows.map(([name, mode, op]) => {
    const operand = op === null ? directives[name.slice(1)] : forms[mode];
    return {
      label: name,
      description: mode + (op === null ? "" : " · opcode $" + op.toString(16).padStart(2, "0")),
      detail: name + (operand ? " " + operand : ""),
      operand,
    };
  });
}
export function candidates(p: AssembledProgram, count: number) {
  const used = new Set([0, 1]);
  for (const value of p.symbols?.values() ?? []) if (value >= 0 && value <= 255) used.add(value);
  for (const b of p.snapshot?.blocks ?? [])
    for (let n = Math.max(0, b.start); n < Math.min(256, b.start + b.size); n++) used.add(n);
  for (const e of p.snapshot?.emissions ?? []) {
    if (!e.mode || /Immediate|Relative|Implied|Accumulator/.test(e.mode)) continue;
    const { target } = decode(e);
    if (target < 256) {
      used.add(target);
      if (/Indirect/.test(e.mode)) used.add((target + 1) & 255);
    }
  }
  return Array.from({ length: 256 }, (_, n) => n).filter(
    (n) => n + count <= 256 && Array.from({ length: count }, (_, i) => n + i).every((x) => !used.has(x)),
  );
}
export function registerLanguageTools(
  context: vscode.ExtensionContext,
  registry: DropkickSymbolRegistry,
  host: DropkickWasmHost,
) {
  const register = (
    id: string,
    run: (editor: vscode.TextEditor, file: string, p?: AssembledProgram) => Promise<unknown>,
  ) =>
    context.subscriptions.push(
      vscode.commands.registerCommand("dropkick." + id, () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const file = normalizePosixPath(editor.document.uri.fsPath);
        return run(editor, file, registry.program(file));
      }),
    );
  register("reference", async (editor, file, p) => {
    const line = editor.selection.start.line;
    const ins = p?.snapshot?.emissions.find((i) => i.file === file && i.line === line);
    const cpu =
      editor.document
        .getText()
        .split(/\r?\n/)
        .slice(0, line + 1)
        .reverse()
        .map((l) => /^\s*\.cpu\s+(\w+)/.exec(l)?.[1])
        .find(Boolean) ?? "_6502";
    const items = reference(cpu).sort(
      (a, b) => Number(b.label === ins?.mnemonic) - Number(a.label === ins?.mnemonic),
    );
    const selected = await vscode.window.showQuickPick(items, {
      matchOnDescription: true,
      matchOnDetail: true,
      title:
        cpu +
        " reference · " +
        (ins ? ins.mnemonic + " " + ins.mode + " · " + ins.cycles + " cycles" : "choose a form to insert"),
    });
    if (!selected) return;
    const snippet = new vscode.SnippetString().appendText(selected.label);
    if (selected.operand) snippet.appendText(" ").appendPlaceholder(selected.operand);
    return editor.insertSnippet(snippet);
  });
  register("zeroPage", async (editor, _file, p) => {
    if (!p?.snapshot || p.snapshot.truncated) throw Error("Assemble the whole project first");
    const size = await vscode.window.showInputBox({ title: "Contiguous zero-page bytes", value: "1" });
    if (!size) return;
    const count = Number(size);
    if (!Number.isInteger(count) || count < 1 || count > 254) throw Error("Use 1–254 bytes");
    const addresses = candidates(p, count).map((n) => "$" + n.toString(16).padStart(2, "0"));
    const addr = await vscode.window.showQuickPick(addresses, {
      title: "Insert candidate base · check KERNAL, indexed and indirect use manually",
    });
    if (addr)
      return editor.insertSnippet(
        new vscode.SnippetString()
          .appendText(".label ")
          .appendPlaceholder("scratch")
          .appendText(" = " + addr + " // " + count + " bytes"),
      );
  });
  register("toggleExpansion", async (editor) => {
    const cfg = vscode.workspace.getConfiguration("dropkick", editor.document.uri);
    return cfg.update(
      "inlineExpansion",
      !cfg.get("inlineExpansion", true),
      vscode.ConfigurationTarget.Workspace,
    );
  });
  register("inspectExpansion", async (editor, _file, p) => {
    if (!p?.snapshot) return;
    const rows = selection({ ...p, snapshot: p.snapshot }, editor, false);
    const picked = await vscode.window.showQuickPick(
      rows.map((i) => ({
        label: i.address + "  " + i.mnemonic + "  " + i.bytes,
        description: i.mode + " · " + i.cycles + " cycles",
        i,
      })),
      { title: "Expanded instructions · choose to open definition" },
    );
    if (picked) {
      const { i } = picked;
      return vscode.window.showTextDocument(vscode.Uri.file(i.file), {
        selection: new vscode.Range(i.line, 0, i.line, 0),
      });
    }
  });
  register("migrate", async (editor, file, p) => {
    const cfg = getDropkickConfig(editor.document.uri);
    const result = await host.assemble(
      p?.entryPath ?? file,
      { ...cfg, strictKickass: true, incremental: false },
      getWorkspaceRoot(editor.document.uri),
    );
    const choices = [
      ...result.diagnostics.map((d) => ({
        label: d.message,
        description: d.file + ":" + d.line,
        open: () =>
          vscode.window.showTextDocument(vscode.Uri.file(d.file), {
            selection: new vscode.Range(Math.max(0, d.line - 1), 0, Math.max(0, d.line - 1), 0),
          }),
      })),
      ...[
        ["Discover project and import KickAss.cfg","dropkick.onboard"],["Compare default PRG with KickAssembler 5.25","dropkick.compareKick"],
        ["Choose project entry", "dropkick.selectEntryFile"],
        ["Review emitted addressing modes", "dropkick.addressing"],
        ["Check a reproducible build", "dropkick.verifyBuild"],
        ["Open strict compatibility settings", "workbench.action.openSettings"],
      ].map(([label, cmd]) => ({
        label,
        description: cmd,
        open: () =>
          vscode.commands.executeCommand(
            cmd,
            ...(cmd.startsWith("workbench") ? ["dropkick.strictKickass"] : []),
          ),
      })),
    ];
    const picked = await vscode.window.showQuickPick(choices, {
      title: result.ok
        ? "Strict Dropkick assembly passed · compare binaries with KickAssembler"
        : "Resolve strict assembly errors first",
    });
    return picked?.open();
  });
  register("extractImport", async (editor, file, p) => {
    const doc = editor.document,
      version = doc.version,
      range = editor.selection;
    if (range.isEmpty || range.start.character || range.end.character)
      throw Error("Select full lines through the start of the next line");
    const name = await vscode.window.showInputBox({ title: "New sibling include file", value: "part.inc" });
    if (!name) return;
    if (!/^[a-z0-9_-]+\.(inc|asm)$/i.test(name)) throw Error("Use a simple .inc or .asm filename");
    const dest = vscode.Uri.file(path.join(path.dirname(file), name));
    const body = doc.getText(range),
      original = doc.getText(),
      line = '#import "' + name + '"' + (original.includes("\r\n") ? "\r\n" : "\n");
    const updated =
      original.slice(0, doc.offsetAt(range.start)) + line + original.slice(doc.offsetAt(range.end));
    const cfg = getDropkickConfig(doc.uri),
      root = getWorkspaceRoot(doc.uri),
      entry = p?.entryPath ?? file;
    const check = async () => {
      if (doc.version !== version || doc.isClosed) throw Error("Selection changed");
      const before = await host.assemble(entry, cfg, root);
      const after = await host.assemble(entry, cfg, root, undefined, false, {
        file,
        text: updated,
        extra: { file: dest.fsPath, text: body },
      });
      if (
        !before.ok ||
        !after.ok ||
        !after.loadedFiles.includes(normalizePosixPath(dest.fsPath)) ||
        JSON.stringify(binaries(before)) !== JSON.stringify(binaries(after))
      )
        throw Error("Cannot verify identical generated bytes");
    };
    await check();
    if (
      (await vscode.window.showInformationMessage(
        "Move " + body.length + " characters into " + name + "? All binary outputs match.",
        "Move",
      )) !== "Move"
    )
      return;
    await check();
    if (doc.version !== version) throw Error("Selection changed");
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(dest, { overwrite: false });
    edit.insert(dest, new vscode.Position(0, 0), body);
    edit.replace(doc.uri, range, line);
    if (!(await vscode.workspace.applyEdit(edit))) throw Error("Could not create " + name);
  });
}
