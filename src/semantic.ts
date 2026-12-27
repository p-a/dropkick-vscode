import * as vscode from "vscode";
import { DropkickSymbolRegistry } from "./languageFeatures";

export function registerDocumentSemanticTokens(
  context: vscode.ExtensionContext, selector: vscode.DocumentSelector, registry: DropkickSymbolRegistry,
): void {
  context.subscriptions.push(vscode.languages.registerDocumentSemanticTokensProvider(selector, {
    async provideDocumentSemanticTokens(doc, token) {
      const result = await registry.query<{ data: number[] }>(doc, "semanticTokens/full", {});
      return token.isCancellationRequested ? undefined : new vscode.SemanticTokens(Uint32Array.from(result.data));
    },
  }, new vscode.SemanticTokensLegend(
    ["variable", "parameter", "function", "macro", "namespace", "struct", "enumMember", "keyword", "comment", "label"],
    ["declaration", "readonly", "defaultLibrary"],
  )));
}
