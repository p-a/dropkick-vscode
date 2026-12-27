import * as vscode from "vscode";

export function listen(webview: vscode.Webview, handler: (message: any) => Promise<unknown>) {
  return webview.onDidReceiveMessage((message) => {
    void handler(message).catch((error) =>
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)),
    );
  });
}
