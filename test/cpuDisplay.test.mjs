import test from "node:test";
import assert from "node:assert/strict";
import { cpuChanges, cpuText, registerCpuDisplay, fake } from "../dist/test-lib/host.mjs";
import { createProject, extensionContext } from "./support/project.mjs";
import { startSession, fakeVice } from "./support/dap.mjs";

test("CPU display formats flags, zeroes, missing registers and raster position", () => {
  const values = { A: 0x80, X: 0, Y: 3, SP: 0xfd, FL: 0xa4, LIN: 42, CYC: 17 };
  assert.deepEqual(cpuText(0x810, name => values[name]), {
    full: "PC $0810  SP $fd  P $a4 N.-..I..  A $80  X $00  Y $03  Raster 42:17",
    compact: "PC $0810  P $a4 N.-..I..",
  });
  assert.equal(cpuText(0, name => ({ P: 0xff })[name]).full, "PC $0000  P $ff NV-BDIZC");
  assert.equal(cpuText(1, name => ({ FL: 0, P: 255 })[name]).compact, "PC $0001  P $00 ..-.....");
  assert.deepEqual(cpuText(2, () => undefined), { full: "PC $0002", compact: "PC $0002" });
});

function editorFor(t, file, source) {
  const editor = {
    document: fake.openDocument(file, source),
    setDecorations(_, values) { this.values = values; },
  };
  const old = fake.window.createStatusBarItem;
  const bar = { show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
  fake.window.createStatusBarItem = (id, ...args) =>
    id === "dropkick.cpu" ? bar : old(id, ...args);
  fake.debug.activeDebugSession = { id: "test-vice" };
  fake.window.visibleTextEditors = [editor];
  t.after(() => {
    fake.window.createStatusBarItem = old;
    fake.window.visibleTextEditors = [];
    fake.debug.activeDebugSession = undefined;
  });
  return { editor, bar };
}

test("display follows active session, visible source and user setting", t => {
  const p = createProject(t, {});
  const file = p.file("part.inc");
  const { editor, bar } = editorFor(t, file, "nop");
  const context = extensionContext();
  const update = registerCpuDisplay(context);
  assert.equal(bar.command, "dropkick.goToPc");
  const stop = { location: { file, line: 1 }, text: cpuText(0x1000, () => undefined) };
  update("test-vice", stop);
  assert.equal(editor.values[0].range.start.line, 0);
  assert.equal(editor.values[0].range.end.character, 3);
  assert.equal(editor.values[0].renderOptions.after.contentText, stop.text.full);
  assert.equal(bar.visible, false);
  update("other", { text: cpuText(0x2000, () => undefined) });
  fake.debug.activeDebugSession = { id: "other" };
  fake.state.listeners.activeSession();
  assert.deepEqual(editor.values, []);
  assert.equal(bar.text, "PC $2000");
  assert.equal(bar.visible, true);
  fake.debug.activeDebugSession = { id: "test-vice" };
  fake.window.visibleTextEditors = [];
  fake.state.listeners.visibleEditors();
  assert.equal(bar.text, stop.text.full);
  fake.window.visibleTextEditors = [editor];
  fake.state.listeners.visibleEditors();
  assert.equal(editor.values.length, 1);
  fake.state.settings["vice.registerDisplay"] = "statusBar";
  fake.state.listeners.configuration({ affectsConfiguration: () => true });
  assert.equal(bar.visible, true);
  assert.deepEqual(editor.values, []);
  fake.state.settings["vice.registerDisplay"] = "off";
  update("test-vice",stop);
  assert.equal(bar.visible, false);
  assert.deepEqual(editor.values, []);
  context.subscriptions.forEach(s => s.dispose());
});

test("both mode keeps PC and flags inline and the full snapshot in the status bar", t => {
  const p = createProject(t, {}, { "vice.registerDisplay": "both" });
  const file = p.file("part.inc");
  const { editor, bar } = editorFor(t, file, "pha\nsec");
  const context = extensionContext();
  const update = registerCpuDisplay(context);
  const show = (line, regs) => update("test-vice", {
    location: { file, line }, text: cpuText(0x1000 + line - 1, name => regs[name]),
  });
  const inline = () => editor.values[0].renderOptions.after.contentText;
  show(1, { SP: 0xfd, FL: 0x24, A: 0 });
  assert.equal(inline(), "PC $1000  P $24 ..-..I..");
  assert.equal(bar.visible, true);
  assert.equal(bar.text, "PC $1000  SP $fd  P $24 ..-..I..  A $00");
  show(2, { SP: 0xfc, FL: 0xa5, A: 0x80, X: 0, Y: 3, LIN: 10, CYC: 19 });
  assert.equal(editor.values[0].range.start.line, 1);
  assert.equal(inline(), "PC $1001  P $a5 N.-..I.C");
  assert.equal(bar.text, "PC $1001  SP $fc  P $a5 N.-..I.C  A $80  X $00  Y $03  Raster 10:19");
  fake.state.settings["vice.registerDisplay"] = "inline";
  fake.state.listeners.configuration({ affectsConfiguration: () => true });
  assert.equal(inline(), bar.text);
  assert.equal(bar.visible, false);
  fake.state.settings["vice.registerDisplay"] = "both";
  fake.state.listeners.configuration({ affectsConfiguration: () => true });
  assert.equal(bar.visible, true);
  assert.equal(inline(), "PC $1001  P $a5 N.-..I.C");
  update("test-vice");
  assert.deepEqual(editor.values, []);
  assert.equal(bar.visible, false);
  context.subscriptions.forEach(s => s.dispose());
});

test("stepping moves the inline registers and continue clears them", async t => {
  const source = "BasicUpstart2(start)\n*=$1000\nstart: sei\nlda #1\nloop: jmp loop";
  const p = createProject(t, { "main.asm": source });
  const main = p.file("main.asm");
  Object.assign(fake.state.settings, fakeVice(p, "fd70,1000,1001,1003").settings);
  const { editor } = editorFor(t, main, source);
  fake.state.activeDocument = editor.document;
  const session = startSession(t);
  assert.equal((await session.start("launch", {program: main})).success, true);
  await session.event("stopped");
  assert.equal(editor.values[0].range.start.line, 2);
  assert.equal(editor.values[0].renderOptions.after.contentText, "PC $1000");
  await session.request("next");
  await session.event("stopped");
  assert.equal(editor.values[0].range.start.line, 3);
  assert.equal(editor.values[0].renderOptions.after.contentText, "PC $1001");
  await session.request("continue");
  assert.deepEqual(editor.values, []);
});

test("register and flag changes include zeroes and ignore missing inputs and unused flags", () => {
  const change = cpuChanges({ A: 128, P: 0xa5 }, { A: 0, X: 2, P: 6 });
  assert.deepEqual(change.changed, ["A", "P"]);
  assert.deepEqual(change.flags, ["N−", "Z+", "C−"]);
  assert.ok(change.changes.includes("A   $80 → $00"));
});

test("cycle counter tracks beam rollovers, stalls and execution gaps", async () => {
  const { StepClock } = await import("../dist/test-lib/host.mjs");
  const clock = new StepClock();
  for (const [video,lines,width] of [[false,312,63],[true,263,65],["ntscold",262,64],["paln",312,65]]) {
    clock.begin(lines-1,width-2,video);
    clock.finish(2,2,video);
    assert.equal(clock.display(2,video), "  +" + (2*width+4) + " cyc  +3 lines  " + (width-2) + " left  Σ " + (2*width+4));
    clock.finish(12,5,video);
    assert.match(clock.display(5,video), /Σ 0$/);
  }
});
