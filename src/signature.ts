import * as vscode from "vscode";
import { DropkickSymbolRegistry } from "./languageFeatures";

export function registerSignatureHelp(
  context: vscode.ExtensionContext, selector: vscode.DocumentSelector, registry: DropkickSymbolRegistry,
): void {
  context.subscriptions.push(vscode.languages.registerSignatureHelpProvider(selector, {
    async provideSignatureHelp(doc, pos) {
      const result = await registry.query<Signature | null>(doc, "signatureHelp", {
        position: { line: pos.line, character: pos.character },
      });
      if (!result) return undefined;
      const help = new vscode.SignatureHelp();
      help.activeParameter = result.activeParameter;
      help.activeSignature = 0;
      help.signatures = result.signatures.map((s) => {
        const info = new vscode.SignatureInformation(s.label, s.documentation);
        info.parameters = s.parameters.map((p) => new vscode.ParameterInformation(p.label));
        return info;
      });
      return help;
    },
  }, "(", ",", ":"));
}

interface Signature {
  activeParameter: number;
  signatures: { label: string; documentation: string; parameters: { label: string }[] }[];
}
