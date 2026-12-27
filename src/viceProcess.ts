import { geometry, Video } from "./machineState";
import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";
import { once } from "node:events";
import { promisify } from "node:util";
import { join } from "node:path";
import { execFile, type ChildProcess } from "node:child_process";
export const OWN_PROCESS_GROUP = process.platform !== "win32";
const taskkill = promisify(execFile);
const stopping = new WeakMap<ChildProcess, Promise<void>>();

/** Disconnect and a cancelled launch can race. Both must wait for the same tree. */
export function killVice(vice: ChildProcess): Promise<void> {
  const pending = stopping.get(vice);
  if (pending) return pending;
  const stop = stopTree(vice);
  stopping.set(vice, stop);
  return stop;
}

async function stopTree(vice: ChildProcess): Promise<void> {
  try {
    if (OWN_PROCESS_GROUP && vice.pid !== undefined) {
      process.kill(-vice.pid);
      return;
    }
    if (vice.pid && vice.exitCode === null && vice.signalCode === null && process.env.SystemRoot) {
      try {
        await taskkill(
          join(process.env.SystemRoot, "System32", "taskkill.exe"),
          ["/pid", String(vice.pid), "/t", "/f"],
          { windowsHide: true, timeout: 5000 },
        );
        return;
      } catch {
        // The launcher may already have exited.
      }
    }
    if (vice.exitCode === null && vice.signalCode === null) vice.kill();
  } catch {
    // Already exited
  }
}

export function initialRegisters(initial: Record<string, number>, PC: number) {
  const { P = 0x24, ...regs } = initial;
  return { A: 0, X: 0, Y: 0, SP: 255, ...regs, FL: P, PC };
}
// PRG bytes belong in physical memory even while the CPU sees I/O at $D000.
// Explicit initialMemory writes still use the CPU view for ports and registers.
export async function injectPrg(client: ViceBinaryMonitorClient, prg: Uint8Array) {
  const ram = (await client.banks()).get("ram");
  if (ram === undefined) throw Error("Missing RAM bank");
  const load = prg[0] + 256 * prg[1];
  if (prg.length < 3 || load + prg.length - 2 > 65536) throw Error("Invalid PRG load range");
  await client.setMemory(load, prg.subarray(2), 0, ram, false);
}

export async function synchronize(client: ViceBinaryMonitorClient) {
  // Break on the beam, independent of the ROM reset vector or BASIC startup.
  await client.reset(true);
  const cp = await client.setCheckpoint(0, 0xffff);
  try {
    await client.setCondition(cp.id, "RL == $0008");
    const signal = AbortSignal.timeout(5000);
    const hit = async () => {
      while (true) {
        const [event] = await once(client, "checkpoint", { signal });
        if (event.currentlyHit && event.id === cp.id) return;
      }
    };
    await Promise.all([hit(), client.resume()]);
  } finally {
    await client.deleteCheckpoint(cp.id);
  }
  await alignRaster(client);
  // A custom reset handler may never set the processor port or clear low RAM.
  const low = new Uint8Array(0x400);
  low.set([0x2f, 0x37]);
  await client.setMemory(0, low);
}

// Reset can vary by a few CPU clocks. Run a short, reversible sequence of
// NOPs and (for odd delays) BIT zp before injecting the test registers.
async function alignRaster(client: ViceBinaryMonitorClient) {
  const ntsc = await client.videoStandard();
  const { width } = geometry(ntsc);
  const target = 10 * width + 12;
  const names = await client.getAvailableRegisters();
  const id = (key: string) => names.find((r) => r.name === key)!.id;
  const beam = async () => {
    const r = await client.getRegisters();
    return r.get(id("LIN"))! * width + r.get(id("CYC"))!;
  };
  const delay = target - (await beam());
  if (delay < 2 || delay > 400) throw Error("Unexpected raster checkpoint timing: " + delay);
  const scratch = 0x200;
  const code = new Uint8Array(Math.ceil(delay / 2)).fill(0xea);
  if (delay % 2) code.set([0x24, 2]);
  const saved = await client.getMemory(scratch, scratch + code.length - 1);
  try {
    await client.setMemory(scratch, code);
    await client.setRegister(id("PC"), scratch);
    await Promise.all([
      once(client, "stopped", { signal: AbortSignal.timeout(2000) }),
      client.advanceInstructions(false, Math.floor(delay / 2)),
    ]);
    const actual = await beam();
    if (actual !== target)
      throw Error("VICE raster synchronization failed by " + (actual - target) + " cycles");
  } finally {
    await client.setMemory(scratch, saved);
  }
}

export function ntscArgs(args: string[]) {
  let ntsc: Video = false;
  for (const [index, arg] of args.entries()) {
    if (arg === "-ntsc" || arg === "-pal") ntsc = arg === "-ntsc";
    if (arg === "-ntscold") ntsc = "ntscold";
    if (arg === "-paln") ntsc = "paln";
    if (arg === "-model") {
      const model = args[index + 1]?.toLowerCase() ?? "";
      ntsc =
        model === "drean"
          ? "paln"
          : ["oldntsc", "c64oldntsc", "ntscold"].includes(model)
            ? "ntscold"
            : model.includes("ntsc") || ["jap", "ultimax"].includes(model);
    }
  }
  return ntsc;
}
