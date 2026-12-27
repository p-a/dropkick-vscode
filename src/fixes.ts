import { asRange, Changes } from "./rename";
import * as path from "node:path";
import * as vscode from "vscode";
import { DropkickSymbolRegistry } from "./languageFeatures";

export function registerCodeActions(
  context: vscode.ExtensionContext,
  selector: vscode.DocumentSelector,
  registry: DropkickSymbolRegistry,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.explainDiagnostic", (message: string) =>
      vscode.window.showInformationMessage(message),
    ),
  );
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      selector,
      {
        async provideCodeActions(doc, _range, context, token) {
          const diagnostics = context.diagnostics.filter((d) => d.source === "dropkick");
          if (!diagnostics.length) {
            const line = doc.lineAt(_range.start.line).text;
            if (
              !/^\s*(?:lda|ldy|ldx|sta|sty|stx)\s+\$[0-9a-f]{4}\s*(?:\/\/.*)?$/i.test(line) ||
              !/\$00[0-9a-f]{2}/i.test(line.split("//")[0])
            )
              return [];
            const program = registry.program(doc.uri.fsPath);
            const i = program?.snapshot?.emissions.filter(
              (e) => e.file === doc.uri.fsPath && e.line === _range.start.line,
            );
            if (i?.length !== 1 || i[0].mode !== "ZeroPage" || i[0].call) return [];
            const action = new vscode.CodeAction(
              "Use two digits for encoded zero page",
              vscode.CodeActionKind.QuickFix,
            );
            action.edit = new vscode.WorkspaceEdit();
            const col = line.indexOf("$") + 1;
            action.edit.delete(doc.uri, new vscode.Range(_range.start.line, col, _range.start.line, col + 2));
            return [action];
          }
          const paths = diagnostics.some((d) => /File not found|Could not read/.test(d.message))
            ? (await vscode.workspace.findFiles("**/*.{asm,lib,inc,s}", "**/node_modules/**", 500)).map((u) =>
                path.relative(path.dirname(doc.uri.fsPath), u.fsPath).replaceAll("\\", "/"),
              )
            : [];
          if (token.isCancellationRequested) return [];
          const result = await registry.query<Action[]>(doc, "codeAction", {
            context: {
              diagnostics: diagnostics.map(({ message, code, range: { start } }) => ({
                message,
                code,
                range: { start: { line: start.line, character: start.character } },
              })),
            },
            paths,
          });
          return result.map(({ title, edit, disabled }) => {
            const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
            if (edit) {
              const workspace = new vscode.WorkspaceEdit();
              Object.entries(edit.changes).forEach(([file, edits]) =>
                edits.forEach(({ range, newText }) =>
                  workspace.replace(vscode.Uri.file(file), asRange(range), newText),
                ),
              );
              action.edit = workspace;
            } else if (disabled) {
              action.command = { command: "dropkick.explainDiagnostic", title, arguments: [disabled.reason] };
            }
            return action;
          });
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
}

interface Action {
  title: string;
  edit?: Changes;
  disabled?: { reason: string };
}
