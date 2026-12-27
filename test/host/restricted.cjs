const vscode = require("vscode"),
  assert = require("node:assert/strict");
exports.run = async () => {
  const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, "main.asm");
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  const api = await vscode.extensions.getExtension("p-a.dropkick-vscode").activate();
  assert.equal(vscode.workspace.isTrusted, false);
  assert.equal(api, undefined);
  const symbols = await vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", uri);
  assert.ok(symbols.length);
  console.log("DROPTEST passed restricted");
};
