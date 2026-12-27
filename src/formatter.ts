import * as vscode from "vscode";
import { DropkickSymbolRegistry } from "./languageFeatures";
import { asRange } from "./rename";

export function registerFormatter(
  context: vscode.ExtensionContext,
  selector: vscode.DocumentSelector,
  registry: DropkickSymbolRegistry,
): void {
  if (!vscode.languages.registerDocumentFormattingEditProvider) return;
  async function format(doc: vscode.TextDocument, options: vscode.FormattingOptions, range?: vscode.Range) {
    const cfg = vscode.workspace.getConfiguration("dropkick.format", doc.uri);
    if (!cfg.get("enabled", false)) return [];
    const style = cfg.get<string>("style", "custom");
    const presets: Record<string, object> = {
      compact: { opcodeColumn: 4, operandColumn: 8, commentColumn: 28, opcodeCase: "lower" },
      classic: {
        opcodeColumn: 8,
        operandColumn: 16,
        commentColumn: 40,
        opcodeCase: "upper",
        hexCase: "upper",
      },
    };
    const version = doc.version;
    const edits = await registry.query<{ range: vscode.Range; newText: string }[]>(
      doc,
      range ? "rangeFormatting" : "formatting",
      {
        options: {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces,
          ...Object.fromEntries(
            [
              "opcodeCase",
              "hexCase",
              "opcodeColumn",
              "operandColumn",
              "commentColumn",
              "directiveSpace",
              "braces",
            ].map((key) => [key, cfg.get(key)]),
          ),
          ...presets[style],
        },
        range: range && {
          start: { line: range.start.line },
          end: {
            line: range.end.line - Number(!range.isEmpty && range.end.character === 0),
          },
        },
      },
    );
    return version === doc.version
      ? edits.map((e) => vscode.TextEdit.replace(asRange(e.range), e.newText))
      : [];
  }
  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider(selector, {
      provideDocumentFormattingEdits: (doc, opts) => format(doc, opts),
    }),
    vscode.languages.registerDocumentRangeFormattingEditProvider(selector, {
      provideDocumentRangeFormattingEdits: (doc, range, opts) => format(doc, opts, range),
    }),
  );
}
