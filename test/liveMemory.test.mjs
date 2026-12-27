import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { LiveMemory, readBank } from "../dist/test-lib/host.mjs";
import { memoryPanel } from "./support/memoryPanel.mjs";
import { setImmediate as flush } from "node:timers/promises";

test("the full bank is read in four bounded requests without side effects", async () => {
  const reads = [];
  const bytes = await readBank({
    async getMemory(start, end, space, bank, effects) {
      reads.push([start, end, space, bank, effects]);
      return new Uint8Array(end - start + 1).fill(start >> 8);
    },
  }, 7);
  assert.deepEqual(reads, [0, 16384, 32768, 49152].map(n => [n, n + 16383, 0, 7, false]));
  assert.equal(bytes.length, 65536);
  assert.equal(bytes[65535], 192);
  await assert.rejects(readBank({ getMemory: async () => new Uint8Array(1) }, 0), /Short/);
});

test("only visible matching maps request bytes, sharing one read per bank and stop", async t => {
  const feed = new LiveMemory();
  const map = memoryPanel(t);
  const banks = [];
  const stop = { entry: "game.asm", pc: 1024, read: async bank => {
    banks.push(bank);
    return new Uint8Array(65536);
  }};
  feed.select("one", stop);
  feed.follow(map.panel, "game.asm");
  assert.deepEqual(banks, []);
  map.send("ready");
  await flush();
  assert.equal(map.messages.at(-1).bytes.byteLength, 65536);
  const another = memoryPanel(t);
  feed.follow(another.panel, "game.asm");
  another.send("ready");
  await flush();
  assert.deepEqual(banks, ["ram"]);
  another.close();
  map.send("cpu");
  await flush();
  assert.deepEqual(banks, ["ram", "cpu"]);
  map.visible(false);
  feed.select("one", { ...stop });
  map.visible(true);
  await flush();
  assert.deepEqual(banks, ["ram", "cpu", "cpu"]);
  feed.select("two", { ...stop, entry: "other.asm" });
  assert.equal(map.messages.at(-1).state, "inactive");
  map.send("assembly");
  feed.select("one", stop);
  map.close();
  feed.select("one", { ...stop });
  assert.equal(banks.length, 3);
});

test("late replies cannot replace a running or disconnected map, errors recover", async t => {
  const feed = new LiveMemory();
  const map = memoryPanel(t);
  feed.follow(map.panel);
  map.send("ready");
  let resolve;
  const delayed = { pc: 1, read: () => new Promise(r => resolve = r) };
  for (const id of ["one", undefined]) {
    feed.select("one", delayed);
    feed.select(id);
    resolve(new Uint8Array(65536));
    await flush();
    assert.equal(map.messages.at(-1).state, id ? "running" : "inactive");
  }
  feed.select("two", { pc: 2, read: async () => { throw Error("Connection lost"); } });
  await flush();
  assert.match(map.messages.at(-1).error, /Connection lost/);
  feed.select("two", { pc: 3, read: async () => new Uint8Array(65536) });
  await flush();
  assert.equal(map.messages.at(-1).state, "paused");
});

test("the webview compares successive bytes, keeps selection, and resets across banks and sessions", () => {
  const nodes = {}, messages = [], highlights = [];
  let receive;
  const create = tag => ({
    tag, style: {}, children: [], setAttribute() {},
    append(child) { this.children.push(child); child.parentElement = this; },
    prepend(child) { this.children.unshift(child); child.parentElement = this; },
    replaceChildren(...children) { this.children = children; },
  });
  const get = id => nodes[id] ??= create(id);
  get("canvas").getContext = () => ({
    createImageData: (w,h) => ({ data: new Uint8ClampedArray(w*h*4) }),
    putImageData() { highlights.length = 0; },
    fillRect(x,y,w) { if (w === 1 && this.fillStyle === "#ffe15a") highlights.push(x + 256*y); },
  });
  const initial = {
    live: true, assembled: true, mode: "map", summary: "Build", labels: [[0xc000, "dest"]],
    blocks: [], segments: [], bytes: Array(65536).fill(0), owners: Array(65536).fill(-1),
    overlay: [], changed: [],
  };
  runInNewContext(readFileSync("media/panel.js","utf8"), {
    initial, clearInterval, document: { querySelector: get, getElementById: get, createElement: create },
    acquireVsCodeApi: () => ({ postMessage: m => messages.push(m) }),
    window: { addEventListener(_,fn) { receive = fn; } },
  });
  assert.equal(messages[0].memory, "ready");
  const source = get("controls").children[0];
  const sample = (edits, session = "one", number) => {
    const bytes = new Uint8Array(65536);
    Object.assign(bytes, edits);
    receive({ data: { memory: true, state: "paused", session, number, source: "ram", pc: 4096, bytes: bytes.buffer } });
  };
  sample({ 0xc000: 42 });
  assert.match(get("summary").textContent, /First snapshot/);
  assert.deepEqual(highlights, []);
  sample({ 0xc000: 255, 0xffff: 1 });
  assert.deepEqual(highlights, [49152,65535]);
  assert.match(get("summary").textContent, /2 bytes changed/);
  get("memoryChanges").children[1].onclick();
  assert.match(get("info").textContent, /\$C000.*\$2A → \$FF.*dest/);
  const actions = get("controls").children.find(node => node.textContent === "Address actions…");
  actions.onclick();
  assert.equal(messages.at(-1).address, 49152);
  assert.equal(messages.at(-1).byte, 255);
  assert.equal(messages.at(-1).mapActions, true);
  assert.equal(messages.at(-1).session, "one");
  sample({ 0xc000: 255, 0xffff: 1 });
  assert.deepEqual(highlights, []);
  assert.match(get("info").textContent, /\$C000.*\$FF/);
  assert.equal(get("memoryChanges").children.length, 0);
  get("canvas").ondblclick();
  assert.equal(messages.at(-1).address, 49152);
  sample({}, "two");
  assert.deepEqual(highlights, []);
  sample({ 0: 1, 1: 2, 2: 3, 3: 4 }, "two");
  get("memoryChanges").children[0].onclick();
  assert.match(get("info").textContent, /\$0003.*\$00 → \$04/);
  sample({ 0: 1 }, "three", 1);
  sample({ 0: 2 }, "three", 2);
  sample({ 0: 2, 1: 9 }, "three", 2);
  assert.deepEqual(highlights, [0,1]);
  source.value = "cpu";
  source.onchange();
  assert.equal(messages.at(-1).memory, "cpu");
  receive({ data: { memory: true, state: "paused", source: "cpu", session: "two", pc: 123, bytes: new ArrayBuffer(65536) } });
  assert.match(get("summary").textContent, /First snapshot/);
  const address = get("controls").children.find(node => node.size === 7);
  address.value = "$e000";
  address.onchange();
  const goTo = get("controls").children.find(node => node.textContent === "Go to source");
  assert.equal(goTo.disabled, true);
  source.value = "assembly";
  source.onchange();
  assert.equal(get("summary").textContent, "Build");
});

test("address actions copy the selected byte or address only for the active session", async t => {
  const { activate, fake } = await import("../dist/test-lib/host.mjs");
  const { createProject, extensionContext } = await import("./support/project.mjs");
  createProject(t, {});
  const map = memoryPanel(t);
  const old = fake.window.showQuickPick;
  const context = extensionContext();
  fake.debug.activeDebugSession = { type: "dropkick-vice", id: "active" };
  t.after(() => {
    fake.debug.activeDebugSession = undefined;
    fake.window.showQuickPick = old;
    fake.state.clipboard = undefined;
  });
  activate(context);
  fake.state.commands["dropkick.visualMemory"]();
  const data = {mapActions:true, address:0xd020, byte:6, session:"active", number:3};
  let action = "byte";
  fake.window.showQuickPick = async items => items.find(i=>i.action===action);
  map.message({...data,session:"stale"});
  await flush();
  assert.equal(fake.state.clipboard,undefined);
  map.message(data);
  await flush();
  assert.equal(fake.state.clipboard,"$06");
  action = "copy";
  map.message(data);
  await flush();
  assert.equal(fake.state.clipboard,"$D020");
  assert.deepEqual(fake.state.errors,[]);
});
