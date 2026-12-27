import { ViceBinaryMonitorClient } from "../dist/test-lib/viceBinaryMonitor.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";
const vice = process.env.DROPKICK_VICE;
if (!vice) throw Error("Set DROPKICK_VICE to x64sc");
const server = createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
server.close();
await once(server, "close");
const p = spawn(
  vice,
  [
    "-default",
    process.env.DROPKICK_NTSC ? "-ntsc" : "-pal",
    "-console",
    "+sound",
    "-warp",
    "-binarymonitor",
    "-binarymonitoraddress",
    "ip4://127.0.0.1:" + port,
  ],
  { stdio: "inherit" },
);
const client = new ViceBinaryMonitorClient();
try {
  await once(p, "spawn");
  await client.connect("127.0.0.1", port, 40);
 assert.equal(await client.videoStandard(),!!process.env.DROPKICK_NTSC);
  const { inspectMachine } = await import("../dist/test-lib/host.mjs");
  const machine = await inspectMachine(client);
  const { screen } = await import("../dist/test-lib/host.mjs");
  const display = await screen(client);
  assert.equal(display.hash.length, 64);
  console.log("PASS display", display.width, display.height);
  assert.equal(machine.frame.pixels.length, 64000);
  assert.equal(machine.sections.Sprites.length, 8);
  assert.ok(machine.sections.CIA.some((s) => s.includes("ports")));
  console.log(machine.info);

  const { DebugHistory, summarize } = await import("../dist/test-lib/host.mjs");
  const history = new DebugHistory(client);
  const names = await client.getAvailableRegisters();
  const id = names.find((n) => n.name === "PC").id;
  await client.setMemory(4096, Uint8Array.of(169, 42, 141, 0, 192, 234, 234));
  await client.setMemory(0xc000, Uint8Array.of(0));
  await client.setRegister(id, 4096);
  try {
    const { patchRam } = await import("../dist/test-lib/host.mjs");
    const old = Uint8Array.of(0, 16, 169, 42, 141, 0, 192, 234, 234),
      next = old.slice();
    next[7] = 24;
    await assert.rejects(
      patchRam(client, old, next, 4096, async () => {
        throw Error("abort");
      }),
      /abort/,
    );
    assert.equal(await patchRam(client, old, next, 4096, async () => {}), 1);
    await patchRam(client, next, old, 4096, async () => {});
    assert.equal((await client.getRegisters()).get(id), 4096);
    console.log("PASS paused patch and rollback");
    await history.run("compare", 1, false);
    await history.run("record", 1, false);
    assert.equal((await client.getRegisters()).get(id), 4098);
    await history.run("back", 1, false);
    assert.equal((await client.getRegisters()).get(id), 4096);
    const { trace, fingerprint } = await history.run(
      "profile",
      3,
      false,
      "fixture",
      !!process.env.DROPKICK_NTSC,
    );
    assert.equal(fingerprint.length, 64);
    assert.ok(Number.isInteger(trace[0][7]));
    const profile = summarize(trace);
    console.log("PROFILE", JSON.stringify(profile));
    assert.equal(profile.total, 8);
    const changes = await history.run("compare", 1, false);
    assert.ok(changes.changes.some((v) => v.includes("$C000")));
    console.log("PASS snapshot, trace, restore, RAM diff");
    const ntsc = !!process.env.DROPKICK_NTSC;
    await history.navigate("bookmark", "end", [], ntsc);
    await client.setRegister(id, 4096);
    await client.setMemory(0xc000, Uint8Array.of(0));
    await history.navigate("bookmark","start",[],ntsc);
 const live=await history.run("profile",3,false,"fixture",ntsc,undefined,2);
 const {frameRows}=await import("../dist/test-lib/host.mjs");
 assert.equal(frameRows(live.trace,ntsc).reduce((s,r)=>s+r.cycles,0),8);
 const {test}=await history.navigate("fixture","start",[0xc000,1],ntsc);
 assert.equal(test.initialMemory[0xc000],0);assert.equal(test.snapshots[0].bytes[0],42);
 console.log("PASS bookmark test and frame totals");
    await history.navigate("lastWrite", "", [0xc000], ntsc);
    assert.equal((await client.getRegisters()).get(id), 4098);
    assert.equal((await client.getMemory(0xc000, 0xc000))[0], 0);
    assert.ok((await history.navigate("diff", "end", [], ntsc)).changes.length > 0);
    await history.navigate("restore", "end", [], ntsc);
    assert.equal((await client.getMemory(0xc000, 0xc000))[0], 42);
    console.log("PASS replay to store and bookmark restoration");
  } finally {
    history.dispose();
  }
} finally {
  if (client.isConnected()) await client.quit();
  client.disconnect();
  if (p.exitCode === null) p.kill();
}
