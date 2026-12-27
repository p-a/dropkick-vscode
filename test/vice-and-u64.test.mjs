import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { deployPrgToU64, normalizeU64BaseUrl, resetU64 } from "../dist/test-lib/ultimate64.mjs";
import {
  CpuOp,
  ViceBinaryMonitorClient,
  ViceCmd,
  ViceResp,
} from "../dist/test-lib/viceBinaryMonitor.mjs";

function buildViceResponse(respType, errorCode, reqId, body = Buffer.alloc(0)) {
  const hdr = Buffer.alloc(12);
  hdr[0] = 0x02;
  hdr[1] = 0x02;
  hdr.writeUInt32LE(body.length, 2);
  hdr[6] = respType;
  hdr[7] = errorCode;
  hdr.writeUInt32LE(reqId >>> 0, 8);
  return Buffer.concat([hdr, body]);
}

test("ViceBinaryMonitorClient speaks v2 framing, registers, memory, checkpoints, autostart, and async events", async () => {
  const received = [];

  const server = net.createServer((socket) => {
    let rx = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 11) {
        const bodyLen = rx.readUInt32LE(2);
        if (rx.length < 11 + bodyLen) break;
        const reqId = rx.readUInt32LE(6);
        const cmd = rx[10];
        const body = rx.subarray(11, 11 + bodyLen);
        rx = rx.subarray(11 + bodyLen);
        received.push({ cmd, body: Buffer.from(body) });

        if (cmd === ViceCmd.RegistersAvailable) {
          // 2 registers: PC (id=3, 16-bit), A (id=0, 8-bit)
          const item1 = Buffer.from([5, 3, 16, 2, ...Buffer.from("PC")]);
          const item2 = Buffer.from([4, 0, 8, 1, ...Buffer.from("A")]);
          const count = Buffer.alloc(2);
          count.writeUInt16LE(2, 0);
          socket.write(
            buildViceResponse(ViceResp.RegistersAvailable, 0, reqId, Buffer.concat([count, item1, item2])),
          );
        } else if (cmd === ViceCmd.RegistersGet) {
          const buf = Buffer.alloc(2 + 4 + 4);
          buf.writeUInt16LE(2, 0);
          buf[2] = 3;
          buf[3] = 3;
          buf.writeUInt16LE(0x1000, 4);
          buf[6] = 3;
          buf[7] = 0;
          buf.writeUInt16LE(0x42, 8);
          socket.write(buildViceResponse(ViceResp.Registers, 0, reqId, buf));
        } else if (cmd === ViceCmd.MemoryGet) {
          const payload = Buffer.from([0x04, 0x00, 0xa9, 0x01, 0x8d, 0x20]);
          socket.write(buildViceResponse(ViceResp.MemoryGet, 0, reqId, payload));
        } else if (cmd === ViceCmd.CheckpointSet) {
          const cpBody = Buffer.alloc(23);
          cpBody.writeUInt32LE(7, 0); // id = 7
          cpBody[4] = 0;
          cpBody.writeUInt16LE(body.readUInt16LE(0), 5);
          cpBody.writeUInt16LE(body.readUInt16LE(2), 7);
          cpBody[9] = 1;
          cpBody[10] = 1;
          cpBody[11] = CpuOp.Exec;
          socket.write(buildViceResponse(ViceResp.CheckpointInfo, 0, reqId, cpBody));
        } else if (cmd === ViceCmd.Autostart) {
          socket.write(buildViceResponse(ViceResp.Autostart, 0, reqId));
        } else if (cmd === ViceCmd.Exit) {
          socket.write(buildViceResponse(ViceResp.Exit, 0, reqId));
          // Follow with async Stopped event at $1004 split across 2 TCP writes
          const stopBody = Buffer.alloc(2);
          stopBody.writeUInt16LE(0x1004, 0);
          const asyncFrame = buildViceResponse(ViceResp.Stopped, 0, 0xffffffff, stopBody);
          socket.write(asyncFrame.subarray(0, 7));
          setTimeout(() => socket.write(asyncFrame.subarray(7)), 10);
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const client = new ViceBinaryMonitorClient();
  try {
    await client.connect("127.0.0.1", port, 3, 50);

    const meta = await client.getAvailableRegisters(0);
    assert.deepEqual(meta, [
      { id: 3, bits: 16, name: "PC" },
      { id: 0, bits: 8, name: "A" },
    ]);

    const regs = await client.getRegisters(0);
    assert.equal(regs.get(3), 0x1000);
    assert.equal(regs.get(0), 0x42);

    const mem = await client.getMemory(0x1000, 0x1003);
    assert.deepEqual(Array.from(mem), [0xa9, 0x01, 0x8d, 0x20]);

    const cp = await client.setCheckpoint(0x1004, 0x1004);
    assert.equal(cp.id, 7);
    assert.equal(cp.startAddress, 0x1004);

    await client.autostart("/tmp/demo.prg", true, 0);
    const autoCmd = received.find((r) => r.cmd === ViceCmd.Autostart);
    assert.equal(autoCmd.body[0], 1);
    assert.equal(autoCmd.body.subarray(4).toString("utf8"), "/tmp/demo.prg");

    const stoppedPc = await new Promise((resolve) => {
      client.once("stopped", resolve);
      void client.resume();
    });
    assert.equal(stoppedPc, 0x1004);
  } finally {
    client.disconnect();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Ultimate 64 REST client sends run_prg, load_prg, reset, and X-Password header", async () => {
  assert.equal(normalizeU64BaseUrl("192.168.1.64"), "http://192.168.1.64");
  assert.equal(normalizeU64BaseUrl("http://192.168.1.64:8080/"), "http://192.168.1.64:8080");
  assert.throws(() => normalizeU64BaseUrl("192.168.1.64/bad"));

  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({
        method: req.method,
        url: req.url,
        password: req.headers["x-password"],
        contentType: req.headers["content-type"],
        bodyLen: body.length,
      });

      if (req.headers["x-password"] !== "secret") {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      res.writeHead(200);
      res.end("OK");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const host = `127.0.0.1:${port}`;
  const prg = new Uint8Array([0x01, 0x08, 0x60]);

  try {
    await assert.rejects(
      () => deployPrgToU64({ host, prg, mode: "run" }),
      /403 Forbidden.*Set Ultimate 64 Password/,
    );

    const runRes = await deployPrgToU64({ host, prg, mode: "run", password: "secret" });
    assert.equal(runRes.status, 200);

    const loadRes = await deployPrgToU64({ host, prg, mode: "load", password: "secret" });
    assert.equal(loadRes.status, 200);

    const resetRes = await resetU64({ host, password: "secret" });
    assert.equal(resetRes.status, 200);

    assert.equal(requests[1].method, "POST");
    assert.equal(requests[1].url, "/v1/runners:run_prg");
    assert.equal(requests[1].password, "secret");
    assert.equal(requests[1].contentType, "application/octet-stream");
    assert.equal(requests[1].bodyLen, 3);

    assert.equal(requests[2].url, "/v1/runners:load_prg");
    assert.equal(requests[3].method, "PUT");
    assert.equal(requests[3].url, "/v1/machine:reset");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Ultimate 64 errors say why the device could not be reached", async () => {
  const prg = new Uint8Array([0x01, 0x08, 0x60]);
  const server = http.createServer(() => {}); // never answers
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      () => deployPrgToU64({ host, prg, mode: "run", timeoutMs: 100 }),
      /Could not reach Ultimate 64 \(http:\/\/127\.0\.0\.1:\d+\): no answer within 100 ms/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await assert.rejects(() => resetU64({ host }), /Could not reach Ultimate 64 .*ECONNREFUSED/);
});

test("disconnect ends a connection attempt that gets no answer", async () => {
  const { createConnection } = net;
  const sockets = [];
  net.createConnection = () => {
    sockets.push(new net.Socket());
    return sockets.at(-1);
  };
  syncBuiltinESMExports();
  try {
    const client = new ViceBinaryMonitorClient();
    const attempt = client.connect("127.0.0.1", 1);
    client.disconnect();
    await assert.rejects(attempt, /Disconnected/);
    assert.deepEqual(sockets.map((socket) => socket.destroyed), [true]);
  } finally {
    net.createConnection = createConnection;
    syncBuiltinESMExports();
  }
});

test("late checkpoint replies are deleted and JAM reports PC",async()=>{
 const client=new ViceBinaryMonitorClient();
 client.connected=true;
 client.socket={write(){}};
 const removed=[];
 client.deleteCheckpoint=async id=>removed.push(id);
 await assert.rejects(client.sendCommand(ViceCmd.CheckpointSet,Buffer.alloc(9),1),/timed out/);
 client.handleData(buildViceResponse(0x11,0,1,Buffer.from([42,0,0,0])));
 assert.deepEqual(removed,[42]);
 let jam;
 client.on("jam",pc=>jam=pc);
 client.handleData(buildViceResponse(0x61,0,0xffffffff,Buffer.from([0,16])));
 assert.equal(jam,4096);
});
