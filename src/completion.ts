import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DropkickSymbolRegistry, getSearchDirs } from "./languageFeatures";

export function registerCompletionItem(
  context: vscode.ExtensionContext, selector: vscode.DocumentSelector, registry: DropkickSymbolRegistry,
): void {
  context.subscriptions.push(vscode.languages.registerCompletionItemProvider(selector, {
    async provideCompletionItems(doc, pos, token) {
      const prefix = doc.lineAt(pos.line).text.slice(0, pos.character);
      const paths = await fileCandidates(doc, prefix);
      if (token.isCancellationRequested) return [];
      const items = await registry.query<Item[]>(doc, "completion", {
        position: { line: pos.line, character: pos.character }, paths,
      });
      return items.map(({ label, detail, kind }) => {
        const item = new vscode.CompletionItem(label, completionKind(kind));
        item.detail = detail;
        return item;
      });
    },
  }, ".", "#", "[", ",", '"', "/"));
}

interface Item { label: string; detail: string; kind: number }

async function fileCandidates(doc: vscode.TextDocument, prefix: string): Promise<string[]> {
  const match = /(?:#import(?:if\b[^"]*)?|\.import\s+\w+|Load(?:Sid|Binary|File|Picture)\s*\()\s*"([^"]*)$/.exec(prefix);
  if (!match) return [];
  const folder = match[1].slice(0, match[1].lastIndexOf("/") + 1);
  const lists = await Promise.all(getSearchDirs(doc.uri.fsPath, doc.uri).map(async (dir) => {
    const entries = await fs.readdir(path.resolve(dir, folder), { withFileTypes: true }).catch(() => []);
    return entries.map((entry) => entry.name + (entry.isDirectory() ? "/" : ""));
  }));
  return [...new Set(lists.flat())];
}

// VS Code and LSP have different numbering after the first group of kinds.
function completionKind(kind: number): vscode.CompletionItemKind {
  const k = vscode.CompletionItemKind;
  const kinds: Record<number, vscode.CompletionItemKind> = {
    2: k.Method, 3: k.Function, 5: k.Field, 6: k.Variable, 9: k.Module,
    10: k.Property, 12: k.Value, 14: k.Keyword, 17: k.File, 19: k.Folder,
    20: k.EnumMember, 21: k.Constant,
  };
  return kinds[kind] ?? k.Text;
}
