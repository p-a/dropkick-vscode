import test from "node:test";
import assert from "node:assert/strict";
import { stack } from "../dist/test-lib/host.mjs";
import { LineMap } from "../dist/test-lib/lineMap.mjs";

const row = (pc, bytes) => ({ address: "$" + pc.toString(16), bytes });
const code = new stack.StackCode(
  new Map([
    [0x1000, "main"],
    [0x1004, "outer"],
    [0x100a, "inner"],
  ]),
  [
    row(0x1000, "20 04 10"),
    row(0x1003, "EA"),
    row(0x1004, "48"),
    row(0x1005, "20 0A 10"),
    row(0x1008, "68"),
    row(0x1009, "60"),
    row(0x100a, "EA"),
    row(0x100b, "60"),
  ],
);
function nested() {
  const page = new Uint8Array(256),
    cpu = new Uint8Array(65536);
  page.set([7, 0x10, 0x42, 2, 0x10], 251);
  cpu.set([32, 4, 16], 0x1000);
  cpu.set([32, 10, 16], 0x1005);
  return { page, cpu };
}

test("JSR return words yield clickable call sites even with a PHA between them", () => {
  const { page, cpu } = nested();
  const report = stack.unwind(code, 0x100b, 250, page, cpu);
  const lines = new LineMap({
    files: ["game.asm"],
    calls: new Uint32Array(),
    data: Uint32Array.from([0x1000, 3, 0, 2, 0, 0x1005, 3, 0, 5, 0, 0x100b, 1, 0, 10, 0]),
  });
  const frames = stack.stackFrames(report, code, lines);
  assert.deepEqual(
    frames.map((f) => [f.id, f.line, f.instructionPointerReference]),
    [
      [1, 10, "0x100b"],
      [2, 5, "0x1005"],
      [3, 2, "0x1000"],
    ],
  );
  assert.equal(frames[1].source.path, "game.asm");
  assert.match(frames[0].name, /^inner \+\$01/);
  assert.match(frames[1].name, /^outer \+\$01/);
  assert.match(frames[2].name, /main .*possible caller/);
  assert.equal(code.name(0x1100), "$1100");
});

test("reject patched opcodes, unrelated targets and byte patterns inside operands", () => {
  const { page, cpu } = nested();
  cpu[0x1005] = 0xea;
  assert.equal(stack.unwind(code, 0x100b, 250, page, cpu).frames.length, 1);
  cpu.set([32, 12, 16], 0x1005);
  assert.equal(stack.unwind(code, 0x100b, 250, page, cpu).frames.length, 1);
  page.set([8, 16], 254);
  cpu.set([32, 10, 16], 0x1006);
  assert.equal(stack.unwind(code, 0x100b, 253, page, cpu).frames.length, 1);
  assert.equal(stack.unwind(code, 0x100b, 255, page, cpu).frames.length, 1);
});

test("raw PRG candidates are marked uncertain and a partial read never invents a frame", async () => {
  const { page, cpu } = nested();
  const raw = new stack.StackCode(new Map());
  assert.equal(stack.unwind(raw, 0x100a, 250, page, cpu).frames[1].uncertain, true);
  await assert.rejects(
    stack.inspectStack({ getMemory: async () => page.slice(1) }, code, 0x100a, 250),
    /stack page/,
  );
});

test("interrupt frames require a status byte, mapped resume PC and a matching live vector", () => {
  const { page, cpu } = nested();
  page.set([0x24, 0x04, 0x10], 253);
  assert.equal(stack.unwind(code, 0x100b, 252, page, cpu).frames.length, 1);
  cpu.set([10, 16], 0xfffa);
  assert.equal(stack.unwind(code, 0x100b, 252, page, cpu).frames[1].interrupt, "NMI");
  cpu.set([10, 16], 0xfffe);
  assert.equal(stack.unwind(code, 0x100b, 252, page, cpu).frames[1].interrupt, "IRQ/NMI");
  page[253] = 4;
  assert.equal(stack.unwind(code, 0x100b, 252, page, cpu).frames.length, 1);
  page[253] = 0x34; // B cannot turn a non-BRK instruction into an interrupt frame.
  assert.equal(stack.unwind(code, 0x100b, 252, page, cpu).frames.length, 1);
});

test("macro frames follow the expansion chain without adding return addresses", () => {
  const lines = new LineMap({
    files: ["main.asm", "macros.inc"],
    calls: Uint32Array.from([0, 24, 0, 1, 7, 1]),
    data: Uint32Array.from([4096, 3, 1, 2, 2]),
  });
  const result = stack.stackFrames({ frames: [{ pc: 4096 }] }, code, lines);
  assert.deepEqual(
    result.map((f) => f.line),
    [2, 7, 24],
  );
  assert.equal(result[1].name, "[macro] macros.inc:7");
  assert.equal(result[2].instructionPointerReference, undefined);
  const builtIn = new LineMap({
    files: ["main.asm", "<built-in>"],
    calls: Uint32Array.from([0, 4, 0]),
    data: Uint32Array.from([4096, 3, 1, 2, 1]),
  });
  assert.deepEqual(builtIn.expansions(4096), []);
});

test("the recorded stack distinguishes PHP, PHA and a changed return address", async () => {
  const { StackHistory } = await import("../dist/test-lib/host.mjs");
  const history = new StackHistory();
  history.replay(
    [
      [0x1000, 6, [0, 0, 0, 255], null, null, 0x20],
      [0x1004, 3, [0x42, 0, 0, 253], null, null, 0x48],
      [0x1005, 3, [0, 0, 0, 252], null, null, 0x08, 0, 0, false, 0x24],
    ],
    0x1006,
    251,
  );
  const { page, cpu } = nested();
  page.set([0x34, 0x42, 2, 0x10], 252);
  const details = () =>
    stack.stackDiagnostics(stack.unwind(code, 0x1006, 251, page, cpu, history.saved), code);
  assert.match(details().find((v) => v.name.endsWith("saved P")).value, /^\$34/);
  assert.match(details().find((v) => v.name.endsWith("saved A")).value, /^\$42/);
  assert.match(details().find((v) => v.name.endsWith("recorded JSR")).value, /RTS to \$1003/);
  page[254] = 3;
  assert.match(
    details().find((v) => v.name.includes("return address changed")).value,
    /expected \$1002, found \$1003/i,
  );
  history.begin({ pc: 0x1006, sp: 251, op: 0x9a });
  history.finish(0x1007, 250);
  assert.equal(history.saved.size, 0);
});

test("popped, wrapped and discontinuous observations are discarded", async () => {
  const { StackHistory } = await import("../dist/test-lib/host.mjs");
  const history = new StackHistory();
  history.begin({ pc: 4096, sp: 255, op: 32 });
  history.finish(4100, 253);
  assert.equal(history.saved.size, 1);
  history.begin({ pc: 4100, sp: 253, op: 96 });
  history.finish(4099, 255);
  assert.equal(history.saved.size, 0);
  history.begin({ pc: 4099, sp: 255, op: 32 });
  history.finish(4128, 253);
  history.begin({ pc: 4099, sp: 253, op: 0xea });
  history.finish(4100, 253);
  assert.equal(history.saved.size, 0);
  history.begin({ pc: 4096, sp: 0, op: 0x48, a: 12 });
  history.finish(4097, 255);
  assert.equal(history.saved.size, 0);
  const result = stack.stackDiagnostics({ sp: 1, frames: [] }, code);
  assert.match(result[1].value, /2 pushes until SP wraps/);
});

test("saved X or Y requires an adjacent matching transfer", async () => {
  const { StackHistory } = await import("../dist/test-lib/host.mjs");
  const history = new StackHistory();
  history.replay(
    [
      [0x1000, 2, [0, 7, 8, 255], null, null, 0x8a],
      [0x1001, 3, [9, 7, 8, 255], null, null, 0x48],
      [0x1002, 2, [9, 7, 8, 254], null, null, 0x98],
      [0x1003, 2, [8, 7, 8, 254], null, null, 0xea],
      [0x1004, 3, [8, 7, 8, 254], null, null, 0x48],
    ],
    0x1005,
    253,
  );
  assert.deepEqual(
    [...history.saved.values()].map((v) => v.kind),
    ["A", "A"],
  );
});

test("return validation rejects changed slots and unexpected return PCs", async () => {
  const { StackHistory } = await import("../dist/test-lib/host.mjs");
  const history = new StackHistory();
  history.begin({pc: 4096, sp: 255, op: 32});
  history.finish(4100, 253);
  history.begin({pc: 4100, sp: 253, returnsTo: {pc: 4103, sp: 253}});
  history.finish(4103, 253);
  assert.equal(history.saved.size, 1);
  history.validate(new Uint8Array(256));
  assert.equal(history.saved.size, 0);
  history.begin({pc: 4103, sp: 253, op: 72, a: 12});
  history.finish(4104, 252);
  history.begin({pc: 4104, sp: 252, returnsTo: {pc: 4107, sp: 252}});
  history.finish(4096, 252);
  assert.equal(history.saved.size, 0);
});
