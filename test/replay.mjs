import test from "node:test";
import assert from "node:assert/strict";
import { createProject } from "./support/project.mjs";
import { startSession } from "./support/dap.mjs";
import { fake, replay } from "../dist/test-lib/host.mjs";
for (const custom of [false, true])
  test(
    "VICE replay stops with expected RAM using " + (custom ? "a custom reset vector" : "stock ROM"),
    async (t) => {
      const p = createProject(t, { "main.asm": "*=$1000\nsta $c000\nrts\n" });
      Object.assign(fake.state.settings, {
        "vice.path": process.env.DROPKICK_VICE,
        "vice.args": [
          "-default",
          "-console",
          "+sound",
          "-warp",
          process.env.DROPKICK_NTSC ? "-ntsc" : "-pal",
        ],
        preferWasmBuild: true,
      });
      if (custom) {
        // Minimal KERNAL replacement loops at $E001 without executing the stock reset path.
        const rom = Buffer.alloc(8192, 0xea);
        rom.set([0x78, 0x4c, 0x01, 0xe0]);
        rom.set([0, 224, 0, 224, 0, 224], rom.length - 6);
        p.write("kernal.bin", rom);
        fake.state.settings["vice.args"].push("-kernal", p.file("kernal.bin"));
      }
      const s = startSession(t);
      const dropkickTest = replay(
        { start: 4096, stop: 4099, initial: { A: 42 }, initialMemory: { 49152: 0 } },
        new Map(),
        Uint8Array.of(0, 16, 141, 0, 192, 96),
      );
      const res = await s.start("launch", { program: p.file("main.asm"), dropkickTest });
      assert.ok(res.success, res.message);
      await s.event("stopped");
      assert.equal((await s.top()).instructionPointerReference, "0x1000");
      const low = await s.request("readMemory", { memoryReference: "0x0000", count: 1024 });
      const bytes = Buffer.from(low.body.data, "base64");
      assert.equal(bytes.length, 1024);
      assert.equal(bytes[0], 0x2f);
      assert.equal(bytes[1] & 7, 7);
      assert.ok(bytes.subarray(2).every((b) => b === 0));
      await s.request("continue", { threadId: 1 });
      await s.event("stopped");
      assert.equal((await s.top()).instructionPointerReference, "0x1003");
      const m = await s.request("readMemory", { memoryReference: "0xc000", count: 1 });
      assert.equal(Buffer.from(m.body.data, "base64")[0], 42);
    },
  );

test("initial carry controls ADC and runs start at the same raster position", async () => {
  const { viceBackend } = await import("../dist/test-lib/host.mjs");
  const positions = new Set();
  for (const P of Array.from({ length: Number(process.env.DROPKICK_REPEATS ?? 2) }, (_, i) => 36 + (i & 1))) {
    const r = await viceBackend(process.env.DROPKICK_VICE).run({
      start: 4096,
      stop: 4098,
      prg: [0, 16, 105, 0, 96],
      initial: { P },
      memory: [],
      trace: true,
      limit: 10,
      timeout: 10000,
      observe: [],
      ntsc: !!process.env.DROPKICK_NTSC,
    });
    assert.equal(r.registers.A, P & 1);
    positions.add(r.trace[0].slice(6, 8).join(","));
  }
  assert.equal(positions.size, 1, JSON.stringify([...positions]));
});

test("VICE traces indirect stores and read-modify-write instructions", async () => {
  const { viceBackend } = await import("../dist/test-lib/host.mjs");
  const r = await viceBackend(process.env.DROPKICK_VICE).run({
    start: 4096,
    stop: 4103,
    prg: [0, 16, 145, 251, 129, 250, 238, 0, 192, 96],
    initial: { A: 41, X: 1, Y: 1 },
    memory: [
      [251, 0],
      [252, 192],
    ],
    trace: true,
    limit: 10,
    timeout: 10000,
    observe: [49152],
    ntsc: !!process.env.DROPKICK_NTSC,
  });
  assert.deepEqual(
    r.trace.map((row) => row.slice(3, 5)),
    [
      [49153, 41],
      [49152, 41],
      [49152, 42],
    ],
  );
  assert.equal(r.ram[49152], 42);
});

test("default processor status masks IRQ through a long warp run", async () => {
  const { viceBackend } = await import("../dist/test-lib/host.mjs");
  // Nested decrement loops take over 300,000 cycles.
  const r = await viceBackend(process.env.DROPKICK_VICE).run({
    start: 4096,
    stop: 4106,
    prg: [0, 16, 0xa0, 0, 0xa2, 0, 0xca, 0xd0, 0xfd, 0x88, 0xd0, 0xf8, 0x60],
    initial: {},
    memory: [],
    trace: false,
    limit: 200000,
    timeout: 10000,
    observe: [],
    ntsc: !!process.env.DROPKICK_NTSC,
  });
  assert.equal(r.registers.P & 12, 4);
  assert.equal(r.registers.SP, 255);
  assert.equal(r.registers.PC, 4106);
});

for (const ntsc of [false, true, "ntscold", "paln"])
  test("aligned raster and exact P for " + String(ntsc), async () => {
    const { viceBackend } = await import("../dist/test-lib/host.mjs");
    for (const P of [36, 37]) {
      const r = await viceBackend(process.env.DROPKICK_VICE).run({
        start: 4096,
        stop: 4097,
        prg: [0, 16, 234, 96],
        initial: { P },
        memory: [],
        trace: true,
        limit: 10,
        timeout: 10000,
        observe: [],
        ntsc,
      });
      assert.equal(r.registers.P, P);
      assert.deepEqual(r.trace[0].slice(6, 8), [10, 12]);
    }
  });

test("both checks VICE flags even when the path and general registers match", async () => {
  const { execute } = await import("../dist/test-lib/host.mjs");
  const run = (addr, registers) => execute(
    { name: "flags", start: 4096, stop: 4100, backend: "both", registers, initialMemory: { 2: 0 } },
    { parsedSym: { flat: new Map() }, prg: Uint8Array.of(0, 16, 0xa9, 1, 0x24, addr, 0x60) },
    process.env.DROPKICK_VICE,
  );
  // BIT $01 reads the processor port in VICE and zero in flat memory.
  assert.match((await run(1, { P: 0x26 })).failure, /VICE P expected 38 got 36/);
  assert.match((await run(1)).failure, /VICE P/);
  assert.ok(!(await run(2, { P: 0x26 })).failure);
});

test("VICE execution and debugger replay load PRG bytes into RAM beneath I/O", async (t) => {
  const { viceBackend } = await import("../dist/test-lib/host.mjs");
  const start = 0xcff0, stop = start + 10;
  const source = "*=$cff0\nlda #$34\nsta $01\nlda $d000\nsta $c000\nrts\n*=$d000\n.byte $42";
  const prg = Uint8Array.of(0xf0, 0xcf, 0xa9, 0x34, 0x85, 1, 0xad, 0, 0xd0, 0x8d, 0, 0xc0, 0x60,
    0, 0, 0, 0, 0, 0x42);
  const state = await viceBackend(process.env.DROPKICK_VICE).run({
    start, stop, prg: [...prg], initial: {}, memory: [], trace: true,
    limit: 10, timeout: 10000, observe: [0xc000], ntsc: !!process.env.DROPKICK_NTSC,
  });
  assert.equal(state.ram[0xc000], 0x42);
  const p = createProject(t, { "main.asm": source }, {
    "vice.path": process.env.DROPKICK_VICE,
    "vice.args": ["-default", "-console", "+sound", "-warp", process.env.DROPKICK_NTSC ? "-ntsc" : "-pal"],
    preferWasmBuild: true,
  });
  const s = startSession(t);
  const dropkickTest = replay({ start, stop }, new Map(), prg);
  const result = await s.start("launch", { program: p.file("main.asm"), dropkickTest });
  assert.ok(result.success, result.message);
  await s.event("stopped");
  await s.request("continue", { threadId: 1 });
  await s.event("stopped");
  const m = await s.request("readMemory", { memoryReference: "0xc000", count: 1 });
  assert.equal(Buffer.from(m.body.data, "base64")[0], 0x42);
});

test("PLP compares live flags independently of VICE's stacked break bit", async () => {
  const { execute } = await import("../dist/test-lib/host.mjs");
  const prg = Uint8Array.of(0, 16, 0xa9, 0x34, 0x48, 0x28, 0x60);
  const run = (P) => execute({ name: "PLP", start: 4096, stop: 4100, backend: "both", registers: { P } },
    { prg }, process.env.DROPKICK_VICE);
  assert.ok(!(await run(0x24)).failure);
  assert.match((await run(0x25)).failure, /VICE P expected/);
});

test("paused CPU annotation tracks instructions and register edits in VICE", async t => {
  const source = "*=$1000\nlda #$80\npha\nsec\nsta $d020\nnop";
  const p = createProject(t, { "main.asm": source }, {
    "vice.path": process.env.DROPKICK_VICE,
    "vice.args": ["-default", "+saveres", "-console", "+sound", "-warp",
      process.env.DROPKICK_NTSC ? "-ntsc" : "-pal"],
    preferWasmBuild: true,
  });
  const main = p.file("main.asm");
  const editor = {
    document: fake.openDocument(main, source),
    setDecorations(_, values) { this.values = values; },
  };
  fake.debug.activeDebugSession = { id: "test-vice" };
  fake.window.visibleTextEditors = [editor];
  t.after(() => {
    fake.window.visibleTextEditors = [];
    fake.debug.activeDebugSession = undefined;
  });
  const s = startSession(t);
  const bytes = Uint8Array.of(0, 16, 0xa9, 0x80, 0x48, 0x38, 0x8d, 0x20, 0xd0, 0xea);
  const dropkickTest = replay({ start: 4096, stop: 4103, initial: { SP: 0xfd, P: 0x24 } }, new Map(), bytes);
  const res = await s.start("launch", { program: main, dropkickTest });
  assert.ok(res.success, res.message);
  const text = () => editor.values[0].renderOptions.after.contentText;
  await s.event("stopped");
  assert.match(text(), /PC \$1000  SP \$fd/);
  for (const pc of ["1002", "1003", "1004"]) {
    await s.request("stepIn");
    await s.event("stopped");
    assert.ok(text().startsWith("PC $" + pc), text());
  }
  assert.equal(editor.values[0].range.start.line, 4);
  assert.match(text(), /SP \$fc  •P \$[ab]5 N\.-[.B]\.I\.C C\+  A \$80/);
  assert.match(text(), /Raster \d+:\d+/);
  const edit = await s.request("setVariable", {variablesReference: 1, name: "A", value: "$42"});
  assert.ok(edit.success, edit.message);
  assert.match(text(), /A \$42/);
  await s.request("disconnect");
  assert.deepEqual(editor.values, []);
});

test("visible VICE memory map captures STA and INC and distinguishes RAM under I/O", async t => {
  const { waitFor } = await import("./support/project.mjs");
  const { memoryPanel } = await import("./support/memoryPanel.mjs");
  const source = "*=$1000\nsta $c000\ninc $c000\nsta $d020\nnop\nrts";
  const p = createProject(t, { "main.asm": source }, {
    "vice.path": process.env.DROPKICK_VICE,
    "vice.args": ["-default", "+saveres", "-console", "+sound", "-warp",
      process.env.DROPKICK_NTSC ? "-ntsc" : "-pal"],
    "vice.registerDisplay": "off",
    preferWasmBuild: true,
  });
  const map = memoryPanel(t);
  fake.debug.activeDebugSession = { type: "dropkick-vice", id: "test-vice" };
  t.after(() => { fake.debug.activeDebugSession = undefined; });
  const s = startSession(t);
  const bytes = Buffer.from("00108d00c0ee00c08d20d0ea60", "hex");
  const dropkickTest = replay({ start: 4096, stop: 4106, initial: { A: 42 }, initialMemory: { 49152: 0 } },
    new Map(), bytes);
  const res = await s.start("launch", { program: p.file("main.asm"), dropkickTest });
  assert.ok(res.success, res.message);
  await s.event("stopped");
  fake.state.commands["dropkick.visualMemory"]();
  map.send("ready");
  const memory = async (pc, bank = "ram") => {
    const sample = await waitFor("live memory at " + pc, () =>
      map.messages.find(m => m.state === "paused" && m.pc === pc && m.source === bank));
    return new Uint8Array(sample.bytes);
  };
  const initial = await memory(4096);
  assert.equal(initial[0xc000], 0);
  for (const [pc, value] of [[4099,42], [4102,43], [4105,43]]) {
    await s.request("stepIn");
    await s.event("stopped");
    const ram = await memory(pc);
    assert.equal(ram[0xc000], value);
    assert.equal(ram[0xd020], initial[0xd020]);
  }
  map.send("cpu");
  assert.equal((await memory(4105, "cpu"))[0xd020] & 15, 10);
  await s.request("disconnect");
  assert.notEqual(map.messages.at(-1).state, "paused");
});

async function stackReplay(t, source, hex, stop, options = {}) {
  const p = createProject(t, { "main.asm": "*=$1000\n" + source }, {
    "vice.path": process.env.DROPKICK_VICE,
    "vice.args": ["-default", "+saveres", "-console", "+sound", "-warp",
      process.env.DROPKICK_NTSC ? "-ntsc" : "-pal"],
    preferWasmBuild: true,
  });
  const s = startSession(t);
  const bytes = Buffer.from("0010" + hex.replaceAll(" ", ""), "hex");
  const dropkickTest = replay({ start: 4096, stop, ...options }, new Map(), bytes);
  const launch = await s.start("launch", { program: p.file("main.asm"), dropkickTest });
  assert.ok(launch.success, launch.message);
  await s.event("stopped");
  const frames = async args => {
    const reply = await s.request("stackTrace", { threadId: 1, ...args });
    assert.ok(reply.success, reply.message);
    return reply.body;
  };
  const advance = async (command = "stepIn", args = {}) => {
    const res = await s.request(command, { threadId: 1, ...args });
    assert.ok(res.success, res.message);
    await s.event("stopped");
  };
  return { s, frames, advance };
}

const nestedSource = "main: jsr outer\nnop\nouter: pha\njsr inner\npla\nrts\ninner: nop\nrts";
const nestedBytes = "200410 ea 48 200a10 68 60 ea 60";
test("VICE stack trace maps both nested JSRs, paginates and drops frames after RTS", async t => {
  const { frames, advance } = await stackReplay(t, nestedSource, nestedBytes, 0x1003);
  assert.equal((await frames()).totalFrames, 1);
  for (let n = 0; n < 4; n++) await advance();
  const trace = await frames();
  assert.deepEqual(trace.stackFrames.map(f => f.line), [9,5,2], JSON.stringify(trace));
  assert.match(trace.stackFrames[0].name, /inner \+\$01/);
  assert.match(trace.stackFrames[1].name, /outer \+\$01/);
  assert.deepEqual(await frames({ startFrame: 1, levels: 1 }), {
    totalFrames: 3, stackFrames: [trace.stackFrames[1]],
  });
  await advance();
  assert.equal((await frames()).totalFrames, 2);
  await advance();
  await advance();
  assert.equal((await frames()).totalFrames, 1);
});

test("VICE macro calls appear separately from runtime JSR frames", async t => {
  const source = ".macro Inner() {\n nop\n}\n.macro Outer() {\n Inner()\n}\nmain: jsr sub\nnop\nsub: Outer()\nrts";
  const { frames, advance } = await stackReplay(t, source, "200410 ea ea 60", 0x1003);
  await advance();
  const result = (await frames()).stackFrames;
  assert.deepEqual(result.map(f => f.line), [3,6,10,8], JSON.stringify(result));
  assert.equal(result[1].name, "[macro] Inner");
  assert.equal(result[2].name, "[macro] Outer");
  assert.match(result[3].name, /main/);
});

test("VICE BRK shows the original instruction and RTI removes the boundary", async t => {
  const { frames, advance } = await stackReplay(t, "entry: brk\nnop\nresume: nop\nhandler: rti",
    "00 ea ea 40", 0x1003, { initialMemory: {1:0x35, 65534:3, 65535:16} });
  await advance("continue");
  const result = (await frames()).stackFrames;
  assert.match(result[1]?.name ?? "", /entry .*BRK/, JSON.stringify(result));
  await advance();
  assert.equal((await frames()).totalFrames, 1);
});

for (const [kind, base, vector] of [["IRQ","dc",0xfffe], ["NMI","dd",0xfffa]]) {
  for (const runTo of [false,true]) test("VICE identifies a real CIA timer " + kind + (runTo ? " via run-to" : " through a pushed accumulator"), async t => {
    const source = [
      "lda #$7f", "sta $" + base + "0d", "lda #$81", "sta $" + base + "0d",
      "lda #$40", "sta $" + base + "04", "lda #0", "sta $" + base + "05",
      "lda #$19", "sta $" + base + "0e", "cli", "idle: jmp idle",
      "handler: pha", "lda $" + base + "0d", "pla", "rti",
    ].join("\n");
    const bytes = "a97f 8d0dXX a981 8d0dXX a940 8d04XX a900 8d05XX a919 8d0eXX 58 4c1a10 48 ad0dXX 68 40";
    const { s, frames, advance } = await stackReplay(t, source, bytes.replaceAll("XX",base), runTo ? 0x1022 : 0x101e,
      { initialMemory: {1:0x35, [vector]:0x1d, [vector+1]:0x10} });
    if (runTo) {
      await advance("dropkick.runTo", {action: kind === "IRQ" ? "nextIrq" : "nextNmi"});
      assert.equal((await s.top()).instructionPointerReference,"0x101d");
      assert.equal(s.adapter.runTarget,undefined);
      return;
    }
    await advance("continue");
    const result = (await frames()).stackFrames;
    assert.equal(result[1]?.line, 13, JSON.stringify(result));
    assert.ok(result[1].name.includes(kind), JSON.stringify(result));
  });
}

async function stackDetails(s) {
  const { scopes } = (await s.request("scopes", { frameId: 1 })).body;
  const { variablesReference } = scopes.find(scope => scope.name === "Stack analysis");
  return (await s.request("variables", { variablesReference })).body.variables;
}

test("VICE single stepping recognizes saved A and flags a modified return word", async t => {
  const { s, frames, advance } = await stackReplay(t, nestedSource, nestedBytes, 0x1003,
    { initial: { A: 0x42 } });
  for (let i=0; i<3; i++) await advance();
  const trace = (await frames()).stackFrames;
  assert.match(trace[1].name, /stepped/, JSON.stringify(trace));
  assert.match(trace[2].name, /stepped/);
  const details = await stackDetails(s);
  assert.match(details[0].value, /5 \/ 256/);
  assert.match(details.find(v => v.name.endsWith("saved A")).value, /^\$42/);
  const caller = (await s.request("scopes", { frameId: trace[1].id })).body;
  assert.ok(caller.scopes.every(scope => !scope.name.startsWith("CPU Registers")));
  assert.ok(!(await s.request("evaluate", { frameId: trace[1].id, expression: "A" })).success);
  const edit = await s.request("writeMemory", { memoryReference: "0x01fb", data: "CA==" });
  assert.ok(edit.success);
  assert.ok((await stackDetails(s)).some(v => v.name.includes("return address changed")));
  assert.equal((await frames()).stackFrames.some(f => f.line === 5), false);
});

test("VICE recorded profile validates call sites and discards old evidence after continuing", async t => {
  const { s, frames, advance } = await stackReplay(t, nestedSource, nestedBytes, 0x1003);
  await advance("dropkick.trace", { action: "profile", count: 4 });
  const result = (await frames()).stackFrames;
  assert.match(result[1].name, /recorded/, JSON.stringify(result));
  assert.match(result[2].name, /recorded/);
  assert.ok((await stackDetails(s)).some(v => v.name.includes("saved A")));
  await advance("continue");
  assert.equal((await frames()).totalFrames, 1);
  assert.equal((await stackDetails(s)).length, 1);
});

test("VICE reverse recorded step removes the most recent call and preserves older evidence", async t => {
  const { frames, advance } = await stackReplay(t, nestedSource, nestedBytes, 0x1003);
  for (let i=0; i<3; i++) await advance("dropkick.trace", { action: "record" });
  assert.equal((await frames()).totalFrames, 3);
  await advance("dropkick.trace", { action: "back" });
  const result = (await frames()).stackFrames;
  assert.equal(result.length, 2);
  assert.match(result[1].name, /main .*recorded/);
  assert.equal(result[0].line, 5);
});

test("VICE records saved X, Y and P from real register transfers and pushes", async t => {
  const { s, advance } = await stackReplay(t, "txa\npha\ntya\npha\nphp\nnop\nrts",
    "8a 48 98 48 08 ea 60", 0x1006, { initial: { X: 0x82, Y: 7 } });
  await advance("dropkick.trace", { action: "profile", count: 5 });
  const details = await stackDetails(s);
  for (const [reg, byte] of [["X","$82"], ["Y","$07"], ["P","$34"]]) {
    const saved = details.find(v => v.name.endsWith("saved " + reg));
    assert.ok(saved?.value.startsWith(byte) && !saved.value.includes("now"), JSON.stringify(details));
  }
});

test("CPU vectors and navigation follow the live 6510 bank and handler edits without moving PC", async t => {
  const source = [
    "start: lda #$37", "sta $01", "lda #$35", "sta $01", "lda #$10", "sta $fffe",
    "done: nop", "irq: rti", "nmi: rti", "reset: jmp start",
  ].join("\n");
  const { s, advance } = await stackReplay(t, source, "a937 8501 a935 8501 a910 8dfeff ea 40 40 4c0010", 0x100d,
    { initialMemory: { 1: 0x35, 65530: 15, 65531: 16, 65532: 16, 65533: 16, 65534: 14, 65535: 16 } });
  const registers = async () => {
    const reply = await s.request("variables", { variablesReference: 1 });
    assert.ok(reply.success, reply.message);
    return Object.fromEntries(reply.body.variables.map(v => [v.name, v]));
  };
  const reveal = async target => {
    const reply = await s.request("dropkick.location", { target });
    assert.ok(reply.success, reply.message);
    return reply.body;
  };
  const ram = await registers();
  assert.equal(ram.PC.__vscodeVariableMenuContext, "dropkick.goToPc");
  for (const [target, address, line] of [["PC","1000",2], ["IRQ","100e",9], ["NMI","100f",10], ["RESET","1010",11]]) {
    assert.equal(ram[target].memoryReference, "0x" + address);
    if (target !== "PC") {
      assert.ok(ram[target].presentationHint.attributes.includes("readOnly"));
      assert.ok(ram[target].value.startsWith("$" + address));
    }
    const result = await reveal(target);
    assert.equal(result.address, "$" + address);
    assert.equal(result.location.line, line);
  }
  const rejected = await s.request("setVariable", {variablesReference: 1, name: "IRQ", value: "$0000"});
  assert.equal(rejected.success, false);
  assert.equal((await s.top()).instructionPointerReference, "0x1000");
  await advance();
  await advance();
  const rom = await registers();
  const reset = await reveal("RESET");
  assert.notEqual(rom.RESET.memoryReference, ram.RESET.memoryReference);
  assert.equal(reset.location, undefined);
  assert.ok(reset.disassembly[0].startsWith(reset.address), reset.disassembly[0]);
  assert.equal((await reveal("PC")).location.line, 4);
  await advance();
  await advance();
  assert.equal((await registers()).IRQ.memoryReference, "0x100e");
  await advance();
  await advance();
  assert.equal((await registers()).IRQ.memoryReference, "0x1010");
  assert.equal((await reveal("IRQ")).location.line, 11);
  assert.equal((await s.top()).instructionPointerReference, "0x100d");
});

async function debugRoutine(t, source, code, initialMemory = {}, start = 0x1000) {
  const p = createProject(t, { "main.asm": "*=$" + start.toString(16) + "\n" + source });
  Object.assign(fake.state.settings, {
    "vice.path": process.env.DROPKICK_VICE, preferWasmBuild: true,
    "vice.args": ["-default", "-console", "+sound", "-warp", process.env.DROPKICK_NTSC ? "-ntsc" : "-pal"],
  });
  const s = startSession(t);
  const dropkickTest = replay({ start, stop: start + code.length - 1, initialMemory }, new Map(),
    Uint8Array.of(start & 255, start >> 8, ...code));
  const launch = await s.start("launch", { program: p.file("main.asm"), dropkickTest });
  assert.ok(launch.success, launch.message);
  await s.event("stopped");
  return s;
}

test("paused edits refresh the memory snapshot and stack mapping without stepping", async t => {
  const s = await debugRoutine(t, "hidden: nop\nrts", [234,96], {}, 0xe000);
  assert.equal((await s.top()).file, undefined);
  let snapshot;
  s.adapter.displayCpu = stop => { snapshot = stop?.memory; };
  const write = async (memoryReference, value) => {
    const result = await s.request("writeMemory", { memoryReference, data: Buffer.of(value).toString("base64") });
    assert.ok(result.success, result.message);
    await s.event("invalidated");
  };
  await write("0x0001", 0x35);
  assert.equal((await s.top()).file, "main.asm");
  const baseline = snapshot;
  await write("0x0040", 22);
  assert.notEqual(snapshot, baseline);
  assert.equal(snapshot.number, baseline.number);
  assert.equal((await snapshot.read("ram"))[64], 22);
  await write("0x0001", 0x37);
  assert.match((await s.top()).name, /KERNAL ROM/);
});

test("real LDA and SEC highlight register and flag changes for one stop", async t => {
  const { s, advance } = await stackReplay(t, "lda #128\nsec\nnop\nrts", "a980 38 ea 60", 0x1004);
  let stop;
  s.adapter.displayCpu = view => { stop = view; };
  await advance();
  assert.match(stop.text.full, /•A \$80/);
  assert.match(stop.text.compact, /N\+/);
  assert.ok(stop.changes.includes("A   $00 → $80"));
  await advance();
  assert.doesNotMatch(stop.text.full, /•A/);
  assert.match(stop.text.compact, /C\+/);
});

test("VICE measures single steps, sums cycles and resets without advancing", async t => {
  const { s, advance } = await stackReplay(t, "nop\npha\nnop\nrts", "ea 48 ea 60", 0x1003);
  let stop;
  s.adapter.displayCpu = view => { stop = view; };
  await advance("next");
  assert.match(stop.text.full, /\+2 cyc.*Σ 2/);
  await advance();
  assert.match(stop.text.full, /\+3 cyc.*Σ 5/);
  assert.ok((await s.request("dropkick.resetCycles")).success);
  assert.match(stop.text.full, /PC \$1002.*Σ 0/);
});

for (const command of ["next", "stepOut"]) {
  test("VICE retains the validated outer call and saved A after " + command, async t => {
    const { s, frames, advance } = await stackReplay(t, nestedSource, nestedBytes, 0x1003);
    await advance();
    await advance("next");
    if (command === "stepOut") await advance();
    await advance(command);
    const trace = (await frames()).stackFrames;
    assert.equal(trace[0].line, 6);
    assert.equal(trace.length, 2);
    assert.match(trace[1].name, /stepped/);
    assert.ok((await stackDetails(s)).some(v => v.name.endsWith("saved A")));
  });
}

test("VICE source breakpoints follow RAM under KERNAL and disassembly hides RAM symbols", async t => {
  const s = await debugRoutine(t, "entry: nop\nhidden: nop\nnop\nrts", [234,234,234,96], {1:0x35}, 0xe000);
  const bp = (await s.setBreakpoints(s.adapter.entryAsmPath, [3]))[0];
  assert.ok(bp.verified, bp.message);
  await s.request("continue");
  assert.equal((await s.event("stopped")).hitBreakpointIds[0],bp.id);
  const dis = async () => (await s.request("disassemble", {memoryReference:"0xe001",instructionCount:1})).body.instructions[0];
  assert.equal((await dis()).line,3);
  await s.request("writeMemory",{memoryReference:"0x0001",data:Buffer.of(0x37).toString("base64")});
  assert.equal((await dis()).location,undefined);
  assert.equal((await dis()).symbol,"KERNAL ROM");
});

test("interrupt step-over runs to the saved PC and SP and removes its checkpoint", async t => {
  const {s, advance} = await stackReplay(t, "brk\nnop\nresume: nop\nhandler: rti",
    "00 ea ea 40", 0x1003, { initialMemory: {1:0x35, 65534:3, 65535:16} });
  assert.equal((await s.request("dropkick.runTo",{action:"finishInterrupt"})).success,false);
  await advance("continue");
  await advance("dropkick.runTo", {action:"finishInterrupt"});
  assert.equal((await s.top()).instructionPointerReference,"0x1002");
  assert.equal(s.adapter.checkpoints.size,0);
});

test("run to consecutive frames and inspect KERNAL and VIC routing", async t => {
  const {s, advance} = await stackReplay(t,"idle: jmp idle\nrts","4c0010 60",0x1003,
    { initialMemory:{788:0,789:16,0xd01a:1} });
  for (let i=0;i<2;i++) {
    await advance("dropkick.runTo", { action:"nextFrame" });
    const {variables} = (await s.request("variables",{variablesReference:1})).body;
    const value = name => variables.find(v => v.name === name).value;
    assert.match(value("LIN"), /0000/);
    assert.match(value("IRQ hook"), /ff48.*0314.*1000/);
    assert.match(value("VIC IRQ enabled"), /raster/);
    assert.equal((await s.request("dropkick.location",{target:"IRQ hook"})).body.location.line,2);
  }
});

test("VICE explains a data breakpoint without confusing the store and paused PC", async t => {
  const {s} = await stackReplay(t,"lda #6\nsta $c000\nnop\nrts","a906 8d00c0 ea 60",0x1006,
    {initialMemory:{49152:0}});
  const r = await s.request("setDataBreakpoints",{breakpoints:[{dataId:"$c000",accessType:"write"}]});
  assert.ok(r.body.breakpoints[0].verified);
  await s.request("continue");
  const stop = await s.event("stopped");
  assert.match(stop.description,/Write breakpoint at \$c000.*\$00 → now \$06.*Raster/);
  if (await s.adapter.client.sendCommand(0x86,Buffer.of(0,1,0,0,0)).catch(()=>undefined))
    assert.match(stop.description,/\$1002 sta \$c000.*main.asm:3/i);
  assert.equal((await s.top()).instructionPointerReference,"0x1005");
});

test("live address actions reject stale clicks, identify stepped writes and toggle watches", async t => {
  const {s,advance} = await stackReplay(t,"lda #6\nsta $c000\ninc $c000\nnop\nrts","a906 8d00c0 ee00c0 ea 60",0x1009);
  const map = (action, number = s.adapter.stopNumber) => s.request("dropkick.map",{action,number,address:0xc000});
  const initial = s.adapter.stopNumber;
  assert.equal((await map("writer")).success,false);
  await advance();
  await advance("next");
  assert.equal((await map("write",initial)).success,false);
  assert.equal((await map("writer")).body.location.line,3);
  await advance();
  assert.equal((await map("writer")).body.location.line,4);
  const watches = async () => (await s.request("variables",{variablesReference:6})).body.variables;
  await map("watch");
  assert.match((await watches())[0].value, /\$07/);
  await map("watch");
  assert.equal((await watches()).length,0);
  assert.equal((await s.top()).instructionPointerReference,"0x1008");
});

test("CPU map read and write checkpoints stop once and leave user breakpoints intact", async t => {
  const {s} = await stackReplay(t,"sta $c000\nlda $c000\nnop\nrts","8d00c0 ad00c0 ea 60",0x1007);
  for (const action of ["write","read"]) {
    const result = await s.request("dropkick.map",{action,address:0xc000,number:s.adapter.stopNumber});
    assert.ok(result.success,result.message);
    const stop = await s.event("stopped");
    assert.match(stop.description, new RegExp(action+" breakpoint","i"));
    assert.equal(s.adapter.checkpoints.size,1);
  }
});

test("a RAM source breakpoint does not fire in the stock KERNAL reset routine", async t => {
  // The KERNAL executes LDX #$ff at $fce2, then TXS at $fce4.
  const s = await debugRoutine(t,"nop\nnop\nhidden: nop\nrts",[234,234,234,96],{},0xfce2);
  const [bp] = await s.setBreakpoints(s.adapter.entryAsmPath,[4]);
  assert.ok(bp.verified,bp.message);
  await s.request("continue");
  await s.event("stopped");
  assert.equal((await s.top()).instructionPointerReference,"0xfce5");
  assert.equal((await s.top()).file,undefined);
});

test("profiled writes resolve to the original source without rewinding the CPU", async t => {
  const {s} = await stackReplay(t,"sta $c000\nnop\nrts","8d00c0 ea 60",0x1004);
  const result = await s.request("dropkick.trace",{action:"profile", count:1});
  assert.ok(result.success,result.message);
  await s.event("stopped");
  const writer = await s.request("dropkick.map",{action:"writer",address:49152,number:s.adapter.stopNumber});
  assert.equal(writer.body.location.line,2);
  assert.equal((await s.top()).instructionPointerReference,"0x1003");
});
