import {Video} from "./machineState";
import { fixture } from "./fixtures";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registers, step, TraceStep } from "./emulator";
import { ViceBinaryMonitorClient } from "./viceBinaryMonitor";
import { geometry, snapshot, identity } from "./machineState";
import { destination, compareStates } from "./rewind";
import type { MachineState } from "./machineState";
import { hex } from "./hardware";

export class DebugHistory {
  private dir?: string;
  private marks = new Map<string, { file: string; state: MachineState }>();
  private checkpoints: { index: number; file: string }[] = [];
  private recorded: TraceStep[] = [];
  private async save() {
    this.dir ??= await fs.mkdtemp(join(tmpdir(), "dropkick-step-"));
    const file = join(this.dir, String(++this.seq) + ".vsf");
    await this.snapshot(file, true);
    return file;
  }
  private clearRecording() {
    this.recorded = [];
    for (const c of this.checkpoints.splice(0)) void fs.unlink(c.file).catch(() => {});
  }
  async navigate(mode: string, label: string, addresses: number[], ntsc:Video, signal?: AbortSignal) {
    const read = await registers(this.client);
    if (mode === "bookmark") {
      if (!label || label.length > 80 || this.marks.size >= 12 || this.marks.has(label))
        throw Error("Choose a new bookmark name (12 per launch)");
      const state = await snapshot(this.client, await read(), []);
      this.marks.set(label, { file: await this.save(), state });
      return { label };
    }
    if (mode === "fixture") {
      const mark = this.marks.get(label);
      if (!mark) throw Error("Bookmark unavailable");
      return {
        test: fixture(
          label,
          mark.state,
          await snapshot(this.client, await read(), []),
          addresses[0],
          addresses[1],
        ),
      };
    }
    if (mode === "bookmarks") return { names: [...this.marks.keys()] };
    if (mode === "restore" || mode === "diff") {
      const mark = this.marks.get(label);
      if (!mark) throw Error("Bookmark unavailable");
      if (mode === "diff")
        return { changes: compareStates(mark.state, await snapshot(this.client, await read(), [])) };
      await this.snapshot(mark.file, false);
      this.invalidateUndo();
      this.history = [];
      this.stackStart = 0;
      return { label };
    }
    if (!["reverseOver", "reverseOut", "reverseContinue", "lastWrite"].includes(mode))
      throw Error("Invalid reverse operation");
    const index = destination(this.recorded, mode, addresses);
    const start = [...this.checkpoints].reverse().find((c) => c.index <= index);
    if (!start)
      throw Error(
        "No matching instruction in retained profile. Enable checkpointInterval and profile a local launch.",
      );
    const safety = await this.save();
    try {
      await this.snapshot(start.file, false);
      let regs = await read();
      for (let n = start.index; n <= index; n++) {
        signal?.throwIfAborted();
        const sample = this.recorded[n];
        if (regs.PC !== sample[0] || [regs.A, regs.X, regs.Y, regs.SP].some((v, k) => v !== sample[2][k]))
          throw Error("Replay diverged at " + hex(regs.PC));
        if (n === index) break;
        const next = await step(this.client, regs, read, ntsc);
        if (JSON.stringify(next.trace) !== JSON.stringify(sample))
          throw Error("Replay timing or opcode changed");
        regs = next.after;
      }
    } catch (e) {
      await this.snapshot(safety, false);
      throw e;
    } finally {
      await fs.unlink(safety).catch(() => {});
    }
    const address = this.recorded[index][0];
    this.recorded.length = index;
    this.history = this.recorded.slice();
    this.stackStart = 0;
    while (this.checkpoints.length && this.checkpoints.at(-1)!.index >= index)
      await fs.unlink(this.checkpoints.pop()!.file).catch(() => {});
    return { address, index };
  }
  private undo: string[] = [];
  private baseline?: Uint8Array;
  private history: TraceStep[] = [];
  // Older samples stay visible in the history UI, but cannot prove a live frame
  // after an unrecorded run, edit, or restore.
  private stackStart = 0;
  get stackSteps() {
    return this.history.slice(this.stackStart);
  }
  get recordedSteps() {
    return this.history;
  }
  get recent() {
    return this.history.slice(-128);
  }
  private seq = 0;
  constructor(private client: ViceBinaryMonitorClient) {}
  invalidateUndo() {
    this.stackStart = this.history.length;
    this.clearRecording();
    const files = this.undo.splice(0);
    for (const file of files) void fs.unlink(file).catch(() => {});
  }
  dispose() {
    if (this.dir) void fs.rm(this.dir, { recursive: true, force: true }).catch(() => {});
    this.dir = undefined;
    this.marks.clear();
    this.checkpoints = [];
    this.recorded = [];
    this.undo = [];
    this.history = [];
    this.stackStart = 0;
    this.baseline = undefined;
  }
  private async snapshot(file: string, save: boolean) {
    const name = Buffer.from(file);
    if (name.length > 255) throw Error("Snapshot path too long");
    await this.client.sendCommand(
      save ? 0x41 : 0x42,
      Buffer.concat([Buffer.from(save ? [0, 0, name.length] : [name.length]), name]),
    );
  }
  async run(
    action: string,
    count: number,
    attached: boolean,
    build = "",
    ntsc:Video = false,
    signal?: AbortSignal,
    interval = 0,
  ) {
    signal?.throwIfAborted();
    if (action === "history") return { trace: this.history };
    if (action === "compare") {
      const id = (await this.client.banks()).get("ram");
      if (id === undefined) throw Error("RAM unavailable");
      const ram = new Uint8Array(65536);
      for (let a = 0; a < 65536; a += 16384) {
        const bytes = await this.client.getMemory(a, a + 16383, 0, id, false);
        if (bytes.length !== 16384) throw Error("Short RAM snapshot");
        ram.set(bytes, a);
      }
      const prev = this.baseline;
      this.baseline = ram;
      const changes: string[] = [];
      if (prev)
        ram.forEach((v, a) => {
          if (v !== prev[a]) changes.push(hex(a) + "  " + prev[a] + " → " + v);
        });
      return {
        ram: Array.from(ram),
        changes: changes.slice(0, 1024),
        summary: prev ? changes.length + " RAM bytes changed" : "Saved RAM baseline",
      };
    }
    if (action === "back" || action === "record") {
      if (attached) throw Error("Reversible steps require a locally launched VICE session");
      if (action === "back") {
        const file = this.undo.at(-1);
        if (!file) throw Error("Use Record Step first");
        await this.snapshot(file, false);
        this.undo.pop();
        this.history.pop();
        await fs.unlink(file).catch(() => {});
        return { restored: true };
      }
      this.clearRecording();
      this.dir ??= await fs.mkdtemp(join(tmpdir(), "dropkick-step-"));
      const file = join(this.dir, String(++this.seq) + ".vsf");
      await this.snapshot(file, true);
      this.undo.push(file);
      if (this.undo.length > 32) await fs.unlink(this.undo.shift()!).catch(() => {});
      count = 1;
    } else if (action !== "profile") throw Error("Unknown debugger operation");
    else this.invalidateUndo();
    if (!Number.isInteger(count) || count < 1 || count > 20000) throw Error("Use 1–20000 instructions");
    const read = await registers(this.client);
    let regs = await read();
    const initial = action === "profile" ? await snapshot(this.client, regs, []) : undefined;
    const fingerprint = initial && build ? identity(build + geometry(ntsc).name, initial) : undefined;
    const trace: TraceStep[] = [];
    let hit = false;
    const checkpoint = (c: { currentlyHit: boolean; stopWhenHit: boolean }) => {
      if (c.currentlyHit && c.stopWhenHit) hit = true;
    };
    this.client.on("checkpoint", checkpoint);
    try {
      while (trace.length < count && !hit && !signal?.aborted) {
        if (
          action === "profile" &&
          !attached &&
          Number.isInteger(interval) &&
          interval > 0 &&
          trace.length % interval === 0
        ) {
          this.checkpoints.push({ index: trace.length, file: await this.save() });
          if (this.checkpoints.length > 32) await fs.unlink(this.checkpoints.shift()!.file).catch(() => {});
        }
        const next = await step(this.client, regs, read, ntsc);
        regs = next.after;
        trace.push(next.trace);
      }
    } catch (error) {
      this.invalidateUndo();
      throw error;
    } finally {
      this.client.off("checkpoint", checkpoint);
    }
    if (this.checkpoints.length) this.recorded = trace.slice();
    this.history.push(...trace);
    this.stackStart = Math.max(0, this.stackStart - Math.max(0, this.history.length - 20000));
    this.history = this.history.slice(-20000);
    return { trace, fingerprint, video: initial?.video, standard: geometry(ntsc) };
  }
}
