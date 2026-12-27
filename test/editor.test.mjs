import {fakeCli} from "./support/project.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { activate, fake } from "../dist/test-lib/host.mjs";
import { createProject, extensionContext, waitFor } from "./support/project.mjs";

const NO_CHECKS = { "diagnostics.enabled": false };
const LIVE = { "diagnostics.debounceMs": 0 };

/** Open a file of the project in the active editor. */
function show(project, name, text) {
  fake.state.activeDocument = fake.openDocument(project.file(name), text);
  return fake.state.activeDocument;
}

/** The position in the middle of `word`, on a 1-based line */
function at(document, line, word) {
  const start = document.lineAt(line - 1).text.indexOf(word);
  assert.ok(start >= 0, `"${word}" is on line ${line}`);
  return new fake.Position(line - 1, start + Math.floor(word.length / 2));
}

/** Where "Go to Definition" leads, as `file:line` */
async function definition(document, line, word) {
  const location = await fake.state.providers.definition.provideDefinition(
    document,
    at(document, line, word),
  );
  return location && `${path.basename(location.uri.fsPath)}:${location.range.start.line + 1}`;
}

async function hover(document, line, word) {
  const result = await fake.state.providers.hover.provideHover(document, at(document, line, word));
  return result && [result.contents].flat().map(({ value }) => value).join("\n");
}

const messagesOf = (project, name) =>
  (fake.state.diagnostics.get(project.file(name)) ?? []).map(({ message }) => message);
const untilMessage = (project, name, pattern) =>
  waitFor(`${pattern} in ${name}`, () =>
    messagesOf(project, name).some((message) => pattern.test(message)),
  );
const untilClean = (project, name) =>
  waitFor(`no problems in ${name}`, () => messagesOf(project, name).length === 0);

// ---- Navigation

test("definitions are found in expressions, for relative labels and by scope", async (t) => {
  const source = [
    "* = $1000", // 1
    "table: .byte 1,2", // 2
    "first: {", // 3
    "loop: jmp loop", // 4
    "}", // 5
    "second: {", // 6
    "loop: jmp loop", // 7
    "}", // 8
    "{", // 9
    "local: jmp local", // 10
    "}", // 11
    "{", // 12
    "local: jmp local", // 13
    "}", // 14
    "  lda table+1", // 15
    "  lda table-1,x", // 16
    "!:", // 17
    "  .for (var i = 0; i < 2; i++) {", // 18
    "!:  bne !-", // 19
    "  }", // 20
    "  {", // 21
    "!:", // 22
    "  }", // 23
    "  bne !-", // 24
    "  jmp first.loop", // 25
    "  {", // 26
    "  jmp !next+", // 27
    "  }", // 28
    "!next:", // 29
    "  .if (!flag) { nop }", // 30
    ".const flag = false", // 31
    ".pseudopc $2000 {", // 32
    "moved: nop", // 33
    "}", // 34
    "  jmp moved", // 35
    "single: nop", // 36
    "{", // 37
    "inBlock: jmp inBlock", // 38
    "}", // 39
    "counted: .for (var i = 0; i < 2; i++) {", // 40
    "inLoop: jmp inLoop", // 41
    "}", // 42
    "{", // 43
    "inLoop: jmp inLoop", // 44
    "inBlock: jmp inBlock", // 45
    "}", // 46
    ".label fixed = $3000", // 47
    "{", // 48
    "inBlock: jmp inBlock", // 49
    "}", // 50
  ].join("\n");
  const project = createProject(t, { "main.asm": source }, NO_CHECKS);
  activate(extensionContext());
  const main = show(project, "main.asm", source);
  const expected = [
    [15, "table", 2],
    [16, "table", 2],
    [4, "jmp loop", 4],
    [7, "jmp loop", 7],
    [10, "jmp local", 10],
    [13, "jmp local", 13],
    [19, "!-", 19],
    [24, "!-", 19], // the loop is not a scope of its own for these, but the block on line 21 is
    [25, "first.loop", 4],
    [27, "!next+", 29],
    [30, "flag", 31],
    [35, "moved", 33],
    [38, "jmp inBlock", 38],
    [41, "jmp inLoop", 41],
    [44, "jmp inLoop", 44],
    [45, "jmp inBlock", 45],
    [49, "jmp inBlock", 49],
  ];
  for (const [line, word, target] of expected) {
    assert.equal(await definition(main, line, word), `main.asm:${target}`, `${word} on ${line}`);
  }
});

test("names are looked up in the imports before other open files", async (t) => {
  const source = '#import "lib.asm"\n  jsr init\n  jsr twice\n';
  const project = createProject(
    t,
    { "main.asm": source, "lib.asm": "init: rts\n" },
    NO_CHECKS,
  );
  activate(extensionContext());
  // Another program with the same name, opened first
  fake.openDocument(project.file("other.asm"), "init: rts\na: {\ntwice: rts\n}\nb: {\ntwice: rts\n}\n");
  const main = show(project, "main.asm", source);
  assert.equal(await definition(main, 2, "init"), "lib.asm:1");
  assert.equal(await definition(main, 3, "twice"), undefined, "there is more than one");
});

test("a hover only shows an address that belongs to the symbol", async (t) => {
  const source = [
    "* = $1000",
    "loop: nop",
    "{",
    "loop: jmp loop",
    "}",
    "sub: {",
    "inner: rts",
    "}",
    "",
  ].join("\n");
  const project = createProject(t, { "main.asm": source, "other.asm": "loop: rts\n" }, LIVE);
  activate(extensionContext());
  const main = show(project, "main.asm", source);
  fake.state.listeners.open(main);
  let shown = "";
  await waitFor("the address", () => {
    void hover(main, 2, "loop").then((text) => (shown = text));
    return shown.includes("$1000");
  });
  assert.match(await hover(main, 7, "inner"), /\$1004/);
  assert.doesNotMatch(await hover(main, 4, "loop:"), /\$1000/, "not the outer one");
  const other = fake.openDocument(project.file("other.asm"), "loop: rts\n");
  assert.doesNotMatch(await hover(other, 1, "loop"), /\$1000/, "not the one of main.asm");
});

// ---- Problems

test("every open program keeps its own problems", async (t) => {
  const project = createProject(
    t,
    { "a.asm": "  lda missingA\n", "b.asm": "  nop\n", "c.asm": "  lda missingC\n" },
    LIVE,
  );
  activate(extensionContext());
  fake.editDocument(project.file("a.asm"), "  lda missingA\n");
  await untilMessage(project, "a.asm", /missingA/);
  fake.editDocument(project.file("b.asm"), "  nop\n");
  fake.editDocument(project.file("c.asm"), "  lda missingC\n");
  await untilMessage(project, "c.asm", /missingC/);
  assert.equal(messagesOf(project, "a.asm").length, 1);

  fake.closeDocument(project.file("a.asm"));
  assert.deepEqual(messagesOf(project, "a.asm"), []);
  assert.equal(messagesOf(project, "c.asm").length, 1);
});

test("an edit of an included file updates the problems of an open program", async (t) => {
  const main = '#import "part.asm"\n  lda #SPEED\n';
  const project = createProject(t, { "main.asm": main, "part.asm": ".const SPEED = 1\n" }, LIVE);
  activate(extensionContext());
  fake.editDocument(project.file("part.asm"), ".const SPED = 1\n");
  fake.editDocument(project.file("main.asm"), main);
  await untilMessage(project, "main.asm", /SPEED/);
  fake.editDocument(project.file("part.asm"), ".const SPEED = 1\n");
  await untilClean(project, "main.asm");
  fake.editDocument(project.file("part.asm"), ".const SPED = 1\n");
  await untilMessage(project, "main.asm", /SPEED/);
});

test("the problems of a build stay until the source changes", async (t) => {
  const source = "  nop\n";
  const project = createProject(t, { "main.asm": source }, LIVE);
  fakeCli(project, {}, "Error ("+project.file("main.asm")+":1:3): Only the CLI knows", 1);
  activate(extensionContext());
  const document = show(project, "main.asm", source);
  await fake.state.commands["dropkick.build"](document.uri);
  assert.deepEqual(messagesOf(project, "main.asm"), ["Only the CLI knows"]);

  // Saving a file is a change without content. It also starts a live check.
  fake.state.listeners.change({ document, contentChanges: [] });
  fake.state.listeners.save(document);
  await sleep(300);
  assert.deepEqual(messagesOf(project, "main.asm"), ["Only the CLI knows"]);

  fake.editDocument(project.file("main.asm"), "  rts\n");
  assert.deepEqual(messagesOf(project, "main.asm"), []);
});

test("a live check does not block the extension", async (t) => {
  const slow = "* = $1000\n.var x = 0\n.for (var i = 0; i < 9000; i++) {\n.for (var j = 0; j < 900; j++) { .eval x = j }\n}\n";
  const project = createProject(t, { "main.asm": slow }, LIVE);
  activate(extensionContext());
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  t.after(() => clearInterval(timer));
  fake.editDocument(project.file("main.asm"), slow);
  await sleep(400);
  assert.ok(longest < 200, `blocked for ${longest} ms`);

  // An edit stops the check of the old text. Otherwise these would keep every thread busy.
  for (let i = 0; i < 5; i += 1) {
    fake.editDocument(project.file("main.asm"), `${slow}// ${i}\n`);
    await sleep(60);
  }
  const start = performance.now();
  fake.editDocument(project.file("main.asm"), "  lda nothing\n");
  await untilMessage(project, "main.asm", /nothing/);
  assert.ok(performance.now() - start < 2000);
});

test("a missing import is reported where it is imported", async (t) => {
  const project = createProject(
    t,
    { "main.asm": '  nop\n#import "sub/part.asm"\n', "sub/part.asm": '\n  #import "nope.asm"\n' },
    LIVE,
  );
  activate(extensionContext());
  fake.editDocument(project.file("main.asm"), '  nop\n#import "sub/part.asm"\n');
  await untilMessage(project, "sub/part.asm", /File not found/);
  const [{ range }] = fake.state.diagnostics.get(project.file("sub/part.asm"));
  assert.equal(range.start.line, 1);
  assert.ok(range.start.character > 0);
  assert.equal(fake.state.diagnostics.has(project.file("sub/nope.asm")), false);
});

test("an included file is checked with a program in a different folder", async (t) => {
  const part = "  lda #SPEED\n";
  const project = createProject(
    t,
    {
      "game/main.asm": '.const SPEED = 2\n#import "../shared/part.asm"\n',
      "shared/part.asm": part,
      "shared/alone.asm": part,
    },
    LIVE,
  );
  activate(extensionContext());
  fake.editDocument(project.file("shared/alone.asm"), part);
  await untilMessage(project, "shared/alone.asm", /SPEED/);
  fake.editDocument(project.file("shared/part.asm"), "  lda #SPED\n");
  await untilMessage(project, "shared/part.asm", /SPED/);
  fake.editDocument(project.file("shared/part.asm"), part);
  await untilClean(project, "shared/part.asm");
});

test("a plugin that runs a program is no error in a live check", async (t) => {
  const uses = (name) => `* = $1000\n.modify ${name}() { nop }\n`;
  const project = createProject(t, {}, { ...LIVE, plugins: ["Exo=cat"] });
  activate(extensionContext());
  const severityOf = async (text, pattern) => {
    fake.editDocument(project.file("main.asm"), text);
    await untilMessage(project, "main.asm", pattern);
    return fake.state.diagnostics.get(project.file("main.asm")).map(({ severity }) => severity);
  };
  const { Error, Information } = fake.DiagnosticSeverity;
  assert.deepEqual(await severityOf(uses("Exo"), /'Exo'/), [Information]);
  assert.deepEqual(await severityOf(uses("Typo"), /'Typo'/), [Error]);
  const declared = await severityOf(`.plugin exec Other "cat"\n${uses("Other")}`, /'Other'/);
  assert.ok(declared.every((severity) => severity === Information));
});

test("references follow imported macros and unsaved edits without counting strings", async (t) => {
  const source = '#import "lib.asm"\nPaint(1)\n.text "Paint"\n// Paint(3)';
  const lib = ".macro Paint(color) {\n  lda #color\n}";
  const project = createProject(t, { "main.asm": source, "lib.asm": lib }, NO_CHECKS);
  activate(extensionContext());
  const main = show(project, "main.asm", source);
  const library = fake.openDocument(project.file("lib.asm"), lib);
  const refs = (doc, line, word, includeDeclaration) =>
    fake.state.providers.references.provideReferences(doc, at(doc, line, word), { includeDeclaration });
  assert.equal(await definition(main, 2, "Paint"), "lib.asm:1");
  assert.equal(await definition(library, 2, "color"), "lib.asm:1");
  const uses = await refs(library, 1, "Paint", false);
  assert.deepEqual(uses.map((r) => [path.basename(r.uri.fsPath), r.range.start.line]), [["main.asm", 1]]);
  assert.equal((await refs(main, 2, "Paint", true)).length, 2);
  fake.editDocument(project.file("lib.asm"), ".macro Draw(color) {\n  lda #");
  assert.equal(await definition(main, 2, "Paint"), undefined);
});

test("incomplete expressions retain navigation and scopes after edits", async (t) => {
  const text = ".namespace Game {\n.const unfinished = (\ntarget: nop\njsr target";
  const project = createProject(t, { "main.asm": text }, NO_CHECKS);
  activate(extensionContext());
  const main = show(project, "main.asm", text);
  assert.equal(await definition(main, 4, "target"), "main.asm:3");
  assert.match(await hover(main, 4, "target"), /Game\.target/);
});

test("editor providers share unsaved imports, live bytes and diagnostics", async (t) => {
  const main = '#import "lib.asm"\n*=$1000\njsr init\nlda screen,x\nDraw(1,2)\nrts';
  const lib = "/// Screen memory\n.const screen=$0400\ninit: rts\n.macro Draw(x,y) {\n lda #x\n ldx #y\n}";
  const project = createProject(t, { "main.asm": main, "lib.asm": "" }, { ...LIVE, machineCode: true });
  fake.openDocument(project.file("lib.asm"), lib, true);
  const doc = show(project, "main.asm", main);
  activate(extensionContext());
  const providers = fake.state.providers;
  const token = { isCancellationRequested: false };
  const range = new fake.Range(0, 0, 5, 3);
  const hints = () => providers.inlays.provideInlayHints(doc, range);
  await waitFor("live listing", () => hints().some((hint) => hint.label === "BD 00 04"));
  assert.match(await hover(doc, 4, "lda"), /BD 00 04/);
  assert.match(await hover(doc, 4, "screen"), /Screen memory/);
  const items = await providers.completion.provideCompletionItems(doc, new fake.Position(2, 4), token);
  assert.ok(items.some((item) => item.label === "init"));
  const help = await providers.signature.provideSignatureHelp(doc, new fake.Position(4, 7));
  assert.equal(help.activeParameter, 1);
  const tokens = await providers.semantic.provideDocumentSemanticTokens(doc, token);
  assert.ok(tokens.data.length);
  const edits = await providers.rename.provideRenameEdits(doc, at(doc, 3, "init"), "setup", token);
  assert.equal(new Set(edits.changes.map((edit) => edit.uri.fsPath)).size, 2);
  const changed = fake.editDocument(project.file("main.asm"), main.replace("screen", "screeen"));
  assert.deepEqual(hints(), []);
  await untilMessage(project, "main.asm", /screeen/);
  const diagnostics = fake.state.diagnostics.get(project.file("main.asm"));
  const fixes = await providers.fixes.provideCodeActions(changed, range, { diagnostics }, token);
  assert.ok(fixes.some((fix) => fix.edit?.changes[0].text === "screen"));
});

test("dependency replacement drops stale edges and keeps shared importers", async () => {
  const { Dependencies } = await import("../dist/test-lib/host.mjs");
  const graph = new Dependencies();
  graph.replace("a", ["shared", "old", "old"]);
  graph.replace("b", ["shared"]);
  assert.deepEqual(graph.affected("shared"), ["a", "b"]);
  graph.replace("a", ["new"]);
  assert.deepEqual(graph.affected("shared"), ["b"]);
  assert.deepEqual(graph.affected("old"), []);
  graph.remove("b");
  assert.deepEqual(graph.affected("shared"), []);
  assert.deepEqual(graph.affected("new"), ["a"]);
});

test("memory map counts overlapping and virtual ranges once and keeps gaps", async () => {
  const { layout } = await import("../dist/test-lib/host.mjs");
  const map = layout([{ start: 20, size: 12, virtual: true }, { start: 10, size: 15 }, { start: 65535, size: 1 }]);
  assert.equal(map.used, 23);
  assert.equal(map.free, 65513);
  assert.match(map.regions.map(r => r.text).join(" "), /OVERLAP .0014–.0018/);
});

test("timing follows forward branches and flags backward loops", async () => {
  const { estimate } = await import("../dist/test-lib/host.mjs");
  const branch = { mnemonic:"bne", address:"$1000", bytes:"D0 02", cycles:"2–3", mode:"Relative" };
  const code = [branch, { address:"$1002", bytes:"A9 00", cycles:"2" }, { address:"$1004", bytes:"60", mnemonic:"rts", cycles:"6" }];
  assert.deepEqual(estimate(code), { min:9, max:10 });
  branch.bytes="D0 FE";
  assert.deepEqual(estimate(code), { min:10, max:Infinity });
});

test("memory image preserves overlaps, boundaries and VIC banking", async ()=>{
 const {hardware:h}=await import("../dist/test-lib/host.mjs");
 const {owner,data}=h.image([{start:65534,size:2,bytes:"0123"},{start:65535,size:1,bytes:"FF"}]);
 assert.equal(owner[65533],-1);assert.equal(owner[65535],-2);assert.equal(data[65534],1);
 assert.equal(h.mapping(0x9000).vic,"Character ROM");
 assert.equal(h.mapping(0xd000).cpu,"I/O");
 assert.equal(h.vicLayout(3,0x14).screen,1024);
});
