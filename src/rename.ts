import * as vscode from "vscode";
import { DropkickSymbolRegistry } from "./languageFeatures";

export function registerRename(
  context: vscode.ExtensionContext, selector: vscode.DocumentSelector, registry: DropkickSymbolRegistry,
): void {
  context.subscriptions.push(vscode.languages.registerRenameProvider(selector, {
    async prepareRename(doc, pos) {
      const match = await registry.query<{ range: vscode.Range; placeholder: string } | null>(
        doc, "prepareRename", { position: { line: pos.line, character: pos.character } },
      );
      if (!match) throw new Error("Select an unambiguous source declaration or reference.");
      return { range: asRange(match.range), placeholder: match.placeholder };
    },
    async provideRenameEdits(doc, pos, newName, token) {
      const version = doc.version;
      const result = await registry.query<Changes | null>(doc, "rename", {
        position: { line: pos.line, character: pos.character }, newName,
      });
      if (token.isCancellationRequested || version !== doc.version) return undefined;
      if (!result) throw new Error("Cannot safely rename this symbol. Check the name, scopes and references.");
      const edits = new vscode.WorkspaceEdit();
      Object.entries(result.changes).forEach(([file, changes]) =>
        changes.forEach(({ range, newText }) => edits.replace(vscode.Uri.file(file), asRange(range), newText)));
      return edits;
    },
  }));
}

export interface Changes {
  changes: Record<string, { range: vscode.Range; newText: string }[]>;
}

export function asRange({ start, end }: vscode.Range): vscode.Range {
  return new vscode.Range(start.line, start.character, end.line, end.character);
}
