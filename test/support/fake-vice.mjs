#!/usr/bin/env node
// Stands in for `x64sc -binarymonitor`. Instead of running a program it visits the addresses of
// `--trace`, over and over. Like VICE 3.10, it stops for every monitor command, reports that in
// the same way as a breakpoint, and stays stopped until it is told to continue. After a step onto a
// checkpoint it first reports that checkpoint, before it executes anything; after other stops it
// does not. A step that a command interrupts still ends later.
import fs from "node:fs";
import net from "node:net";

const args = process.argv.slice(2);
const option = (name) => args[args.lastIndexOf(name) + 1];
const port = Number(option("-binarymonitoraddress").split(":").pop());
const trace = option("--trace").split(",").map((a) => Number.parseInt(a, 16));
const logFile = option("--log");
const stepTime = args.includes("--step-time") ? Number(option("--step-time")) : 0;

const ASYNC = 0xffffffff;
const INVALID_PARAMETER = 0x81;
const memory = Buffer.alloc(0x10000);
const checkpoints = new Map();
let nextCheckpoint = 1;
let position = 0;
let isRunning = true;
/** A step is going on. It takes `stepTime`, and goes on after other commands. */
let isStepping = false;
/** The last thing that happened was a step, which does not report the checkpoints it ends on */
let endedStep = false;
let timer;
let socket;

const log = (entry) => fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
const loadPrg = (file) => {
  const prg = fs.readFileSync(file);
  prg.copy(memory, prg.readUInt16LE(0), 2);
  position = 0;
  isStepping = false;
  endedStep = false;
  log({ load: file });
};
loadPrg(option("-autostart"));

function send(type, requestId, body = Buffer.alloc(0), error = 0) {
  const header = Buffer.from([2, 2, 0, 0, 0, 0, type, error, 0, 0, 0, 0]);
  header.writeUInt32LE(body.length, 2);
  header.writeUInt32LE(requestId, 8);
  socket?.write(Buffer.concat([header, body]));
}
const word = (n) => Buffer.from([n & 0xff, n >> 8]);
const sendPc = (type) => send(type, ASYNC, word(trace[position]));
const checkpointInfo = (cp, isHit) => {
  const body = Buffer.alloc(23);
  body.writeUInt32LE(cp.id, 0);
  body[4] = isHit ? 1 : 0;
  body.writeUInt16LE(cp.address, 5);
  body.writeUInt16LE(cp.address, 7);
  body.set([1, 1, 4, cp.temporary ? 1 : 0], 9);
  return body;
};

function stop() {
  clearTimeout(timer);
  isRunning = false;
  sendPc(0x62);
}
/** Stop at the checkpoints of the current address, if there are any. */
function reportCheckpoints() {
  const hits = Array.from(checkpoints.values()).filter((cp) => cp.address === trace[position]);
  hits.forEach((hit) => {
    if (hit.temporary) checkpoints.delete(hit.id);
    send(0x11, ASYNC, checkpointInfo(hit, true));
  });
  if (hits.length > 0) stop();
  return hits.length > 0;
}
function advance() {
  position = (position + 1) % trace.length;
}
function endStep() {
  isStepping = false;
  advance();
  endedStep = true;
  stop();
}
function run() {
  isRunning = true;
  if (endedStep) {
    endedStep = false;
    if (reportCheckpoints()) return;
  }
  const go = () => {
    advance();
    if (!reportCheckpoints()) timer = setTimeout(go, 5);
  };
  timer = isStepping ? setTimeout(endStep, stepTime) : setTimeout(go, 5);
}

const handlers = {
  0x51: id=>send(0x51,id,Buffer.from([1,4,args.includes("-ntsc")?2:1,0,0,0])),
  0x82: id=>send(0x82,id,Buffer.from([2,0,6,1,0,3,114,97,109,5,2,0,2,105,111])),
  0x02: (id,body)=>{body.copy(memory,body.readUInt16LE(1),8);send(0x02,id)},
  0x01: (id, body) => {
    const [start, end] = [body.readUInt16LE(1), body.readUInt16LE(3)];
    if (start > end) {
      send(0x00, id, undefined, INVALID_PARAMETER);
      return;
    }
    const data = body.readUInt16LE(6)===2?Buffer.alloc(end-start+1,0x55):memory.subarray(start, end + 1);
    send(0x01, id, Buffer.concat([word(data.length), data]));
  },
  0x22: (id, body) => {
    log({ condition: body.subarray(5, 5+body[4]).toString(), checkpoint:body.readUInt32LE(0) });
    send(0x22, id);
  },
  0x12: (id, body) => {
    if (body[6] !== 4 || body.readUInt16LE(2) !== body.readUInt16LE(0)) {
      log({ op:body[6], start:body.readUInt16LE(0), end:body.readUInt16LE(2) });
    }
    const cp = { id: nextCheckpoint++, address: body.readUInt16LE(0), temporary: body[7] === 1 };
    checkpoints.set(cp.id, cp);
    log({ set: cp.address });
    send(0x11, id, checkpointInfo(cp, false));
  },
  0x13: (id, body) => {
    log({ delete: checkpoints.get(body.readUInt32LE(0))?.address });
    checkpoints.delete(body.readUInt32LE(0));
    send(0x13, id);
  },
  0x31: (id) => send(0x31, id, Buffer.from([1, 0, 3, 3, ...word(trace[position])])),
  0x71: (id) => {
    send(0x71, id);
    sendPc(0x63);
    isStepping = true;
    run();
  },
  0x83: (id) => send(0x83, id, Buffer.from([1, 0, 5, 3, 16, 2, 0x50, 0x43])),
  0xaa: (id) => {
    log({ exit: true });
    send(0xaa, id);
    sendPc(0x63);
    run();
  },
  0xbb: () => process.exit(),
  0xcc: (id) => {
    log({ reset: true });
    send(0xcc, id);
  },
  0xdd: (id, body) => {
    loadPrg(body.subarray(4).toString());
    send(0xdd, id);
  },
};

net
  .createServer((connection) => {
    socket = connection;
    let received = Buffer.alloc(0);
    socket.on("error", () => {}); // a reset, which `close` follows
    socket.on("close", () => log({ closed: true, isRunning, checkpoints: checkpoints.size }));
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      while (received.length >= 11 && received.length >= 11 + received.readUInt32LE(2)) {
        const end = 11 + received.readUInt32LE(2);
        const [id, command, body] = [received.readUInt32LE(6), received[10], received.subarray(11, end)];
        received = received.subarray(end);
        if (isRunning) stop();
        handlers[command](id, body);
      }
    });
  })
  .listen(port, "127.0.0.1");
