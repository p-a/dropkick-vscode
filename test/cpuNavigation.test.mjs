import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cpuNavigation, fake } from "../dist/test-lib/host.mjs";
import { createProject, extensionContext } from "./support/project.mjs";
import { fakeVice, startSession } from "./support/dap.mjs";

test("read all three CPU-visible vectors with one side-effect-free read", async () => {
  const calls = [];
  const values = await cpuNavigation.readVectors({
    async getMemory(...args) {
      calls.push(args);
      return Uint8Array.of(0, 0, 0xff, 0xff, 0x34, 0x12);
    },
  });
  assert.deepEqual(calls, [[0xfffa, 0xffff, 0, 0, false]]);
  assert.deepEqual(values, [
    { name: "IRQ", address: 0xfffe, target: 0x1234 },
    { name: "NMI", address: 0xfffa, target: 0 },
    { name: "RESET", address: 0xfffc, target: 0xffff },
  ]);
});

test("CPU navigation does not jump to hidden RAM beneath ROM and I/O", async () => {
  const source = { file: "demo.asm", line: 42 };
  for (const [port, visible] of [
    [0x37, [false, true, false, false]],
    [0x35, [true, true, false, true]],
    [0x34, [true, true, true, true]],
    [0x33, [false, true, false, false]],
  ]) {
    const client = { getMemory: async () => Uint8Array.of(port) };
    const results = await Promise.all(
      [0xa000, 0xc000, 0xd000, 0xffff].map((n) => cpuNavigation.visibleSource(client, n, source)),
    );
    assert.deepEqual(results.map(Boolean), visible);
  }
});

test("partial vectors leave CPU registers available and never jump to a guessed address", async (t) => {
  const project = createProject(t, { "main.asm": "*=$1000\nstart: nop\nrts" });
  Object.assign(fake.state.settings, fakeVice(project, "fd70,1000,1001").settings);
  const s = startSession(t);
  const res = await s.start("launch", { program: project.file("main.asm") });
  assert.ok(res.success, res.message);
  await s.event("stopped");
  const client = s.adapter.client;
  const get = client.getMemory.bind(client);
  client.getMemory = async (...args) => (args[0] === 0xfffa ? new Uint8Array(4) : get(...args));
  const { variables } = (await s.request("variables", { variablesReference: 1 })).body;
  assert.equal(variables.find((v) => v.name === "PC").memoryReference, "0x1000");
  for (const name of ["IRQ", "NMI", "RESET"]) {
    const row = variables.find((v) => v.name === name);
    assert.equal(row.value, "Unavailable");
    assert.equal(row.memoryReference, undefined);
    assert.equal(row.__vscodeVariableMenuContext, undefined);
  }
  assert.equal((await s.request("dropkick.location", { target: "IRQ" })).success, false);
  assert.equal((await s.request("dropkick.location", { target: "bad" })).success, false);
  assert.equal((await s.request("dropkick.location", { target: "PC" })).body.location.line, 2);
  await s.request("continue");
  assert.equal((await s.request("dropkick.location", { target: "PC" })).success, false);
});

test("PC and vector commands match register actions, restore the current frame and open the correct source", async (t) => {
  const p = createProject(t, {});
  const context = extensionContext();
  const shown = [],
    calls = [],
    reports = [];
  const show = fake.window.showTextDocument;
  const execute = fake.commands.executeCommand;
  const previousSession = fake.debug.activeDebugSession;
  const previousItem = fake.debug.activeStackItem;
  t.after(() => {
    fake.window.showTextDocument = show;
    fake.commands.executeCommand = execute;
    fake.debug.activeDebugSession = previousSession;
    fake.debug.activeStackItem = previousItem;
    context.subscriptions.forEach((d) => d.dispose());
  });
  fake.commands.executeCommand = (name) => calls.push(name);
  fake.window.showTextDocument = (uri, opts) => shown.push([uri.fsPath, opts.selection.start.line]);
  fake.debug.activeStackItem = { frameId: 2 };
  fake.debug.activeDebugSession = {
    type: "dropkick-vice",
    id: "test-vice",
    customRequest: async (method, { target }) => {
      assert.equal(method, "dropkick.location");
      if (target === "RESET") return { address: "$fce2", disassembly: ["$fce2   A2 FF   LDX #$ff"] };
      return { location: { file: p.file("demo.asm"), line: { PC: 2, IRQ: 3, NMI: 4 }[target] } };
    },
  };
  cpuNavigation.registerCpuNavigation(context, async (title, lines) => reports.push([title, lines]));
  const { menus, commands } = JSON.parse(readFileSync("package.json", "utf8")).contributes;
  for (const key of ["PC", "IRQ", "NMI", "RESET"]) {
    const command = cpuNavigation.jumpContext(key).__vscodeVariableMenuContext;
    assert.ok(commands.some((c) => c.command === command));
    assert.ok(
      menus["debug/variables/context"].some((m) => m.command === command && m.when.endsWith(command)),
    );
    await fake.state.commands[command]();
  }
  assert.deepEqual(
    shown,
    [1, 2, 3].map((n) => [p.file("demo.asm"), n]),
  );
  assert.deepEqual(calls, ["workbench.action.debug.callStackTop"]);
  assert.match(reports[0][0], /RESET \$fce2/);
  fake.debug.activeDebugSession.customRequest = async () => {
    fake.debug.activeDebugSession = undefined;
    return { location: { file: "stale.asm", line: 1 } };
  };
  await fake.state.commands["dropkick.goToPc"]();
  assert.equal(shown.length, 3);
  assert.deepEqual(fake.state.errors, []);
});

test("6510 overlays and source breakpoint conditions follow the processor port", () => {
  for (let port = 0; port < 8; port++) {
    for (const address of [0x9fff,0xa000,0xbfff,0xc000,0xd000,0xdfff,0xe000,0xffff]) {
      const expected = address < 0xa000 || (address >= 0xc000 && address < 0xd000) ? "RAM" :
        address < 0xc000 ? ((port & 3) === 3 ? "BASIC ROM" : "RAM") :
        address >= 0xe000 ? (port & 2 ? "KERNAL ROM" : "RAM") :
        !(port & 3) ? "RAM" : (port & 4 ? "I/O" : "Character ROM");
      assert.equal(cpuNavigation.cpuBank(address,port), expected);
      const guard = cpuNavigation.ramCondition(address);
      if (!guard) { assert.equal(expected, "RAM"); continue; }
      const [, mask, op, rhs] = guard.match(/^\(@cpu:\$0001 & \$0(\d)\) (==|!=) \$0(\d)$/);
      assert.equal(((port & +mask) === +rhs) === (op === "=="), expected === "RAM");
    }
  }
});
