import * as vscode from "vscode";
import { DropkickSymbolRegistry } from "./languageFeatures";

export function registerInlayHints(
  context: vscode.ExtensionContext, selector: vscode.DocumentSelector, registry: DropkickSymbolRegistry,
): void {
  context.subscriptions.push(vscode.languages.registerInlayHintsProvider(selector, {
    onDidChangeInlayHints: registry.onListing,
    provideInlayHints(doc, range) {
      const cfg = vscode.workspace.getConfiguration("dropkick.inlayHints", doc.uri);
      const addresses = cfg.get("addresses", false);
      const bytes = cfg.get("machineCode", false);
      const cycles = cfg.get("cycles", false);
      if (!addresses && !bytes && !cycles) return [];
      return registry.instructions(doc).flatMap((row) => {
        if (row.line < range.start.line || row.line > range.end.line || row.line >= doc.lineCount) return [];
        const text = [addresses && row.address, bytes && row.bytes, cycles && row.cycles && row.cycles + "c"]
          .filter(Boolean).join("  ");
        if (!text) return [];
        const pos = new vscode.Position(row.line, doc.lineAt(row.line).text.length);
        const hint = new vscode.InlayHint(pos, text + (row.count > 1 ? "  ×" + row.count : ""));
        hint.paddingLeft = true;
        hint.tooltip = "First emitted instruction on this line. Cycle ranges include conditional and page-crossing costs.";
        return [hint];
      });
    },
  }));
}
