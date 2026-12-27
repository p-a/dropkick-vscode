import { registerCpuNavigation } from "./cpuNavigation";
import * as vscode from "vscode";
import * as path from "node:path";
import { AssembledProgram, DropkickSymbolRegistry } from "./languageFeatures";
import { normalizePosixPath } from "./diagnosticsParser";
import type { Origin } from "../vendor/dropkick.mjs";
import { assembledBytes, generated } from "./expansion";
import {review,explain} from "./editing";
import { timing } from "./timing";
import { memoryMap } from "./memoryMap";

export interface Row {
  text: string;
  origin?: Origin;
}
export type Ready = AssembledProgram & { snapshot: NonNullable<AssembledProgram["snapshot"]> };
type Report = (program: Ready, editor: vscode.TextEditor) => Row[]|Promise<Row[]>;

// Read-only documents retain a consistent view of one build while the source changes.
export function registerInspection(context: vscode.ExtensionContext, registry: DropkickSymbolRegistry): void {
  if (!vscode.workspace.registerTextDocumentContentProvider) return;
  const scheme = "dropkick-report";
  const reports = new Map<string, Row[]>();
  let id = 0;
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent(uri) {
        return reports
          .get(uri.toString())
          ?.map((row) => row.text)
          .join("\n");
      },
    }),
    vscode.languages.registerDocumentLinkProvider(
      { scheme },
      {
        provideDocumentLinks(doc) {
          return reports.get(doc.uri.toString())?.flatMap(({ text, origin }, line) => {
            if (!origin || !text || !path.isAbsolute(origin.file)) return [];
            return [
              new vscode.DocumentLink(
                new vscode.Range(line, 0, line, text.length),
                vscode.Uri.file(origin.file).with({ fragment: "L" + (origin.line + 1) }),
              ),
            ];
          });
        },
      },
    ),
    vscode.workspace.onDidCloseTextDocument((doc) => reports.delete(doc.uri.toString())),
  );
  async function showReport(title: string, rows: Row[], viewColumn: vscode.ViewColumn) {
    const uri = vscode.Uri.from({ scheme, path: "/" + title, query: String(++id) });
    reports.set(uri.toString(), rows.length ? rows : [{ text: "No matching emissions in this selection." }]);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { viewColumn, preview: true });
  }
  registerCpuNavigation(context, (title, lines) =>
    showReport(title, lines.map(text => ({ text })), vscode.ViewColumn.Active));
  function register(command: string, title: string, render: Report) {
    context.subscriptions.push(
      vscode.commands.registerCommand("dropkick." + command, async () => {
        const editor = vscode.window.activeTextEditor;
        const program = editor && registry.program(normalizePosixPath(editor.document.uri.fsPath));
        if (!editor || !program?.snapshot) {
          void vscode.window.showInformationMessage(
            "Open assembly source with live diagnostics enabled and a successful assembly.",
          );
          return;
        }
        const rows = await render({ ...program, snapshot: program.snapshot }, editor);
        await showReport(title, rows, vscode.ViewColumn.Beside);
      }),
    );
  }
  register("macroExpansion", "Macro Expansion", generated);
  register("generatedAssembly", "Generated Assembly", (program) => generated(program));
  register("assembledBytes", "Assembled Bytes", assembledBytes);
  register("preprocessedSource", "Preprocessed Source", (p) =>
    p.snapshot.source.map((origin) => ({ origin, text: origin.text })),
  );
  register("review","Optimization Candidates",review);
  register("addressing","Addressing Modes",explain);
  register("timing", "Selection Timing", (p,e)=>timing(p,e,registry.request));
  register("memoryMap", "Memory Map", memoryMap);
}
