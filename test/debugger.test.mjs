import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fake } from "../dist/test-lib/host.mjs";
import { fakeVice, isAlive, startSession } from "./support/dap.mjs";
import { createProject, ROOT, waitFor } from "./support/project.mjs";

const SOURCE = [
  "BasicUpstart2(start)", // 1
  "* = $1000", // 2
  ".macro Border(c) {", // 3
  "  lda #c", // 4
  "  sta $d020", // 5
  "}", // 6
  "start:", // 7
  "  sei", // 8             $1000
  "  lda ptr: #$80", // 9   $1001
  "  ldx #1", // 10         $1003
  "  Border(3)", // 11      $1005
  "  Border(4)", // 12      $100a
  "loop:", // 13
  "  inc $d021", // 14      $100f
  "  jmp loop", // 15       $1012
  "reset:", // 16
  "  rts", // 17            $1015
  ".macro Unused() {", // 18
  "  nop", // 19
  "}", // 20
  "// end", // 21
].join("\n");
const TRACE = "fd70,1000,1001,1003,1005,1007,100a,100c,100f,1012";

function setUp(
  t,
  { source = SOURCE, trace = TRACE, breakpoints = [], settings = {}, viceArgs = [] } = {},
) {
  const project = createProject(t, { "main.asm": source });
  const vice = fakeVice(project, trace, viceArgs);
  Object.assign(fake.state.settings, vice.settings, settings);
  const main = project.file("main.asm");
  // The usual case is that the program is open in an editor
  fake.state.activeDocument = fake.openDocument(main, source);
  return { project, vice, main, session: startSession(t, { [main]: breakpoints }) };
}

test("launch runs to the entry point by itself and reports one stop", async (t) => {
  const { session, main } = setUp(t);
  assert.equal((await session.start("launch", { program: main })).success, true);
  assert.equal((await session.event("stopped")).reason, "entry");
  assert.deepEqual(await session.top(), {
    line: 8,
    file: "main.asm",
    name: "start ($1000)",
    instructionPointerReference: "0x1000",
  });
  await sleep(100);
  assert.deepEqual(session.events.filter((e) => e.event === "stopped"), []);
});

test("breakpoints from before the launch are verified at the exact address", async (t) => {
  const { session, main } = setUp(t, { breakpoints: [10, 9, 5, 11, 2, 19, 21] });
  await session.start("launch", { program: main, stopOnEntry: false });
  const summary = session.breakpoints[main].map((b) => [b.verified, b.line, b.instructionReference]);
  assert.deepEqual(summary, [
    [true, 10, "0x1003"],
    [true, 9, "0x1001"], // the instruction, not its operand label at $1002
    [true, 5, "0x1007"], // in the macro: also set in its second copy at $100c
    [true, 11, "0x1005"], // the macro call
    [true, 4, "0x1005"], // no code on line 2, so the next one with code; also set at $100a
    [false, 19, undefined], // in a macro that nothing calls
    [false, 21, undefined],
  ]);

  const stops = [];
  for (let i = 0; i < 5; i += 1) {
    const { reason, hitBreakpointIds } = await session.event("stopped");
    assert.equal(reason, "breakpoint");
    const { instructionPointerReference } = await session.top();
    stops.push([instructionPointerReference, hitBreakpointIds.length]);
    await session.request("continue");
  }
  assert.deepEqual(stops, [
    ["0x1001", 1],
    ["0x1003", 1],
    ["0x1005", 2], // two of them are here
    ["0x1007", 1],
    ["0x100a", 1],
  ]);
});

test("stepping shows the line of every instruction, also inside a macro", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  const lines = [];
  for (let i = 0; i < 6; i += 1) {
    await session.request("next");
    assert.equal((await session.event("stopped")).reason, "step");
    lines.push((await session.top()).line);
  }
  assert.deepEqual(lines, [9, 10, 4, 5, 4, 5]);
});

test("a step or continue from a breakpoint that a step ended on moves on", async (t) => {
  const { session, main } = setUp(t, { breakpoints: [9, 10] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  const stops = [];
  for (const command of ["next", "next", "continue", "next"]) {
    await session.request(command);
    const { reason } = await session.event("stopped");
    stops.push(`${command}: ${reason} at line ${(await session.top()).line}`);
  }
  assert.deepEqual(stops, [
    "next: step at line 9",
    "next: step at line 10",
    "continue: breakpoint at line 9", // the next round of the trace
    "next: step at line 10",
  ]);
});

test("requests while the program runs do not stop it, but pause does", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main, stopOnEntry: false });
  const [first] = await session.setBreakpoints(main, [17]); // `rts` is never reached
  assert.equal(first.verified, true);
  await Promise.all([
    session.request("evaluate", { expression: "loop", context: "watch" }),
    session.request("readMemory", { memoryReference: "0x1000", count: 4 }),
    session.request("evaluate", { expression: "b loop", context: "repl" }),
  ]);
  // The breakpoint from the console shows that the program went on
  assert.equal((await session.event("stopped")).reason, "breakpoint");
  assert.equal((await session.top()).line, 14);

  const { pid } = session.adapter.viceProcess;
  await session.request("terminate");
  await waitFor("the end of VICE", () => !isAlive(pid));
});

test("pause stops the program once", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main, stopOnEntry: false });
  await session.request("pause");
  assert.equal((await session.event("stopped")).reason, "pause");
  await session.request("evaluate", { expression: "$1000", context: "hover" });
  await sleep(100);
  assert.deepEqual(session.events.filter((e) => e.event === "stopped"), []);
});

test("only the Debug Console runs commands", async (t) => {
  const { session, main, vice } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  const evaluate = (expression, context) => session.request("evaluate", { expression, context });
  const resets = () => vice.log().filter((entry) => entry.reset).length;

  for (const context of ["hover", "watch", "clipboard", undefined]) {
    assert.match((await evaluate("reset", context)).body.result, /^\$1015 -> byte \$60/);
  }
  assert.equal((await evaluate("d", "hover")).success, false);
  assert.equal(resets(), 0);

  await evaluate("reset", "repl");
  assert.equal(resets(), 1);
});

test("terminate ends the session, also while VICE is starting", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main });
  await session.request("terminate");
  await session.event("terminated");
  await session.request("disconnect");
  assert.deepEqual(session.events.filter((e) => e.event === "terminated"), []);

  const other = startSession(t);
  await other.request("initialize");
  const launch = other.request("launch", { program: main });
  const { pid } = await waitFor("VICE", () => other.adapter.viceProcess);
  await other.request("terminate");
  await other.event("terminated");
  assert.equal((await launch).success, false);
  await waitFor("the end of VICE", () => !isAlive(pid));
  assert.deepEqual(other.events.filter((e) => e.event !== "output"), []);
});

test("ending the session also stops a VICE that a start script runs", async (t) => {
  const { session, main, project } = setUp(t);
  const pidFile = project.file("vice.pid");
  project.write("wrapper.cjs", `
    const child=require("node:child_process").spawn(process.execPath,[...process.argv.slice(2),"-binarymonitoraddress","ip4://127.0.0.1:0"]);
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)},JSON.stringify([process.pid, child.pid]));
  `);
  fake.state.settings["vice.args"].unshift(project.file("wrapper.cjs"));
  await session.request("initialize");
  const launch = session.request("launch", { program: main });
  const pids = await waitFor("VICE", () => {
    const data = fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8");
    return data && JSON.parse(data);
  });
  await session.request("disconnect");
  await waitFor("launcher and VICE to stop", () => pids.every(pid => !isAlive(pid)));
  assert.equal((await launch).success, false);
});

test("a kept VICE continues without breakpoints", async (t) => {
  const { session, main, vice } = setUp(t, { breakpoints: [10] });
  await session.start("launch", { program: main, keepViceOpen: true });
  await session.event("stopped");
  t.after(() => session.adapter.viceProcess?.kill());
  const vicePid = session.adapter.viceProcess.pid;
  await session.request("disconnect");
  const end = await waitFor("VICE to notice", () => vice.log().find((entry) => entry.closed));
  assert.deepEqual(end, { closed: true, isRunning: true, checkpoints: 0 });
  process.kill(vicePid);
});

test("restart rebuilds, moves breakpoints and reports a failed build", async (t) => {
  const { session, main, project, vice } = setUp(t, { breakpoints: [14] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  const loads = () => vice.log().filter((entry) => entry.load).length;

  const edit = (text) => {
    project.write("main.asm", text);
    fake.openDocument(main, text);
  };
  edit(SOURCE.replace("sei", "lda nope"));
  const failed = await session.request("restart");
  assert.equal(failed.success, false);
  assert.match(failed.message, /build failed.*nope/);
  assert.equal(loads(), 1);
  assert.equal(fake.state.diagnostics.get(main).length, 1);

  edit(SOURCE.replace("sei", "nop; nop"));
  assert.equal((await session.request("restart")).success, true);
  const { reason, breakpoint } = await session.event("breakpoint");
  assert.deepEqual([reason, breakpoint.id], ["changed", session.breakpoints[main][0].id]);
  assert.equal(breakpoint.instructionReference, "0x1010");
  assert.equal(loads(), 2);
  assert.equal((await session.event("stopped")).reason, "entry");
});

test("the disassembly has exactly the requested instructions and usable addresses", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  const disassemble = async (memoryReference, instructionOffset, instructionCount) =>
    (await session.request("disassemble", { memoryReference, instructionOffset, instructionCount }))
      .body.instructions;

  const window = await disassemble("0x1005", -3, 6);
  assert.deepEqual(
    window.map((i) => [i.address, i.instruction, i.line]),
    [
      ["0x1000", "sei", 8],
      ["0x1001", "lda #$80", 9],
      ["0x1003", "ldx #$01", 10],
      ["0x1005", "lda #$03", 4],
      ["0x1007", "sta $d020", 5],
      ["0x100a", "lda #$04", 4],
    ],
  );
  const large = await disassemble("0x1000", -200, 400);
  assert.equal(large.length, 400);
  assert.deepEqual(large.slice(-200, -194).map((i) => i.address), window.map((i) => i.address));
  assert.ok(large.every((i) => BigInt(i.address) >= -1n));

  const top = await disassemble("0xffff", 0, 3);
  assert.deepEqual(top.map((i) => i.address), ["0xffff", "-1", "-1"]);
  assert.equal(top[1].presentationHint, "invalid");
  const bottom = await disassemble("0x0001", -4, 5);
  assert.deepEqual(bottom.map((i) => i.address), ["-1", "-1", "-1", "0x0000", "0x0001"]);
});

test("memory reads cover the whole address space and say what is missing", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  const read = async (args) => (await session.request("readMemory", args)).body;
  const all = await read({ memoryReference: "0x0000", count: 0x10000 });
  const bytes = Buffer.from(all.data, "base64");
  assert.deepEqual([bytes.length, all.unreadableBytes], [0x10000, 0]);
  assert.deepEqual(Array.from(bytes.subarray(0x1000, 0x1003)), [0x78, 0xa9, 0x80]);
  const end = await read({ memoryReference: "0xfffe", count: 8 });
  assert.deepEqual([end.address, end.unreadableBytes], ["0xfffe", 6]);
});

test("symbols and lines work without a symbol file", async (t) => {
  const { session, main, project } = setUp(t, { settings: { emitSymbolFile: false } });
  await session.start("launch", { program: main });
  await session.event("stopped");
  assert.equal((await session.top()).name, "start ($1000)");
  assert.equal(project.exists("build/main.sym"), false);
});

test("attach uses the lines of the first runnable PRG even after a header-only file", async (t) => {
  const source = [
    '.file [name="empty.prg"]',
    '.file [name="game.prg", segments="Code"]',
    ".segment Code [start=$1000]",
    ...SOURCE.split("\n").slice(2),
  ].join("\n");
  const { session, main, vice, project } = setUp(t, { source, settings: { strictKickass: true } });
  await session.start("launch", { program: main, stopOnEntry: false, keepViceOpen: true });
  const port = Number(
    fake.state.output.join("\n").match(/ip4:\/\/127\.0\.0\.1:(\d+)/)[1],
  );
  const pid = session.adapter.viceProcess.pid;
  t.after(() => process.kill(pid));
  await session.request("disconnect");
  await waitFor("VICE to be free", () => vice.log().some((entry) => entry.closed));

  const attached = startSession(t, { [main]: [11] });
  assert.equal((await attached.start("attach", { port, program: main })).success, true);
  assert.equal((await attached.event("stopped")).reason, "pause");
  assert.equal(attached.breakpoints[main][0].instructionReference, "0x1003");
  assert.equal((await attached.request("evaluate", { expression: "loop" })).success, true);
  await attached.request("continue");
  assert.equal((await attached.event("stopped")).reason, "breakpoint");
  assert.equal((await attached.top()).line, 11);
  assert.ok(project.exists("main.asm"));
});

test("a program that writes only named files is debugged with its first PRG", async (t) => {
  const source = [
    ".segmentdef Code [start=$1000]",
    '.file [name="game.prg", segments="Code"]',
    ".segment Code",
    "start:",
    "  nop",
    "  rts",
  ].join("\n");
  const { session, main, vice } = setUp(t, { source, breakpoints: [6] });
  await session.start("launch", { program: main, stopOnEntry: false });
  assert.match(vice.log()[0].load, /game\.prg$/);
  await session.event("stopped");
  assert.equal((await session.top()).line, 6);
});

test("a breakpoint on the entry line does not hide the entry, and stops once", async (t) => {
  const { session, main } = setUp(t, { breakpoints: [8, 14] });
  await session.start("launch", { program: main });
  const { reason, hitBreakpointIds } = await session.event("stopped");
  assert.deepEqual([reason, hitBreakpointIds], ["entry", [session.breakpoints[main][0].id]]);
  await session.request("continue");
  await session.event("stopped");
  assert.equal((await session.top()).line, 14);
});

test("a breakpoint where the program was paused is not skipped", async (t) => {
  // Endlessly at one address, so that a pause always ends there
  const { session, main, vice } = setUp(t, { trace: "1012,1012" });
  const exits = () => vice.log().filter((entry) => entry.exit).length;
  await session.start("launch", { program: main, stopOnEntry: false });
  await session.request("pause");
  await session.event("stopped");
  await session.setBreakpoints(main, [15]);
  const before = exits();
  for (let i = 1; i <= 2; i += 1) {
    await session.request("continue");
    assert.equal((await session.event("stopped")).reason, "breakpoint");
    assert.equal(exits(), before + i); // the first hit, not a later one
  }
});

test("a step is reported when VS Code reads memory at the same time", async (t) => {
  for (const stepTime of [40, 350]) {
    const { session, main } = setUp(t, { viceArgs: ["--step-time", String(stepTime)] });
    await session.start("launch", { program: main });
    await session.event("stopped");
    // Slow enough for the short step to end while the memory is being read
    const { client } = session.adapter;
    const getMemory = client.getMemory.bind(client);
    client.getMemory = async (...args) => {
      await sleep(80);
      return getMemory(...args);
    };
    const [step, memory] = await Promise.all([
      session.request("next"),
      session.request("readMemory", { memoryReference: "0x1000", count: 1 }),
    ]);
    assert.deepEqual([step.success, memory.success], [true, true]);
    assert.equal((await session.event("stopped")).reason, "step");
    assert.equal((await session.top()).line, 9);
    await sleep(50);
    assert.deepEqual(session.events.filter((e) => e.event !== "output"), []);
  }
});

test("a step that the user paused does not stop the program later", async (t) => {
  const { session, main } = setUp(t, { breakpoints: [14], viceArgs: ["--step-time", "400"] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  await session.request("next");
  await session.request("pause");
  assert.equal((await session.event("stopped")).reason, "pause");
  assert.equal((await session.top()).line, 8);
  await session.request("continue");
  assert.equal((await session.event("stopped")).reason, "breakpoint");
  assert.equal((await session.top()).line, 14);
});

test("a stop that VICE ends by itself is not reported", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main, stopOnEntry: false });
  const { client } = session.adapter;
  client.emit("checkpoint", { id: 99, currentlyHit: true, stopWhenHit: true });
  client.emit("stopped", 0x1003);
  client.emit("resumed", 0x1003);
  await sleep(50);
  assert.deepEqual(session.events.filter((e) => ["stopped", "continued"].includes(e.event)), []);
  await session.request("pause");
  assert.equal((await session.event("stopped")).reason, "pause");
});

test("the program stays stopped when a step or continue fails", async (t) => {
  const { session, main, vice } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  const { client } = session.adapter;
  const exits = () => vice.log().filter((entry) => entry.exit).length;
  const before = exits();
  const fail = async () => {
    throw new Error("timed out");
  };
  Object.assign(client, { advanceInstructions: fail, resume: fail });
  assert.equal((await session.request("next")).success, false);
  assert.equal((await session.request("continue")).success, false);
  delete client.advanceInstructions;
  delete client.resume;
  await session.request("readMemory", { memoryReference: "0x1000", count: 1 });
  assert.equal(exits(), before);
  await session.request("next");
  assert.equal((await session.event("stopped")).reason, "step");
  assert.equal((await session.top()).line, 9);
});

test("a request is answered once when the program can't be continued after it", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main, stopOnEntry: false });
  const { client } = session.adapter;
  client.resume = async () => {
    throw new Error("timed out");
  };
  const read = await session.request("readMemory", { memoryReference: "0x1000", count: 1 });
  assert.equal(read.success, true);
  // The harness checks that there is no second answer
  assert.equal((await session.event("stopped")).reason, "pause");
  delete client.resume;
  await session.request("continue");
  await sleep(50);
  assert.deepEqual(session.events.filter((e) => e.event === "stopped"), []);
});

test("a failed reload keeps the lines and breakpoints of the old program", async (t) => {
  const { session, main, project } = setUp(t, { breakpoints: [14] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  const text = SOURCE.replace("sei", "nop; nop");
  project.write("main.asm", text);
  fake.openDocument(main, text);
  const { client } = session.adapter;
  client.autostart = async () => {
    throw new Error("timed out");
  };
  assert.equal((await session.request("restart")).success, false);
  delete client.autostart;
  assert.equal((await session.event("breakpoint")).breakpoint.instructionReference, "0x1010");
  assert.equal((await session.event("breakpoint")).breakpoint.instructionReference, "0x100f");
  await session.request("continue");
  assert.equal((await session.event("stopped")).reason, "breakpoint");
  assert.equal((await session.top()).instructionPointerReference, "0x100f");
});

test("ending the session while it attaches makes no connection later", async (t) => {
  const { session, main } = setUp(t);
  const server = net.createServer();
  const port = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  await new Promise((resolve) => server.close(resolve));
  await session.request("initialize");
  const attach = session.request("attach", { port, program: main });
  await waitFor("the first attempt", () =>
    session.events.some((e) => e.body?.output?.startsWith("Attaching")),
  );
  await session.request("disconnect");

  let connections = 0;
  server.on("connection", () => (connections += 1));
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  t.after(() => server.close());
  assert.equal((await attach).success, false);
  await sleep(300);
  assert.equal(connections, 0);
  assert.equal(session.initializedCount, 0);
});

test("a breakpoint that is being set when the session ends is removed too", async (t) => {
  const { session, main, vice } = setUp(t);
  await session.start("launch", { program: main, keepViceOpen: true });
  await session.event("stopped");
  const { pid } = session.adapter.viceProcess;
  t.after(() => process.kill(pid));
  const { client } = session.adapter;
  const setCheckpoint = client.setCheckpoint.bind(client);
  client.setCheckpoint = async (...args) => {
    const info = await setCheckpoint(...args);
    await sleep(2200); // longer than the adapter waits for other requests
    return info;
  };
  const answer = session.setBreakpoints(main, [9, 10, 14]).catch(() => {});
  await waitFor("the first checkpoint", () => vice.log().some((entry) => entry.set === 0x1001));
  await session.request("disconnect");
  await answer;
  const end = await waitFor("VICE to notice", () => vice.log().find((entry) => entry.closed));
  assert.deepEqual(end, { closed: true, isRunning: true, checkpoints: 0 });
});

test("symbols of a different program are not used", async (t) => {
  const { session, main, project } = setUp(t, { breakpoints: [7, 10] });
  const old = Buffer.concat([Buffer.from([0x00, 0x10]), Buffer.from("78a980a201", "hex")]);
  project.write("old.prg", old);
  await session.start("launch", { program: main, prg: project.file("old.prg") });
  assert.deepEqual(session.breakpoints[main].map((b) => b.verified), [false, false]);
  await session.event("stopped");
  assert.equal((await session.top()).name, "$1000");

  // A symbol file next to the PRG belongs to it
  project.write("old.sym", ".label start=$1001\n");
  const other = startSession(t, { [main]: [7, 10] });
  await other.start("launch", { program: main, prg: project.file("old.prg") });
  assert.deepEqual(
    other.breakpoints[main].map((b) => [b.verified, b.instructionReference]),
    [
      [true, "0x1001"],
      [false, undefined],
    ],
  );
});

test("breakpoints belong to the PRG that runs, not to others at the same address", async (t) => {
  const source = [
    ".segmentdef A [start=$1000]",
    ".segmentdef B [start=$1000]",
    '.file [name="b.prg", segments="B"]',
    '.file [name="a.prg", segments="A"]',
    ".segment A",
    "  nop",
    ".segment B",
    "  inx",
    "  rts",
  ].join("\n");
  const { session, main } = setUp(t, { source, breakpoints: [6, 8], trace: "fd70,1000,1001" });
  await session.start("launch", { program: main, stopOnEntry: false });
  const [inA, inB] = session.breakpoints[main];
  assert.deepEqual([inA.line, inB.line, inB.instructionReference], [8, 8, "0x1000"]);
  await session.event("stopped");
  assert.equal((await session.top()).line, 8);
});

/** What VICE does when a checkpoint ends a step over: it executes one more instruction. */
const emitHitInStep = (client) => {
  client.emit("checkpoint", { id: 99, currentlyHit: true, stopWhenHit: true });
  client.emit("stopped", 0x1015);
};
const emitExtraInstruction = (client) => {
  client.emit("resumed", 0x1015);
  client.emit("stopped", 0x1016);
};
/** Continue or step, and wait until VICE says that the program runs. */
const letRun = (session, command) =>
  Promise.all([once(session.adapter.client, "resumed"), session.request(command)]);
const exitsOf = (vice) => vice.log().filter((entry) => entry.exit).length;
const stopsIn = (session) =>
  session.events.filter((e) => e.event === "stopped").map((e) => e.body.reason);

test("a breakpoint inside a step over is reported, also after a pause", async (t) => {
  for (const hasPause of [false, true]) {
    const { session, main, vice } = setUp(t, { viceArgs: ["--step-time", "5000"] });
    await session.start("launch", { program: main });
    await session.event("stopped");
    await letRun(session, "next");
    if (hasPause) {
      await session.request("pause");
      await session.event("stopped");
      await letRun(session, "continue");
    }
    const before = exitsOf(vice);
    emitHitInStep(session.adapter.client);
    emitExtraInstruction(session.adapter.client);
    await sleep(100);
    assert.deepEqual([stopsIn(session), exitsOf(vice) - before], [["breakpoint"], 0]);
  }
});

test("a breakpoint inside a step over is reported while the registers are read", async (t) => {
  const { session, main, vice } = setUp(t, { viceArgs: ["--step-time", "5000"] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  await letRun(session, "next");
  const before = exitsOf(vice);
  const { client } = session.adapter;
  const getRegisters = client.getRegisters.bind(client);
  client.getRegisters = async (...args) => {
    client.getRegisters = getRegisters;
    emitExtraInstruction(client);
    return getRegisters(...args);
  };
  emitHitInStep(client);
  await sleep(100);
  assert.deepEqual([stopsIn(session), exitsOf(vice) - before], [["breakpoint"], 0]);
});

test("nothing follows the end of the session", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  await letRun(session, "continue");
  const { client } = session.adapter;
  const getRegisters = client.getRegisters.bind(client);
  client.getRegisters = async (...args) => {
    await sleep(50);
    return getRegisters(...args);
  };
  client.emit("checkpoint", { id: 99, currentlyHit: true, stopWhenHit: true });
  client.emit("stopped", 0x1003);
  await sleep(10);
  await session.request("terminate");
  await sleep(100);
  assert.deepEqual([stopsIn(session), session.events.at(-1).event], [[], "terminated"]);
});

test("a launch that ends during its last step does not succeed", async (t) => {
  const { session, main } = setUp(t);
  await session.request("initialize");
  const { client } = session.adapter;
  const getRegisters = client.getRegisters.bind(client);
  let end;
  client.getRegisters = async (...args) => {
    end = session.request("terminate");
    return getRegisters(...args);
  };
  const config = { program: main, stopOnEntry: false, keepViceOpen: true };
  const launch = await session.request("launch", config);
  const vice = session.adapter.viceProcess;
  t.after(() => vice?.kill());
  await end;
  assert.deepEqual([launch.success, session.initializedCount], [false, 0]);
});

test("a breakpoint that could not be removed is removed at the end", async (t) => {
  const { session, main, vice } = setUp(t, { breakpoints: [14] });
  await session.start("launch", { program: main, keepViceOpen: true });
  await session.event("stopped");
  const { pid } = session.adapter.viceProcess;
  t.after(() => process.kill(pid));
  const { client } = session.adapter;
  client.deleteCheckpoint = async () => {
    throw new Error("timed out");
  };
  await assert.rejects(session.setBreakpoints(main, []));
  delete client.deleteCheckpoint;
  await session.request("disconnect");
  const end = await waitFor("VICE to notice", () => vice.log().find((entry) => entry.closed));
  assert.equal(end.checkpoints, 0);
});

test("a failed continue does not make the next one stop at the same place", async (t) => {
  const { session, main } = setUp(t, { breakpoints: [9, 14] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  await session.request("next");
  await session.event("stopped");
  const { client } = session.adapter;
  client.resume = async () => {
    throw new Error("timed out");
  };
  assert.equal((await session.request("continue")).success, false);
  delete client.resume;
  await session.request("continue");
  await session.event("stopped");
  assert.equal((await session.top()).line, 14);
});

test("a failed reload still stops at the entry", async (t) => {
  const { session, main } = setUp(t, { trace: [...Array(100).fill("fd70"), "1000"].join() });
  await session.start("launch", { program: main });
  const { client } = session.adapter;
  client.autostart = async () => {
    throw new Error("timed out");
  };
  assert.equal((await session.request("restart")).success, false);
  assert.equal((await session.event("stopped")).reason, "entry");
});

test("only one command continues the program after a read", async (t) => {
  const { session, main, vice } = setUp(t, { breakpoints: [9, 14] });
  await session.start("launch", { program: main });
  await session.event("stopped");
  await session.request("next"); // ends on a breakpoint, which VICE will still report
  await session.event("stopped");
  const { client } = session.adapter;
  const getMemory = client.getMemory.bind(client);
  const before = exitsOf(vice);
  let duringRead;
  client.getMemory = async (...args) => {
    await sleep(50);
    if (args[0] === 0x1000) duringRead = exitsOf(vice) - before;
    return getMemory(...args);
  };
  await Promise.all([
    session.request("continue"),
    session.request("readMemory", { memoryReference: "0x1000", count: 1 }),
  ]);
  await session.event("stopped");
  assert.equal((await session.top()).line, 14);
  // One only makes VICE report the breakpoint; the one that continues waits for the read
  assert.deepEqual([duringRead, exitsOf(vice) - before], [1, 2]);
});

test("outputs with the same bytes keep their own lines, and other symbols are no entry", async (t) => {
  const source = [
    ".segmentdef A [start=$1000]",
    ".segmentdef B [start=$1000]",
    ".segmentdef Other [start=$2000]",
    '.file [name="a/game.prg", segments="A"]',
    '.file [name="b/game.prg", segments="B"]',
    '.file [name="other.prg", segments="Other"]',
    ".segment A",
    "  nop",
    ".segment B",
    "  nop",
    ".segment Other",
    "start:",
    "  rts",
  ].join("\n");
  const { session, main, project } = setUp(t, { source, trace: "fd70,1000" });
  const game = Buffer.from([0x00, 0x10, 0xea]);
  project.write("build/a/game.prg", game);
  project.write("build/b/game.prg", game);
  await session.start("launch", { program: main, prg: project.file("build/b/game.prg") });
  assert.equal((await session.event("stopped")).reason, "entry");
  const { line, instructionPointerReference } = await session.top();
  assert.deepEqual([line, instructionPointerReference], [10, "0x1000"]);
});

const SCOPED = [
  "BasicUpstart2(start)", // 1
  "* = $1000", // 2
  "start: {", // 3
  "  nop", // 4        $1000
  "loop: jmp loop", // 5 $1001
  "}", // 6
  "other: {", // 7
  "loop: jmp loop", // 8 $1004
  "only: rts", // 9     $1007
  "}", // 10
  "{", // 11
  "other: rts", // 12   $1008
  "}", // 13
].join("\n");

test("a name means what it does where the program stopped", async (t) => {
  const { session, main } = setUp(t, { source: SCOPED, trace: "fd70,1000,1001,1004,1008" });
  await session.start("launch", { program: main });
  await session.event("stopped");
  const evaluate = async (expression, context = "hover") => {
    const { success, body, message } = await session.request("evaluate", { expression, context });
    return success ? body.result : message;
  };
  assert.match(await evaluate("loop"), /^start\.loop: \$1001 -> byte \$4c/);
  assert.match(await evaluate("other.loop"), /^\$1004 -> /);
  assert.match(await evaluate("only"), /^other\.only: \$1007/, "there is only one");
  assert.match(await evaluate("word(loop)"), /\$014c/);
  await session.request("next"); // $1001
  await session.event("stopped");
  await session.request("next"); // $1004
  await session.event("stopped");
  assert.match(await evaluate("loop"), /^other\.loop: \$1004/);
  await session.request("next"); // $1008, in the block without a name
  await session.event("stopped");
  assert.match(await evaluate("other"), /'other' is not known, because it is local/);
  assert.match(await evaluate("loop"), /several 'loop': other\.loop, start\.loop/);

  const { body } = await session.request("setFunctionBreakpoints", {
    breakpoints: [{ name: "loop" }, { name: "other.loop" }, { name: "only" }],
  });
  assert.deepEqual(
    body.breakpoints.map((b) => [b.verified, b.instructionReference]),
    [
      [false, undefined],
      [true, "0x1004"],
      [true, "0x1007"],
    ],
  );
  assert.match(body.breakpoints[0].message, /several 'loop'/);
});

test("commands work at the end of memory", async (t) => {
  const { session, main } = setUp(t);
  await session.start("launch", { program: main });
  await session.event("stopped");
  for (const expression of ["m $fff8 32", "d $fffe 8", "$ffff", "word($ffff)", "*$ffff"]) {
    const { success, message } = await session.request("evaluate", { expression, context: "repl" });
    assert.equal(success, true, `${expression}: ${message}`);
  }
});

test("all symbols are listed, in groups if there are many", async (t) => {
  const labels = Array.from({ length: 250 }, (_, i) => `label${i}: nop`);
  const alias = ".label sameAddress = start";
  const { session, main } = setUp(t, {
    source: `${SOURCE}\n${alias}\n* = $2000\n${labels.join("\n")}\n`,
  });
  await session.start("launch", { program: main });
  await session.event("stopped");
  const { scopes } = (await session.request("scopes", { frameId: 1 })).body;
  const { variablesReference } = scopes.find(({ name }) => /symbol/i.test(name));
  const list = async (ref) =>
    (await session.request("variables", { variablesReference: ref })).body.variables;
  const groups = await list(variablesReference);
  assert.equal(groups.length, 3);
  const all = (await Promise.all(groups.map((g) => list(g.variablesReference)))).flat();
  const names = all.map(({ name }) => name);
  assert.equal(new Set(names).size, names.length);
  ["label0", "label249", "start", "sameAddress"].forEach((name) => assert.ok(names.includes(name)));
});

test("VICE conditions, raster ranges, persistent RAM and data breakpoints", async (t) => {
  const { session, main, vice } = setUp(t,{ settings:{"vice.memoryWatches":["loop","$d020","loop[3]"]} });
  await session.start("launch",{program:main});
  await session.event("stopped");
  const { scopes } = (await session.request("scopes")).body;
  for (const [prefix,count] of [["Memory Watches",5],["SID Registers",29],["CIA Registers",32],["VIC-II Registers",47]]) {
    const {variablesReference} = scopes.find(s=>s.name.startsWith(prefix));
    const variables=(await session.request("variables",{variablesReference})).body.variables;
    assert.equal(variables.length,count);
    if(prefix!=="Memory Watches")assert.match(variables[0].value,/55/);
  }
  const { dataId } = (await session.request("dataBreakpointInfo",{name:"$d020 Border"})).body;
  assert.equal((await session.request("setDataBreakpoints",{breakpoints:[{dataId,accessType:"readWrite"}]})).body.breakpoints[0].verified,true);
  await session.request("setFunctionBreakpoints",{breakpoints:[{name:"raster:123"},{name:"write:$dc04"}]});
  await session.request("setBreakpoints",{source:{path:main},breakpoints:[{line:10,condition:"A == $01"}]});
  const events=vice.log();
  assert.ok(events.some(e=>e.op===2 && e.start===0xdc04));
  const info=(await session.request("dropkick.trace",{action:"history"})).body;
 assert.deepEqual(info.trace,[]);assert.equal(info.build.entry,main);assert.ok(info.build.emissions.length);
  assert.ok(events.some(e=>e.op===3 && e.start===0xd020));
  assert.ok(events.some(e=>e.op===4 && e.start===0 && e.end===65535));
  assert.ok(events.some(e=>/^RL == \$007b$/i.test(e.condition)));
  assert.ok(events.some(e=>e.condition==="A == $01"));
});

test("logpoints and skipped hits continue to the next matching stop", async t=>{
  const {session,main}=setUp(t,{trace:"fd70,1000,1001,1003,1001,1003,1005"});
  await session.start("launch",{program:main});
  await session.event("stopped");
  const result=await session.request("setBreakpoints",{source:{path:main},breakpoints:[
    {line:9,logMessage:"run {hit} at {pc}"},{line:10,hitCondition:"2"},{line:11,hitCondition:"0"}
  ]});
  assert.equal(result.body.breakpoints[2].verified,false);
  await session.request("continue");
  assert.deepEqual((await session.event("stopped")).hitBreakpointIds,[result.body.breakpoints[1].id]);
  assert.ok(session.events.some(e=>/run 2 at \$1001/.test(e.body?.output)));
});

test("patch paused source, undo, and edit a symbolic watch",async t=>{
 const {session,main}=setUp(t,{settings:{"vice.memoryWatches":["loop"]}});
 await session.start("launch",{program:main});await session.event("stopped");
 const read=async n=>Buffer.from((await session.request("readMemory",{memoryReference:"0x"+n.toString(16),count:1})).body.data,"base64")[0];
 assert.equal(await read(0x1004),1);
 fake.editDocument(main,SOURCE.replace("ldx #1","ldx #7"));
 assert.equal((await session.request("dropkick.patch")).body.count,1);
 assert.equal(await read(0x1004),7);
 await session.request("dropkick.patch",{undo:true});
 assert.equal(await read(0x1004),1);
 const {variablesReference}=(await session.request("scopes")).body.scopes.find(s=>s.name==="Memory Watches");
 const {name}=(await session.request("variables",{variablesReference})).body.variables[0];
 await session.request("setVariable",{variablesReference,name,value:"$ea"});
 assert.equal(await read(0x100f),234);
});

test("debug launch refuses occupied ports",async t=>{
 const server=net.createServer(()=>assert.fail("should not attach"));
 server.listen(0,"127.0.0.1");await once(server,"listening");
 t.after(()=>server.close());
 const first=setUp(t);
 assert.equal((await first.session.start("launch",{program:first.main,port:server.address().port})).success,false);
});
test("NTSC raster stops end at line 262",async t=>{
 const {session,main}=setUp(t,{viceArgs:["-ntsc"]});
 await session.start("launch",{program:main});await session.event("stopped");
 const result=await session.request("setFunctionBreakpoints",{breakpoints:[{name:"raster:263"}]});
 assert.equal(result.body.breakpoints[0].verified,false);
});

test("unsupported CPU history retains the watchpoint without inventing a writer", async () => {
  const {historyRows,explainHit} = await import("../dist/test-lib/host.mjs");
  assert.throws(() => historyRows(Buffer.of(1,0,0,0,47)), /Invalid/);
  const point = {address:0xd020,operation:2,isExec:false,last:0};
  const client = {getMemory: async () => Buffer.of(6),sendCommand: async () => { throw Error("Unsupported"); }};
  const detail = await explainHit(client,point,0x1003,new Map(),() => assert.fail());
  assert.equal(detail,"Write breakpoint at $d020 · last seen $00 → now $06");
});
