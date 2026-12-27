import { deployPrgToU64, resetU64 } from "./ultimate64";
import { screen } from "./regression";
import { background } from "./jobs";
import { killVice, OWN_PROCESS_GROUP, initialRegisters, injectPrg, synchronize } from "./viceProcess";
import { access, indirectPointer, writtenValue } from "./disasm6502";
import { spawn } from "node:child_process";
import { createServer, AddressInfo } from "node:net";
import { once } from "node:events";
import { ViceBinaryMonitorClient } from "./viceBinaryMonitor";
import { hex } from "./hardware";
import { analysis } from "./symbolIndex";
import { geometry, TraceStep, MachineState, Video } from "./machineState";
export type { TraceStep } from "./machineState";
export type Request = {
  ntsc?:Video;
  screenshot?: boolean;
  signal?: AbortSignal;
  prg: number[];
  start: number;
  stop: number;
  initial: Record<string, number>;
  memory: [number, number][];
  timeout: number;
  limit: number;
  observe: number[];
  trace: boolean;
};
export type Run = MachineState;
type Capability = "flatRam" | "trace" | "cycles" | "writes" | "hardware" | "deploy" | "reset";
interface Target {
  name: string;
  capabilities: readonly Capability[];
}
export interface Emulator extends Target {
  run(req: Request): Promise<Run>;
}
export const ultimate64 = {
  name: "Ultimate 64",
  capabilities: ["hardware", "deploy", "reset"],
  deploy: deployPrgToU64,
  reset: resetU64,
} satisfies Target & { deploy: typeof deployPrgToU64; reset: typeof resetU64 };
export const headless: Emulator = {
  name: "6510",
  capabilities: ["flatRam", "trace", "cycles", "writes"],
  async run(req) {
    const { signal, ...input } = req;
    const query = { op: "execution", input };
    const result = signal ? await background<Run>(query, signal) : (analysis().analysis(query) as Run);
    if (result.error) throw Error(result.error);
    return { ...result, capabilities: headless.capabilities };
  },
};
export function viceBackend(vice: string): Emulator {
  return {
    name: "VICE",
    capabilities: ["hardware", "trace", "cycles"],
    run: async (req) => ({ ...(await runVice(vice, req)), capabilities: ["hardware", "trace", "cycles"] }),
  };
}
export function registers(client: ViceBinaryMonitorClient) {
  return client.getAvailableRegisters().then((names) => async () => {
    const values = await client.getRegisters();
    return Object.fromEntries(names.map((n) => [n.name.toUpperCase(), values.get(n.id)!])) as Record<
      string,
      number
    >;
  });
}
export async function memoryAccess(client: ViceBinaryMonitorClient, bytes: Uint8Array, before: Record<string, number>) {
  const { X, Y } = before;
  const ptr = indirectPointer(bytes, X);
  const base =
    ptr === null
      ? undefined
      : (await client.getMemory(ptr, ptr))[0] +
        256 * (await client.getMemory((ptr + 1) & 255, (ptr + 1) & 255))[0];
  let addr = access(bytes, X, Y, base);
  const operand = base ?? bytes[1] + 256 * bytes[2];
  const store =
    addr === null
      ? null
      : await writtenValue(bytes[0], before, async () => (await client.getMemory(addr!, addr!))[0], operand);
  if (
    addr !== null &&
    store !== null &&
    [0x93, 0x9b, 0x9c, 0x9e, 0x9f].includes(bytes[0]) &&
    addr >> 8 !== operand >> 8
  )
    addr = (store << 8) | (addr & 255);
  return { addr, store };
}

export async function step(
  client: ViceBinaryMonitorClient,
  before: Record<string, number>,
  read: () => Promise<Record<string, number>>,
  ntsc:Video = false,
) {
  const { PC, A, X, Y, SP, LIN, CYC } = before;
  const bytes = await client.getMemory(PC, Math.min(65535, PC + 2));
  const { addr, store } = await memoryAccess(client, bytes, before);
  const signal = AbortSignal.timeout(5000);
  await Promise.all([once(client, "stopped", { signal }), client.advanceInstructions(false, 1)]);
  const after = await read();
  const { lines, width } = geometry(ntsc);
  const frame = lines * width;
  const cost = ((after.LIN - LIN) * width + after.CYC - CYC + frame) % frame;
  if (!Number.isFinite(cost) || cost <= 0 || cost > 500) throw Error("Invalid raster delta");
  const trace: TraceStep = [
    PC,
    cost,
    [A, X, Y, SP],
    addr,
    store,
    bytes[0],
    LIN,
    CYC,
    ((SP - after.SP) & 255) === 3 && bytes[0] !== 0,
    before.FL ?? before.P,
  ];
  return { after, trace };
}
async function runVice(vice: string, req: Request): Promise<Run> {
  const { start, stop } = req;
  const bytes = Uint8Array.from(req.prg);
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  server.close();
  await once(server, "close");
  req.signal?.throwIfAborted();
  const child = spawn(
    vice,
    [
      "-default",
      req.ntsc==="ntscold"?"-ntscold":req.ntsc==="paln"?"-paln":req.ntsc ? "-ntsc" : "-pal",
      "-console",
      "+sound",
      "-warp",
      "-binarymonitor",
      "-binarymonitoraddress",
      "ip4://127.0.0.1:" + port,
    ],
    { stdio: "ignore", detached: OWN_PROCESS_GROUP },
  );
  const client = new ViceBinaryMonitorClient();
  // Let the finally block stop the entire tree before the launcher exits on Windows.
  let abort: () => void = () => {};
  const failure = new Promise<never>((_, reject) => {
    abort = () => reject(req.signal?.reason);
    req.signal?.addEventListener("abort", abort, { once: true });
    client.on("jam", (pc) => reject(Error("CPU JAM at " + hex(pc))));
    child.once("error", reject);
    child.once("exit", () => reject(Error("VICE exited before test completion")));
  });
  async function run() {
    await client.connect("127.0.0.1", port, 40);
    const names = await client.getAvailableRegisters();
    const id = (key: string) => {
      const reg = names.find((r) => r.name.toUpperCase() === key.toUpperCase());
      if (!reg) throw Error("Unknown register " + key);
      return reg.id;
    };
    await synchronize(client);
    await injectPrg(client, bytes);

    for (const [a, n] of req.memory) await client.setMemory(a, Uint8Array.of(n));
    for (const [key, n] of Object.entries(initialRegisters(req.initial, start)))
      await client.setRegister(id(key), n);

    const read = await registers(client);
    let regs = await read();
    let frames = 0;
    const trace: TraceStep[] = [];
    if (req.trace) {
      while (regs.PC !== stop) {
        req.signal?.throwIfAborted();
        if (trace.length >= req.limit) throw Error("Instruction limit");
        const next = await step(client, regs, read, req.ntsc);
        if (next.after.LIN < regs.LIN) frames++;
        trace.push(next.trace);
        regs = next.after;
      }
    } else {
      const cp = await client.setCheckpoint(stop, stop);
      const hit = new Promise<void>((resolve) =>
        client.on("checkpoint", (c) => {
          if (c.currentlyHit && c.id === cp.id) resolve();
        }),
      );
      await client.resume();
      await hit;
      regs = await read();
    }
    const ram: number[] = [];
    const addresses = [...new Set(req.observe)].sort((a, b) => a - b);
    for (let n = 0; n < addresses.length;) {
      req.signal?.throwIfAborted();
      const start = addresses[n++];
      while (n < addresses.length && addresses[n] === addresses[n - 1] + 1 && addresses[n] - start < 16384)
        n++;
      const end = addresses[n - 1],
        values = await client.getMemory(start, end, 0, 0, false);
      if (values.length !== end - start + 1) throw Error("Short observed memory read");
      values.forEach((v, k) => (ram[start + k] = v));
    }
    return {
      display: req.screenshot
        ? await screen(client).then(({ width, height, hash }) => ({ width, height, hash }))
        : undefined,
      frames,
      registers: { ...regs, P: regs.FL ?? regs.P },
      ram,
      trace,
      cycles: req.trace ? trace.reduce((n, r) => n + r[1], 0) : undefined,
    };
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      failure,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("VICE timeout at " + hex(stop))), req.timeout);
      }),
    ]);
  } finally {
    req.signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    client.disconnect();
    await killVice(child);
  }
}
