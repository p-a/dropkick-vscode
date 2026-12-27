const vscode = require("vscode");
const assert = require("node:assert/strict");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
exports.run = async () => {
  const folder = vscode.workspace.workspaceFolders[0].uri;
  const uri = vscode.Uri.joinPath(folder, "main.asm");
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  const api = await vscode.extensions.getExtension("p-a.dropkick-vscode").activate();
  await api.tests.resolveHandler();
  const suite=api.tests.items.get(uri.fsPath);
  assert.ok(suite);
  await api.tests.resolveHandler(suite);
  assert.equal(suite.error,undefined);
  assert.ok(suite.children.size);
  await vscode.commands.executeCommand("dropkick.studio.focus");
 await vscode.commands.executeCommand("dropkick.dashboard");
 await sleep(250);
 assert.ok(vscode.window.tabGroups.all.some(g=>g.tabs.some(t=>t.label==="Dropkick Studio")),"dashboard");
 await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  await vscode.window.showTextDocument(doc);
  const expected = vscode.workspace.getConfiguration("dropkick").get("languageServer.path")
    ? "native"
    : "wasm";
  const at = (l, c) => new vscode.Position(l, c);
  const exec = (cmd, ...args) => vscode.commands.executeCommand("vscode." + cmd, uri, ...args);
  const hover = async (l, c) =>
    (await exec("executeHoverProvider", at(l, c)))
      .map((h) => h.contents[0].value.replaceAll("&nbsp;", " "))
      .join(" ");
  await sleep(1200);
  const def = await exec("executeDefinitionProvider", at(2, 5));
  assert.ok(
    def.some((d) => d.uri.fsPath.endsWith("/lib.asm")),
    "definition",
  );
  const refs = await exec("executeReferenceProvider", at(2, 5));
  assert.ok(
    refs.some((r) => r.uri.fsPath.endsWith("/main.asm")),
    "reference",
  );
  let h;
  for (let n = 0; n < 40; n++) {
    h = await hover(3, 1);
    if (h.includes("BD 00 04")) break;
    await sleep(250);
  }
  console.log("HOVER", h);
  assert.ok(h.includes("BD 00 04"), "bytes");
  assert.ok((await hover(3, 6)).includes("Screen memory"), "doc comment");
  const completions = await exec("executeCompletionItemProvider", at(2, 4));
  assert.ok(
    completions.items.some((i) => i.label === "init"),
    "completion",
  );
  const signature = await exec("executeSignatureHelpProvider", at(4, 7));
  assert.equal(signature.activeParameter, 1);
  const tokens = await exec("provideDocumentSemanticTokens");
  assert.ok(tokens.data.length, "semantic");
  const rename = await exec("executeDocumentRenameProvider", at(2, 5), "setup");
  assert.equal(rename.size, 2);
  const hints = await exec("executeInlayHintProvider", new vscode.Range(0, 0, 5, 3));
  console.log(
    "HINTS",
    hints.map((h) => h.label),
  );
  assert.ok(
    hints.some((h) => h.label.includes("BD 00 04")),
    "inlay",
  );
  const format = await exec("executeFormatDocumentProvider", { tabSize: 2, insertSpaces: true });
  assert.ok(format.some((e) => e.range.start.line === 3));
  const rangeFormat = await exec("executeFormatRangeProvider", new vscode.Range(3, 0, 4, 0), {
    tabSize: 2,
    insertSpaces: true,
  });
  assert.ok(rangeFormat.length && rangeFormat.every((e) => e.range.start.line === 3));
  assert.ok(completions.items.some((i) => i.label === "activeProfile"));
  assert.ok(!completions.items.some((i) => i.label === "inactiveProfile"));

  for (const [command, pattern] of Object.entries({
    memoryMap: /allocated/,
    generatedAssembly: /BD 00 04/,
    macroExpansion: /A9 01/,
    addressing: /Immediate/,
    assembledBytes: /BD 00 04/,
    preprocessedSource: /\.macro Draw/,
    timing: /Cycles 4–4/,
  })) {
    console.log("REPORT", command);
    const source = await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: false,
    });
    for (let n = 0; n < 40 && vscode.window.activeTextEditor?.document !== doc; n++) await sleep(50);
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), uri.toString());
    source.selection = new vscode.Selection(4, 0, 4, 9);
    await vscode.commands.executeCommand("dropkick." + command);
    for (let n = 0; n < 40 && vscode.window.activeTextEditor?.document.uri.scheme !== "dropkick-report"; n++)
      await sleep(50);
    const report = vscode.window.activeTextEditor.document;
    assert.match(report.getText(), pattern, command);
    const links = await vscode.commands.executeCommand("vscode.executeLinkProvider", report.uri);
    assert.ok(links.length, command + " source links");
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
  }
  const change = new vscode.WorkspaceEdit();
  change.replace(uri, new vscode.Range(3, 4, 3, 10), "screeen");
  await vscode.workspace.applyEdit(change);
  try {
    for (let i = 0; i < 30; i++) {
      if (vscode.languages.getDiagnostics(uri).length) break;
      await sleep(100);
    }
    const fixes = await exec("executeCodeActionProvider", new vscode.Range(3, 0, 3, 12), "quickfix");
    console.log(
      "FIXES",
      fixes.map((f) => f.title),
    );
    assert.ok(
      fixes.some((f) => f.title.includes("screen")),
      "fixes",
    );
  } finally {
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
  const edit = new vscode.WorkspaceEdit();
  edit.insert(uri, doc.positionAt(doc.getText().length), '\n.assert "save-triggered",1,1\n');
  assert.ok(await vscode.workspace.applyEdit(edit));
  assert.ok(await doc.save());
  const refreshed = () => api.tests.items.get(uri.fsPath)?.children.size === 2;
  for(let n=0;n<100&&!refreshed();n++)await sleep(100);
  assert.ok(refreshed(),"save discovers the added test");
  assert.equal(api.backend(), expected);
  console.log("DROPTEST passed", expected);
};
