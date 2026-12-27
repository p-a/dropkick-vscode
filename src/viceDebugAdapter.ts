import { hooks, irqBits, readHooks, ramCondition, cpuBank, jumpContext, readVectors, vectors, visibleSource } from "./cpuNavigation";
import { Checkpoint, explainHit, observedByte } from "./stopDetails";
import { StepClock } from "./stepClock";
import { StackHistory } from "./stackHistory";
import { inspectStack, stackDiagnostics, stackFrames, StackCode, StackReport } from "./callStack";
import { cpuChanges, CpuSample, cpuText, decode6502Flags, ShowCpu, CpuStop } from "./cpuDisplay";
import {TraceStep,Video,geometry,readBank} from "./machineState";
import {validateReplay,Replay} from "./fixtures";
import {screen} from "./regression";
import {patchRam} from "./patch";
import {createHash} from "node:crypto";
import {memoryAccess, registers as machineRegisters} from "./emulator";
import {DebugHistory} from "./debugHistory";
import {inspectMachine} from "./liveHardware";
import { ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { DataBreakpoint, HitRule, Options, rasterLine, variableAddress } from "./breakpoints";
import type { DropkickLineTable } from "../vendor/dropkick.mjs";
import {
  buildDropkickProject,
  BuildResult,
  getOutputPaths,
  namedOutputs,
  OutputPaths,
} from "./builder";
import { getDropkickConfig, getWorkspaceRoot, resolveEntryFile } from "./config";
import { normalizePosixPath, ParsedDiagnostic } from "./diagnosticsParser";
import { disassemble6502, disassembleWindow, extractBasicUpstartTarget } from "./disasm6502";
import { DropkickSymbolRegistry } from "./languageFeatures";
import { LineMap, MappedLocation } from "./lineMap";
import { DocumentIndex, indexSourceDocument, resolveVisibleSymbol } from "./symbolIndex";
import { initialRegisters, injectPrg, synchronize, ntscArgs } from "./viceProcess";
import { findFreePort, killVice, launchViceForDebug } from "./vice";
import {
  CpuOp,
  ViceBinaryMonitorClient,
  ViceCheckpointInfo,
  ViceError,
  ViceRegisterMeta,
} from "./viceBinaryMonitor";
import { parseSymFile } from "./viceSymbols";
import { DropkickWasmHost, WasmAssembleResult } from "./wasmHost";

interface DapRequest {
  seq: number;
  type: "request";
  command: string;
  arguments?: Record<string, unknown>;
}

interface SourceBreakpointArg extends Options {
  line: number;
}

interface FunctionBreakpointArg extends Options {
  name: string;
}

export interface DropkickDebugLaunchConfig extends vscode.DebugConfiguration {
  type: "dropkick-vice";
  request: "launch" | "attach";
  program?: string;
  prg?: string;
  stopOnEntry?: boolean;
  dropkickTest?:Replay;
  entryAddress?: string | number;
  host?: string;
  port?: number;
  keepViceOpen?: boolean;
  skipBuild?: boolean;
}

/** Where a breakpoint goes, or why it can't be set. */
type BreakpointTarget =
  | { line?: number; addresses: number[]; message?: string }
  | { line?: number; addresses?: undefined; message: string };

interface BreakpointGroup<T> {
  requested: T[];
  /** DAP ids, one for each requested breakpoint */
  ids: number[];
  checkpointIds: number[];
}

type StopReason = "entry" | "breakpoint" | "step" | "pause";

/** Requests that need VICE to answer, for which it has to interrupt a running program. */
const MONITOR_REQUESTS = new Set([
  "dropkick.rewind","dropkick.patch","dropkick.trace",
  "dropkick.hardware",
  "dropkick.location",
  "setBreakpoints",
  "setDataBreakpoints",
  "setFunctionBreakpoints",
  "variables",
  "setVariable",
  "evaluate",
  "readMemory",
  "writeMemory",
  "disassemble",
]);

const LOCAL_HOST = "127.0.0.1";
const STEP_SETTLE_MS = 200;
const QUEUE_SETTLE_MS = 2000;
const FULL_MEMORY = 0x10000;
const MEMORY_CHUNK = 0x4000;
/** DAP's address for a memory location that does not exist */
const INVALID_ADDRESS = "-1";

const SCOPE_REGS = 1;
const SCOPE_HARDWARE = 2;
const SCOPE_SYMBOLS = 3;
const SCOPE_STACK = 4;
const SCOPE_ZEROPAGE = 5;
const SCOPE_WATCHES = 6;
const SCOPE_SID = 7;
const SCOPE_VIC = 8;
const SCOPE_CIA = 9;
const SCOPE_STACK_ANALYSIS = 10;
const chips = new Map([
  [SCOPE_VIC, [{ base: 0xd000, size: 47, name: "VIC-II" }]],
  [SCOPE_CIA, [{ base: 0xdc00, size: 16, name: "CIA1" }, { base: 0xdd00, size: 16, name: "CIA2" }]],
  [SCOPE_SID, [{ base: 0xd400, size: 29, name: "SID" }]],
]);
/** The first of the pages that a long list of symbols is divided into */
const SCOPE_SYMBOL_PAGES = 1000;
const SYMBOLS_PER_PAGE = 100;
/** How many full names to list if a short name can mean several symbols */
const MAX_NAMED_CHOICES = 5;
const MEMORY_SIZE = 0x10000;

const VIC_CIA_WATCH_REGS: Array<{ name: string; addr: number }> = [
  { name: "$0001 CPU Port", addr: 0x0001 },
  { name: "$d011 VIC Ctrl1", addr: 0xd011 },
  { name: "$d012 VIC Raster", addr: 0xd012 },
  { name: "$d016 VIC Ctrl2", addr: 0xd016 },
  { name: "$d018 VIC MemPtr", addr: 0xd018 },
  { name: "$d019 VIC IRQ Flag", addr: 0xd019 },
  { name: "$d01a VIC IRQ Mask", addr: 0xd01a },
  { name: "$d020 Border Color", addr: 0xd020 },
  { name: "$d021 BG Color 0", addr: 0xd021 },
  { name: "$dc0d CIA1 ICR", addr: 0xdc0d },
  { name: "$dd0d CIA2 ICR", addr: 0xdd0d },
];

function hex2(n: number): string {
  return `$${(n & 0xff).toString(16).padStart(2, "0")}`;
}

function hex4(n: number): string {
  return `$${(n & 0xffff).toString(16).padStart(4, "0")}`;
}

/** Address in the form that VS Code can parse, unlike `$1000`. */
function memoryRef(n: number): string {
  return `0x${(n & 0xffff).toString(16).padStart(4, "0")}`;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(a, b) === 0;
}

function parseHexOrDecimal(raw: string | number): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw & 0xffff;
  }
  const s = String(raw).trim();
  if (/^\$[0-9a-fA-F]+$/.test(s)) {
    return Number.parseInt(s.slice(1), 16) & 0xffff;
  }
  if (/^0x[0-9a-fA-F]+$/i.test(s)) {
    return Number.parseInt(s.slice(2), 16) & 0xffff;
  }
  if (/^\d+$/.test(s)) {
    return Number.parseInt(s, 10) & 0xffff;
  }
  return undefined;
}

export class DropkickDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  provideDebugConfigurations(): vscode.DebugConfiguration[] {
    return [
      {
        name: "Dropkick: Build & Debug in VICE",
        type: "dropkick-vice",
        request: "launch",
        stopOnEntry: true,
      },
      {
        name: "Dropkick: Attach to Running VICE",
        type: "dropkick-vice",
        request: "attach",
        host: "127.0.0.1",
        port: 6502,
      },
    ];
  }

  resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    const isEmpty = !config.type && !config.request && !config.name; // F5 without a launch.json
    if (!isEmpty && (config.request !== "launch" || config.program || config.prg)) {
      return config;
    }
    const active = vscode.window.activeTextEditor?.document;
    const program = resolveEntryFile(
      getDropkickConfig(folder?.uri),
      active?.languageId === "dropkick" ? active.uri : undefined,
    );
    if (!program) {
      return config;
    }
    return isEmpty
      ? {
          name: "Dropkick: Build & Debug in VICE",
          type: "dropkick-vice",
          request: "launch",
          program,
          stopOnEntry: getDropkickConfig(folder?.uri).studio?.stopOnEntry??true,
        }
      : { ...config, program };
  }

  /** Relative paths are relative to the workspace folder. */
  resolveDebugConfigurationWithSubstitutedVariables(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    const root = folder?.uri.fsPath ?? getWorkspaceRoot();
    const toAbsolute = (file: unknown): unknown =>
      typeof file === "string" && file && root ? path.resolve(root, file) : file;
    return {
      ...config,
      ...(config.program ? { program: toAbsolute(config.program) } : {}),
      ...(config.prg ? { prg: toAbsolute(config.prg) } : {}),
    };
  }
}

export class DropkickViceDebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory {
  constructor(
    private readonly wasmHost: DropkickWasmHost,
    private readonly symbolRegistry: DropkickSymbolRegistry,
    private readonly output: vscode.OutputChannel,
    private readonly publishDiagnostics: (items: ParsedDiagnostic[]) => void,
    private readonly showCpu: ShowCpu,
  ) {}

  createDebugAdapterDescriptor(debugSession: vscode.DebugSession): vscode.DebugAdapterDescriptor {
    const session = new DropkickViceDebugSession(
      this.wasmHost,
      this.symbolRegistry,
      this.output,
      this.publishDiagnostics,
      stop => this.showCpu(debugSession.id, stop),
    );
    return new vscode.DebugAdapterInlineImplementation(session);
  }
}

interface Stop {
  points?: Checkpoint[];
  description?: string;
  reason: StopReason;
  breakpointIds: number[];
  /** VICE stopped because a step was done, not because of a checkpoint */
  isStepEnd?: boolean;
}

/** What is known about the program in VICE. */
interface Program {
 assembly?:WasmAssembleResult;publish?:()=>void;image?:Uint8Array;buildId?:string;
  prgPath?: string;
  /** Addresses and other values by full name */
  symbols: Map<string, number>;
  symByAddr: Map<number, string>;
  lineMap?: LineMap;
  stackCode?: StackCode;
}

/** What a name stands for. `message` says why it has no value. */
interface FoundSymbol {
  name: string;
  value?: number;
  message?: string;
}

const isAddress = (value: number): boolean => value >= 0 && value < MEMORY_SIZE;
const formatValue = (value: number): string => (isAddress(value) ? hex4(value) : String(value));

function noProgram(): Program {
  return { symbols: new Map(), symByAddr: new Map() };
}

/**
 * The source lines of the output that is in VICE: the one with the same bytes. After attaching
 * the bytes are not known, and then it is the output that a launch would start.
 */
function findLineTable(
  result: WasmAssembleResult,
  paths: OutputPaths,
  prgPath: string | undefined,
  prgBytes: Uint8Array | undefined,
): DropkickLineTable | undefined {
  const outputs = [
    ...(result.prg ? [{ index: -1, file: paths.prgPath, bytes: result.prg }] : []),
    ...namedOutputs(result, paths.outDir).map(({ file }, index) => ({
      index,
      file,
      bytes: result.files[index].bytes,
    })),
  ];
  const candidates = prgBytes
    ? outputs.filter(({ bytes }) => sameBytes(bytes, prgBytes))
    : outputs.filter(({ file, bytes }) => bytes.length > 2 && file.toLowerCase().endsWith(".prg"));
  // Two outputs can have the same bytes from different lines
  const samePath = candidates.find(({ file }) => prgPath && file === path.resolve(prgPath));
  const found = samePath ?? candidates[0];
  return found && result.lineTable?.(found.index);
}

/**
 * Inline VS Code Debug Adapter Protocol implementation backed by VICE's
 * Binary Monitor Protocol v2 (`-binarymonitor`).
 */
class DropkickViceDebugSession implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage: vscode.Event<vscode.DebugProtocolMessage> = this.emitter.event;

  private seq = 1;
  private client = new ViceBinaryMonitorClient();
  private capture=new DebugHistory(this.client);
  private tracing=false;
  private tracingJob?:{id:string;control:AbortController};
  private viceProcess: ChildProcess | undefined;
  private launchConfig: DropkickDebugLaunchConfig | undefined;
  private attachedOnly = false;
  private entryAsmPath: string | undefined;
  private ntsc:Video=false;
  private undoPatch?:Program;
  private program = noProgram();
  private port?: number;
  private sample: CpuSample = {};
  private readonly clock = new StepClock();
  private stopNumber = 0;
  private stackReport?: StackReport;
  private readonly stackHistory = new StackHistory();

  private regMeta: ViceRegisterMeta[] = [];
  private regIdByName = new Map<string, number>();
  private latestRegs = new Map<number, number>();
  private currentPc = 0x0801;

  private docIndexes = new Map<string, DocumentIndex>();

  private sourceBreakpoints = new Map<string, BreakpointGroup<SourceBreakpointArg>>();
  private functionBreakpoints: BreakpointGroup<FunctionBreakpointArg> = {
    requested: [],
    ids: [],
    checkpointIds: [],
  };
  private nextBreakpointId = 1;
  private dataBreakpoints: BreakpointGroup<DataBreakpoint> = { requested: [], ids: [], checkpointIds: [] };
  private readonly rasterStops=new Map<number,{condition:string;line:number;waiting:boolean}>();
  private readonly rules = new Map<number, HitRule>();
  private readonly breakpointIdByCheckpoint = new Map<number, number>();
  /** Every checkpoint that this session has in VICE */
  private readonly checkpoints = new Map<number, Checkpoint>();
  /** Those that VICE has not confirmed yet */
  private readonly settingCheckpoints = new Set<Promise<number>>();
  private readonly mapWatches = new Set<string>();
  private readonly writers = new Map<number, {pc: number; value: number; location?: MappedLocation}>();
  private executingStore?: {address: number; next: number; pc: number; value: number; location?: MappedLocation};
  private runTarget?: { id: number; label: string };
  private replayStop?:number;
  private entryCheckpointId: number | undefined;

  /**
   * VICE stops the program for every monitor command and says so in the same way as for a
   * breakpoint. These keep apart what VS Code should hear about and what is only our own doing.
   */
  /** What VS Code was told: the program is stopped */
  private isPaused = false;
  /** How many of our own actions, each of which can make VICE stop, are going on */
  private inspections = 0;
  private isStepping = false;
  /** The checkpoints that VICE announced; its `stopped` event comes next */
  private hits: number[] = [];
  /** The stop that VS Code will hear about as soon as the registers are known */
  private unannounced: Stop | undefined;
  /** Where the last step ended */
  private stepEndedAt: number | undefined;
  /** How to continue again if VICE only reports these checkpoints and executes nothing */
  private retry: { checkpointIds: Set<number>; run: () => Promise<void> } | undefined;
  /** What makes the stopped program go on where VS Code thinks it is: running or in a step */
  private goOnWith: (() => Promise<void>) | undefined;
  /** The user paused during a long step. VICE will still stop where that step ends. */
  private hasAbandonedStep = false;
  /** A breakpoint ended a step. VICE executes one more instruction then, and stops again. */
  private stepEndedByHit: Stop | undefined;
  /** VS Code has sent all breakpoints, so the program may run */
  private isConfigured = false;
  /** The program reached a breakpoint before that */
  private pendingStop: Stop | undefined;

  private readonly openRequests = new Set<number>();
  private queue: Promise<void> = Promise.resolve();
  private shuttingDown = false;
  private sentTerminated = false;

  constructor(
    private readonly wasmHost: DropkickWasmHost,
    private readonly symbolRegistry: DropkickSymbolRegistry,
    private readonly output: vscode.OutputChannel,
    private readonly publishDiagnostics: (items: ParsedDiagnostic[]) => void,
    private readonly displayCpu: (stop?: CpuStop) => void,
  ) {}

  dispose(): void {
    this.displayCpu();
    this.shuttingDown = true;
    this.capture.dispose();
    this.client.disconnect();
    if (this.viceProcess && !this.attachedOnly && !this.launchConfig?.keepViceOpen) {
      void killVice(this.viceProcess);
      this.viceProcess = undefined;
    }
    this.emitter.dispose();
  }

  private sendMessage(msg: Record<string, unknown>): void {
    this.emitter.fire({ ...msg, seq: this.seq++ } as vscode.DebugProtocolMessage);
  }

  private sendResponse(
    request: DapRequest,
    body?: Record<string, unknown>,
    success = true,
    message?: string,
  ): void {
    if (!this.openRequests.delete(request.seq)) {
      return; // answered before it failed
    }
    this.sendMessage({
      type: "response",
      request_seq: request.seq,
      command: request.command,
      success,
      ...(message ? { message } : {}),
      ...(body ? { body } : {}),
    });
  }

  private sendEvent(event: string, body?: Record<string, unknown>): void {
    if (this.shuttingDown && event !== "terminated") {
      return;
    }
    if (event === "stopped") {
      const store = this.executingStore;
      if (store && store.next === this.currentPc && body?.reason === "step") this.writers.set(store.address, store);
      this.executingStore = undefined;
      this.stopNumber++;
      this.clock.finish(this.register("LIN"), this.register("CYC"), this.ntsc);
      this.stackReport = undefined;
      this.showRegisters();
    }
    if (event === "continued" || event === "terminated") this.displayCpu();
    this.sendMessage({
      type: "event",
      event,
      ...(body ? { body } : {}),
    });
  }

  private consoleOut(text: string, category: "console" | "stdout" | "stderr" = "console"): void {
    this.sendEvent("output", {
      category,
      output: text.endsWith("\n") ? text : `${text}\n`,
    });
  }

  handleMessage(rawMessage: vscode.DebugProtocolMessage): void {
    const req = rawMessage as unknown as DapRequest;
    if (req.type !== "request") {
      return;
    }
    this.openRequests.add(req.seq);
 if(req.command==="dropkick.cancelTrace"){
 const job=this.tracingJob;
 if(job&&job.id===req.arguments?.id)job.control.abort();
 this.sendResponse(req);return;
 }
    const isEnd = req.command === "terminate" || req.command === "disconnect";
    const run = async (): Promise<void> => {
      try {
        if (this.shuttingDown && !isEnd) {
          throw new Error("The debug session has ended.");
        }
        if (req.command === "dropkick.location" && !this.isPaused) throw Error("Pause VICE to navigate to a register.");
        if(["dropkick.rewind","dropkick.patch","dropkick.hardware","dropkick.trace"].includes(req.command)&&!this.isPaused)throw Error("Pause the C64 to inspect hardware.");
        await (MONITOR_REQUESTS.has(req.command)
          ? this.withMonitor(() => this.dispatch(req))
          : this.dispatch(req));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A failed hover or watch is normal: the word under the mouse need not mean anything
        if (req.command !== "evaluate" && !this.shuttingDown) {
          this.consoleOut(`[dropkick-vice] Error in ${req.command}: ${msg}`, "stderr");
        }
        this.sendResponse(req, undefined, false, msg);
      }
    };
    // One at a time, so that no request resumes the program while another one still needs it
    // stopped. Ending the session can't wait: it also has to work while VICE is starting.
    if (isEnd) {
      this.tracingJob?.control.abort();
      void run();
    } else {
      this.enqueue(run);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  /** Run `action` with the program stopped. If it was running, it continues afterwards. */
  private async withMonitor(action: () => Promise<void>): Promise<void> {
    await this.letStepEnd();
    const wasRunning = this.isConfigured && !this.isPaused;
    try {
      await this.inspect(action);
    } finally {
      // It can have reached a breakpoint at the same moment
      if (wasRunning && !this.isPaused) {
        await this.goOn();
      }
    }
  }

  /** Let the program go on after we stopped it. If that fails, tell VS Code that it stopped. */
  private async goOn(): Promise<void> {
    const run = this.goOnWith ?? (() => this.resumeProgram());
    this.goOnWith = undefined;
    if (!this.client.isConnected()) {
      return;
    }
    try {
      await run();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.consoleOut(`Could not continue the program: ${reason}`, "stderr");
      this.isStepping = false;
      if (this.client.isConnected() && !this.isPaused) {
        this.announceStop({ reason: "pause", breakpointIds: [] });
      }
    }
  }

  /** Let the program go on when no request needs it stopped. */
  private goOnSoon(run: () => Promise<void>): void {
    this.goOnWith = run;
    this.enqueue(async () => {
      if (this.goOnWith === run) {
        await this.goOn();
      }
    });
  }

  /** Do something that makes VICE stop, without telling VS Code about that stop. */
  private async inspect<T>(action: () => Promise<T>): Promise<T> {
    this.inspections += 1;
    try {
      return await action();
    } finally {
      this.inspections -= 1;
    }
  }

  /**
   * Wait a moment for a step to end, because its stop would look like one that we cause. Longer
   * steps, such as those over a slow subroutine, survive an inspection: VICE finishes them later.
   */
  private async letStepEnd(): Promise<void> {
    const deadline = Date.now() + STEP_SETTLE_MS;
    while (this.isStepping && !this.shuttingDown && Date.now() < deadline) {
      await (this.goOnWith ? this.goOn() : sleep(5));
    }
  }

  private async resumeProgram(): Promise<void> {
    await this.leaveStop(() => this.inspect(() => this.client.resume()));
  }

  /** Continue from a stop. If that fails, the program is still stopped. */
  private async leaveStop(run: () => Promise<void>): Promise<void> {
    const wasPaused = this.isPaused;
    this.stackReport = undefined;
    this.isPaused = false;
    this.displayCpu();
    try {
      await run();
    } catch (err) {
      this.isPaused = wasPaused;
      if (wasPaused) this.showRegisters();
      throw err;
    }
  }

  private showRegisters(): void {
    if (!this.isPaused || this.shuttingDown || this.sentTerminated) return;
    const current: CpuSample = Object.fromEntries(
      ["A", "X", "Y", "SP", "00", "01"].map(name => [name, this.register(name)]),
    );
    current.PC = this.currentPc;
    current.P = this.register("FL") ?? this.register("P");
    const delta = cpuChanges(this.sample, current);
    const text = cpuText(this.currentPc, name => this.register(name), delta);
    this.sample = current;
    const changes = delta.changes;
    const cycle = this.register("CYC");
    if (cycle !== undefined && this.register("LIN") !== undefined) text.full += this.clock.display(cycle, this.ntsc);
    this.displayCpu({
      text, changes,
      location: this.findSourceForAddress(this.currentPc),
      memory: {
        number: this.stopNumber,
        banks: [0xa000, 0xd000, 0xe000].map(address => cpuBank(address, this.port)),
        entry: this.entryAsmPath,
        pc: this.currentPc,
        read: bank => this.enqueue(async () => {
          if (!this.isPaused || this.shuttingDown || this.unannounced) throw Error("VICE is no longer paused");
          return this.inspect(async () => {
            const id = bank === "cpu" ? 0 : (await this.client.banks()).get("ram");
            if (id === undefined) throw Error("VICE RAM bank unavailable");
            return readBank(this.client, id);
          });
        }),
      },
    });
  }

  private async refreshBank() {
    this.port = await this.client.getMemory(1, 1, 0, 0, false).then(bytes => bytes[0], () => undefined);
  }

  private async edited() {
    this.capture.invalidateUndo();
    await this.refreshBank();
    this.showRegisters();
    this.sendEvent("invalidated", { areas: ["stacks", "variables"] });
  }

  private async refreshRegisters(): Promise<void> {
    await this.refreshBank();
    this.latestRegs = await this.client.getRegisters(0);
    this.syncPcFromRegs();
  }

  /**
   * After a step that ends on a breakpoint, VICE still has to report that breakpoint. It does so
   * as soon as the program continues, without executing anything. Continue once more then.
   */
  private async runFromStop(run: () => Promise<void>): Promise<void> {
    const { stepEndedAt: address, stepEndedByHit } = this;
    const here = Array.from(this.checkpoints).filter(
      ([, checkpoint]) => checkpoint.isExec && checkpoint.address === address,
    );
    this.stepEndedAt = undefined;
    this.stepEndedByHit = undefined;
    this.retry =
      here.length > 0 && address === this.currentPc
        ? { checkpointIds: new Set(here.map(([id]) => id)), run }
        : undefined;
    try {
      await run();
    } catch (err) {
      this.retry = undefined;
      this.stepEndedAt = address;
      this.stepEndedByHit = stepEndedByHit;
      throw err;
    }
  }

  /** Forget how the program stopped or was going to stop, because it starts anew. */
  private forgetStops(): void {
    this.hits = [];
    this.retry = undefined;
    this.goOnWith = undefined;
    this.unannounced = undefined;
    this.pendingStop = undefined;
    this.stepEndedAt = undefined;
    this.stepEndedByHit = undefined;
    this.hasAbandonedStep = false;
    this.isStepping = false;
  }

  /** Tell VS Code that the program stopped, once the registers are known. */
  private announceStop(stop: Stop): void {
    this.isPaused = true;
    this.goOnWith = undefined;
    this.unannounced = stop;
    this.enqueue(async () => {
      if (this.shuttingDown || this.unannounced !== stop) {
        return;
      }
      await this.inspect(() => this.refreshRegisters()).catch(() => this.latestRegs.clear());
      if (this.unannounced !== stop) {
        // VICE went on by itself, and reading the registers stopped it again
        if (!this.isPaused) {
          await this.goOn();
        }
        return;
      }
      if (stop.reason === "breakpoint") {
        const parts = stop.description ? [stop.description] : await Promise.all((stop.points ?? []).map(point =>
          explainHit(this.client, point, this.currentPc, this.regIdByName, pc => this.findSourceForAddress(pc))));
        const line = this.register("LIN"), cycle = this.register("CYC");
        if (!parts.length) parts.push("Breakpoint at " + hex4(this.currentPc));
        if (line !== undefined && cycle !== undefined) parts.push("Raster " + line + ":" + cycle);
        stop.description = parts.join(" · ");
        this.consoleOut(stop.description);
      }
      await this.cancelTarget();
      if (this.unannounced !== stop || this.shuttingDown) return;
      this.unannounced = undefined;
      const validate = this.stackHistory.awaitingReturn;
      this.stackHistory.finish(this.currentPc, this.register("SP"));
      if (validate && this.stackHistory.saved.size) {
        const page = await this.inspect(() => this.client.getMemory(0x100, 0x1ff, 0, 0, false))
          .catch(() => new Uint8Array());
        this.stackHistory.validate(page);
      }
      this.stepEndedAt = stop.isStepEnd ? this.currentPc : undefined;
      this.sendEvent("stopped", {
        reason: stop.reason,
        description: stop.description,
        threadId: 1,
        allThreadsStopped: true,
        ...(stop.breakpointIds.length > 0 ? { hitBreakpointIds: stop.breakpointIds } : {}),
      });
    });
  }

  private endSession(): void {
    this.capture.dispose();
    if (!this.sentTerminated) {
      this.sentTerminated = true;
      this.sendEvent("terminated");
    }
  }

  private async dispatch(req: DapRequest): Promise<void> {
    switch (req.command) {
      case "initialize":
        this.sendResponse(req, {
          supportsConfigurationDoneRequest: true,
          supportsFunctionBreakpoints: true,
          supportsConditionalBreakpoints: true,
          supportsHitConditionalBreakpoints: true,
          supportsLogPoints: true,
          supportsDataBreakpoints: true,
          supportsSetVariable: true,
          supportsEvaluateForHovers: true,
          supportsReadMemoryRequest: true,
          supportsWriteMemoryRequest: true,
          supportsDisassembleRequest: true,
          supportsRestartRequest: true,
          supportsTerminateRequest: true,
        });
        // `initialized` follows once VICE is connected and the symbols are known. VS Code then
        // sends its breakpoints, and we can answer with the addresses they got.
        break;

      case "launch":
        await this.handleLaunch(req, (req.arguments ?? {}) as unknown as DropkickDebugLaunchConfig);
        break;

      case "attach":
        await this.handleAttach(req, (req.arguments ?? {}) as unknown as DropkickDebugLaunchConfig);
        break;

      case "setBreakpoints":
        await this.handleSetBreakpoints(req);
        break;

      case "setFunctionBreakpoints":
        await this.handleSetFunctionBreakpoints(req);
        break;

      case "dataBreakpointInfo": {
        const name = String(req.arguments?.name ?? "");
        const symbol = this.findSymbol(name)?.value;
        const address = variableAddress(name) ?? (symbol !== undefined && isAddress(symbol) ? symbol : undefined);
        this.sendResponse(req, address === undefined ? { dataId: null, description: "Select a memory location" } : {
          dataId: hex4(address), description: "Memory " + hex4(address),
          accessTypes: ["read", "write", "readWrite"], canPersist: true,
        });
        break;
      }
      case "setDataBreakpoints": {
        const requested = (req.arguments?.breakpoints ?? []) as DataBreakpoint[];
        this.dataBreakpoints = { requested, ids: requested.map(() => this.nextBreakpointId++),
          checkpointIds: this.dataBreakpoints.checkpointIds };
        this.sendResponse(req, { breakpoints: await this.syncBreakpoints(this.dataBreakpoints, (bp) => {
          const address = variableAddress(bp.dataId);
          return address === undefined ? { message: "Invalid data address" } : { addresses: [address] };
        }) });
        break;
      }
      case "setExceptionBreakpoints":
        this.sendResponse(req, { breakpoints: [] });
        break;

      case "configurationDone":
        await this.handleConfigurationDone(req);
        break;

      case "threads":
        this.sendResponse(req, {
          threads: [{ id: 1, name: "6510 Main CPU" }],
        });
        break;

      case "dropkick.location":
        await this.handleCpuLocation(req);
        break;

      case "stackTrace":
        await this.handleStackTrace(req);
        break;

      case "dropkick.rewind":{
 if(this.attachedOnly||!this.isPaused)throw Error("Pause a local VICE launch");
 const mode=String(req.arguments?.mode),label=String(req.arguments?.label??"");
 const points=mode==="fixture"?[Number(req.arguments?.address),Number(req.arguments?.size)]:mode==="lastWrite"?[variableAddress(label)??this.findSymbol(label)?.value??-1]:[...this.checkpoints.values()].filter(c=>c.isExec).map(c=>c.address);
 const movesCpu = !["bookmarks","bookmark","diff","fixture","screen"].includes(mode);
 if (movesCpu) this.displayCpu();
 this.tracing=true;
 const control=new AbortController();this.tracingJob={id:String(req.arguments?.id??""),control};
 try{
 if(mode==="screen"){this.sendResponse(req,await screen(this.client));break;}
 const result=await this.capture.navigate(mode,label,points,this.ntsc,control.signal);
 this.sendResponse(req,result);
 }finally{
 this.tracing=false;this.tracingJob=undefined;
 if (movesCpu) {
 await this.refreshRegisters().catch(() => this.latestRegs.clear());this.stepEndedAt=this.currentPc;
 this.syncWriters(true);
 this.stackHistory.replay(this.capture.stackSteps, this.currentPc, this.register("SP"));
 this.sendEvent("stopped",{reason:"step",threadId:1,allThreadsStopped:true});
 }
 }
 break;
 }
      case "dropkick.patch":{
 if(req.arguments?.asset&&!this.program.assembly?.loadedFiles.includes(normalizePosixPath(String(req.arguments.asset))))throw Error("Asset does not belong to this launch");
 const count=await this.patchPaused(Boolean(req.arguments?.undo));
 this.writers.clear();
 this.sendResponse(req,{count});
 this.sendEvent("stopped",{reason:"pause",threadId:1,allThreadsStopped:true});
 break;
 }
      case "dropkick.trace": {
        if (!this.isPaused) throw Error("Pause first");
        const action = String(req.arguments?.action);
        const movesCpu = ["profile", "back", "record"].includes(action);
        if (movesCpu) this.displayCpu();
        this.tracing = true;
 const control=new AbortController();this.tracingJob={id:String(req.arguments?.id??""),control};
        try {
          const data = await this.capture.run(action, Number(req.arguments?.count ?? 1), this.attachedOnly,this.program.buildId,this.ntsc,control.signal,vscode.workspace.getConfiguration("dropkick").get<number>("vice.checkpointInterval",0));
          const trace = "trace" in data ? data.trace : undefined;
          if (movesCpu && trace) this.syncWriters(false, trace);
          const origins = Object.fromEntries((trace ?? []).map(([addr]) => [addr, this.findSourceForAddress(addr)]));
          this.sendResponse(req, { ...data, origins, build:this.program.image?this.program.assembly?.session:undefined,symbols: [...this.program.symByAddr] });
        } finally {
          this.tracing = false;this.tracingJob=undefined;
          if (movesCpu) {
            await this.refreshRegisters().catch(() => this.latestRegs.clear());
            this.stepEndedAt = this.currentPc;
            if (action === "back") this.syncWriters(true);
            this.stackHistory.replay(this.capture.stackSteps, this.currentPc, this.register("SP"));
            this.sendEvent("stopped", { reason: "step", threadId: 1, allThreadsStopped: true });
          }
        }
        break;
      }
      case "dropkick.hardware":
        if(!this.isPaused) throw Error("Pause the C64 to inspect hardware.");
        this.sendResponse(req, await inspectMachine(this.client,{registers:await (await machineRegisters(this.client))(),trace:this.capture.recent}));
        break;
      case "scopes": {
        const analysis = { name: "Stack analysis", variablesReference: SCOPE_STACK_ANALYSIS, expensive: false };
        if (Number(req.arguments?.frameId) > 1) {
          this.sendResponse(req, { scopes: [
            analysis,
            { name: "Program Symbols", variablesReference: SCOPE_SYMBOLS, expensive: false },
            { name: "Live stack ($0100-$01FF)", variablesReference: SCOPE_STACK, expensive: false },
          ] });
          break;
        }
        this.sendResponse(req, {
          scopes: [
            { name: "CPU Registers (6510)", variablesReference: SCOPE_REGS, expensive: false },
            { name: "VIC-II & CIA Hardware", variablesReference: SCOPE_HARDWARE, expensive: false },
            { name: "Memory Watches", variablesReference: SCOPE_WATCHES, expensive: true },
            { name: "VIC-II Registers", variablesReference: SCOPE_VIC, expensive: true },
            { name: "CIA Registers", variablesReference: SCOPE_CIA, expensive: true },
            { name: "SID Registers (bus reads)", variablesReference: SCOPE_SID, expensive: true },
            { name: "Program Symbols", variablesReference: SCOPE_SYMBOLS, expensive: false },
            analysis,
            { name: "Stack ($0100-$01FF)", variablesReference: SCOPE_STACK, expensive: false },
            { name: "Zero Page ($0002-$00FF)", variablesReference: SCOPE_ZEROPAGE, expensive: true },
          ],
        });
        break;
      }

      case "variables":
        await this.handleVariables(req);
        break;

      case "setVariable":
        this.stackReport = undefined;
        await this.handleSetVariable(req);
        break;

      case "continue":
        this.stackHistory.clear();
        await this.leaveStop(() => this.runFromStop(() => this.resumeProgram()));
        this.sendResponse(req, { allThreadsContinued: true });
        break;

      case "pause":
        await this.pause(req);
        break;

      case "dropkick.map":
        await this.mapAction(req);
        break;

      case "dropkick.runTo":
        await this.runTo(String(req.arguments?.action));
        this.sendResponse(req);
        break;

      case "dropkick.resetCycles":
        if (!this.isPaused) throw Error("Pause VICE first");
        this.clock.reset();
        this.showRegisters();
        this.sendResponse(req);
        break;

      case "next":
        await this.step(req, () => this.client.advanceInstructions(true, 1));
        break;

      case "stepIn":
        await this.step(req, () => this.client.advanceInstructions(false, 1));
        break;

      case "stepOut":
        await this.step(req, () => this.client.executeUntilReturn());
        break;

      case "restart":
        await this.handleRestart(req);
        break;

      case "evaluate":
        await this.handleEvaluate(req);
        break;

      case "readMemory":
        await this.handleReadMemory(req);
        break;

      case "writeMemory":
        this.stackReport = undefined;
        await this.handleWriteMemory(req);
        break;

      case "disassemble":
        await this.handleDisassemble(req);
        break;

      case "terminate":
      case "disconnect":
        await this.handleDisconnect(req);
        break;

      default:
        this.sendResponse(req);
        break;
    }
  }

  private async cancelTarget() {
    const target = this.runTarget;
    if (!target) return;
    this.runTarget = undefined;
    await this.deleteCheckpoints([target.id]).catch(error => this.consoleOut(String(error), "stderr"));
  }

  private syncWriters(clear: boolean, steps: TraceStep[] = this.capture.recordedSteps) {
    if (clear) this.writers.clear();
    for (const [pc, , , address, value] of steps) {
      if (address !== null && value !== null) this.writers.set(address, {pc, value, location: this.findSourceForAddress(pc)});
    }
  }

  private async mapAction(req: DapRequest) {
    const { action, address, number } = req.arguments ?? {};
    if (!this.isPaused || this.unannounced || number !== this.stopNumber) throw Error("Select the current VICE stop");
    if (typeof address !== "number" || !Number.isInteger(address) || !isAddress(address)) throw Error("Invalid CPU address");
    const label = hex4(address);
    if (action === "watch") {
      const remove = this.mapWatches.delete(label);
      if (!remove) this.mapWatches.add(label);
      this.sendEvent("invalidated", { areas: ["variables"] });
      this.sendResponse(req, { message: (remove ? "Removed " : "Watching ") + label + " in Memory Watches" });
      return;
    }
    if (action === "writer") {
      const writer = this.writers.get(address);
      if (!writer) throw Error("No recorded store to " + label + ". Single-step or profile the routine first.");
      this.sendResponse(req, { location: writer.location,
        message: "Recorded CPU store at " + hex4(writer.pc) + " · " + label + " ← " + hex2(writer.value) });
      return;
    }
    if (action !== "read" && action !== "write") throw Error("Unknown address action");
    await this.runTo(action, address);
    this.sendResponse(req);
  }

  private async runTo(action: string, watch?: number) {
    if (!this.isPaused || this.unannounced) throw Error("Pause VICE first");
    let address: number, label: string, condition: string | undefined;
    if (watch !== undefined) {
      address = watch;
      label = "";
    } else if (action === "nextFrame") {
      address = 0;
      label = "Next frame";
      condition = "RL == $0000";
    } else if (action === "finishInterrupt") {
      const { frames, page } = await this.readStack();
      const slot = frames.find(frame => frame.interrupt)?.slot;
      if (slot === undefined || !page) throw Error("No interrupt return address found on the stack");
      address = page[slot+1] | (page[slot+2] << 8);
      label = "Interrupt return " + hex4(address);
      condition = "SP == " + hex2(slot + 2);
    } else if (action === "nextIrq" || action === "nextNmi") {
      const kind = action === "nextIrq" ? "IRQ" : "NMI";
      const table = await readVectors(this.client);
      address = table.find(row => row.name === kind)!.target;
      const shared = table.find(row => row.name === "IRQ")!.target === table.find(row => row.name === "NMI")!.target;
      label = (shared ? "IRQ/NMI" : kind) + " vector target " + hex4(address);
      // The hardware pushes P with bit 5 set and B clear. BRK uses the same vector as IRQ.
      condition = "(@cpu:($0100 + ((SP + $01) & $ff)) & $30) == $20";
    } else throw Error("Unknown run target");
    const frame = action === "nextFrame";
    const operation = watch === undefined ? CpuOp.Exec : action === "read" ? CpuOp.Load : CpuOp.Store;
    const id = await this.addCheckpoint(address, operation, false, frame ? 65535 : address);
    this.runTarget = { id, label };
    try {
      const leaveLine = frame && this.register("LIN") === 0;
      if (watch !== undefined) this.checkpoints.get(id)!.last = await observedByte(this.client, watch);
      if (condition) {
        if (leaveLine) this.rasterStops.set(id, { condition, line: 0, waiting: true });
        await this.client.setCondition(id, leaveLine ? "RL != $0000" : condition);
      }
      this.stackHistory.clear();
      await this.leaveStop(() => this.runFromStop(() => this.resumeProgram()));
      this.sendEvent("continued", { threadId: 1, allThreadsContinued: true });
    } catch (error) {
      await this.cancelTarget();
      throw error;
    }
  }

  private async pause(req: DapRequest): Promise<void> {
    await this.letStepEnd();
    if (!this.isPaused) {
      await this.inspect(() => this.refreshRegisters());
    }
    this.sendResponse(req);
    if (!this.isPaused) {
      this.hasAbandonedStep = this.isStepping;
      this.isStepping = false;
      this.announceStop({ reason: "pause", breakpointIds: [] });
    }
  }

  private async step(req: DapRequest, advance: () => Promise<void>): Promise<void> {
    const { hasAbandonedStep } = this;
    this.hasAbandonedStep = false;
    const sp = this.register("SP");
    if (req.command === "stepOut" && sp !== undefined && this.isPaused) {
      const { frames, page } = await this.readStack();
      const caller = frames[1];
      if (caller?.slot !== undefined && page) {
        const slot = caller.slot + (caller.interrupt ? 1 : 0);
        const word = page[slot] | (page[slot + 1] << 8);
        const returnsTo = { pc: (word + (caller.interrupt ? 0 : 1)) & 65535, sp: slot + 1 };
        this.stackHistory.begin({ pc: this.currentPc, sp, returnsTo });
      } else this.stackHistory.clear();
    } else if (sp !== undefined && this.isPaused) {
      // Read the executed opcode, since the current bank or a self-modifying
      // routine can differ from the build. A failed read must not block stepping.
      const pc = this.currentPc;
      const bytes = await this.inspect(() => this.client.getMemory(pc, Math.min(65535, pc + 2), 0, 0, false))
        .catch(() => undefined);
      const op = bytes?.[0];
      if (bytes?.length === 3 && ["A", "X", "Y", "FL"].every(name => this.register(name) !== undefined)) {
        const regs = Object.fromEntries(["A", "X", "Y", "FL"].map(name => [name, this.register(name)!]));
        const hit = await this.inspect(() => memoryAccess(this.client, bytes, regs)).catch(() => undefined);
        if (hit && hit.addr !== null && hit.store !== null) {
          this.executingStore = { address: hit.addr, pc, value: hit.store, location: this.findSourceForAddress(pc),
            next: (pc + disassemble6502(bytes, pc, 1)[0].bytes.length) & 65535 };
        }
      }
      if (req.command === "stepIn" || (op !== undefined && op !== 0x20 && op !== 0x00))
        this.clock.begin(this.register("LIN"), this.register("CYC"), this.ntsc);
      this.stackHistory.begin({
        pc, sp, op,
        returnsTo: req.command === "next" && op === 0x20 ? { pc: (pc + 3) & 65535, sp } : undefined,
        a: this.register("A"), x: this.register("X"), y: this.register("Y"),
        p: this.register("FL") ?? this.register("P"),
      });
    } else {
      this.stackHistory.clear();
    }
    this.isStepping = true;
    try {
      await this.leaveStop(() => this.runFromStop(advance));
    } catch (err) {
      this.isStepping = false;
      this.executingStore = undefined;
      this.clock.reset();
      this.stackHistory.clear();
      this.hasAbandonedStep = hasAbandonedStep;
      throw err;
    }
    this.sendResponse(req);
  }

  private wireClientEvents(): void {
    this.client.on("registers", (regs: Map<number, number>) => {
      this.latestRegs = regs;
      this.syncPcFromRegs();
    });

    this.client.on("jam",(pc:number)=>this.consoleOut("CPU JAM at "+hex4(pc),"stderr"));
    this.client.on("cleanupError",(error)=>this.consoleOut(String(error),"stderr"));
    this.client.on("checkpoint", (info: ViceCheckpointInfo) => {
      if (info.currentlyHit && info.stopWhenHit) {
        this.hits.push(info.id);
      }
    });

    this.client.on("stopped", (pc: number) => {
      this.currentPc = pc & 0xffff;
      const { hits, retry } = this;
      this.hits = [];
      const isOurs = this.inspections > 0 && hits.length === 0 && !this.stepEndedByHit;
      if (this.isPaused || isOurs) {
        return;
      }
      this.retry = undefined;
      if (retry && hits.length > 0 && hits.every((id) => retry.checkpointIds.has(id))) {
        this.goOnSoon(retry.run);
        return;
      }
      if (hits.length === 0 && this.hasAbandonedStep) {
        this.hasAbandonedStep = false;
        this.goOnSoon(() => this.resumeProgram());
        return;
      }

      const stopping = hits.filter(id=>{
        const raster=this.rasterStops.get(id);
        if(raster){
          // Re-arm only after the beam leaves the requested line. The second
          // condition is internal and must not increment the user's hit count.
          raster.waiting=!raster.waiting;
          const condition=raster.waiting?"RL != "+hex4(raster.line):raster.condition;
          void this.client.setCondition(id,condition).catch(e=>this.consoleOut(String(e),"stderr"));
          if(!raster.waiting)return false;
        }
        return this.rules.get(id)?.stop(hex4(this.currentPc),text=>this.consoleOut(text))??true;
      });
      if (hits.length && !stopping.length && !this.isStepping) {
        this.goOnSoon(() => this.resumeProgram());
        return;
      }
      if(this.replayStop!==undefined && stopping.includes(this.replayStop)){
        const id=this.replayStop;this.replayStop=undefined;
        void this.deleteCheckpoints([id]).catch(e=>this.consoleOut(String(e)));
      }
      const stop = this.describeStop(stopping);
      this.isStepping = false;
      if (this.isConfigured) {
        this.announceStop(stop);
      } else if (hits.length > 0) {
        this.pendingStop = stop;
      }
    });

    this.client.on("resumed", () => {
      if(this.tracing)return;
      this.capture.invalidateUndo();
      this.hits = [];
      this.pendingStop = undefined;
      if (!this.isPaused) {
        return;
      }
      this.stackHistory.clear();
      // Not by us: the user left VICE's own monitor, for example
      this.isPaused = false;
      if (this.unannounced) {
        this.unannounced = undefined;
      } else {
        this.sendEvent("continued", { threadId: 1, allThreadsContinued: true });
      }
    });

    this.client.on("close", () => {
      if (!this.shuttingDown) {
        this.consoleOut("VICE binary monitor disconnected.");
        this.endSession();
      }
    });
  }

  /** Why the program stopped, given the checkpoints that VICE reported. */
  private describeStop(hits: number[]): Stop {
    if (hits.length === 0) {
      const { stepEndedByHit } = this;
      this.stepEndedByHit = undefined;
      // "pause": for example, the user opened VICE's own monitor
      const reason = this.isStepping ? "step" : "pause";
      return {
        ...(stepEndedByHit ?? { reason, breakpointIds: [] }),
        isStepEnd: this.isStepping || stepEndedByHit !== undefined,
      };
    }

    const label = cpuBank(this.currentPc, this.port) === "RAM" ? this.program.symByAddr.get(this.currentPc) : undefined;
    this.consoleOut(
      `Hit checkpoint ${hits.map((id) => `#${id}`).join(", ")} at ${hex4(this.currentPc)}${label ? ` (${label})` : ""}`,
    );
    const isEntry = this.entryCheckpointId !== undefined && hits.includes(this.entryCheckpointId);
    if (isEntry) {
      this.checkpoints.delete(this.entryCheckpointId!); // it was temporary
      this.entryCheckpointId = undefined;
    }
    const breakpointIds = hits
      .map((id) => this.breakpointIdByCheckpoint.get(id))
      .filter((id) => id !== undefined);
    const stop: Stop = { reason: isEntry ? "entry" : "breakpoint", breakpointIds };
    stop.points = hits.flatMap(id => {
      const point = this.checkpoints.get(id);
      return point ? [point] : [];
    });
    if (this.runTarget && hits.includes(this.runTarget.id)) stop.description = this.runTarget.label;
    this.stepEndedByHit = this.isStepping || this.hasAbandonedStep ? stop : undefined;
    this.hasAbandonedStep = false;
    return stop;
  }

  private syncPcFromRegs(): void {
    const pcId = this.regIdByName.get("PC");
    if (pcId !== undefined && this.latestRegs.has(pcId)) {
      this.currentPc = this.latestRegs.get(pcId)! & 0xffff;
    }
  }

  private async build(entryPath: string): Promise<BuildResult> {
    this.consoleOut(`Building ${path.basename(entryPath)}...`);
    const entryUri = vscode.Uri.file(entryPath);
    const result = await buildDropkickProject(
      entryPath,
      getDropkickConfig(entryUri),
      this.wasmHost,
      this.output,
      getWorkspaceRoot(entryUri),
    );
    this.publishDiagnostics(result.diagnostics);
    if (!result.ok) {
      const [first] = result.diagnostics;
      throw new Error(
        `Dropkick build failed (${result.diagnostics.length} error(s))${first ? `: ${first.message}` : ""}`,
      );
    }
    if (!result.prgPath) {
      throw new Error("The build wrote no `.prg` file to debug.");
    }
    return result;
  }

  private assertNotEnded(): void {
    if (this.shuttingDown) {
      throw new Error("The debug session has ended.");
    }
  }

  private async handleLaunch(req: DapRequest, cfg: DropkickDebugLaunchConfig): Promise<void> {
    this.launchConfig = cfg;
    this.attachedOnly = false;

    const target = cfg.program || (cfg.prg ? undefined : resolveEntryFile(getDropkickConfig()));
    if (!target && !cfg.prg) {
      throw new Error("No Dropkick `.asm` file specified for debug launch.");
    }
    const isPrg = target?.toLowerCase().endsWith(".prg");
    this.entryAsmPath = isPrg ? undefined : target;
    const dropkickCfg = getDropkickConfig(target ? vscode.Uri.file(target) : undefined);

    this.ntsc=ntscArgs(dropkickCfg.viceArgs);
    const built =
      this.entryAsmPath && !cfg.skipBuild && !cfg.prg
        ? await this.build(this.entryAsmPath)
        : undefined;
    const prgPath =
      cfg.prg ??
      built?.prgPath ??
      (isPrg ? target! : getOutputPaths(target!, dropkickCfg).prgPath);
    const vsPath = built?.vsPath ?? prgPath.replace(/\.prg$/i, ".vs");
    const prgBytes = built?.prgBytes ?? new Uint8Array(await fs.readFile(prgPath));
    this.program = await this.loadProgram(prgPath, prgBytes, built);

    if (cfg.host && ![LOCAL_HOST, "localhost"].includes(cfg.host)) {
      this.consoleOut(`"host" only applies to attach; launching VICE on this computer instead.`);
    }
    const port = await findFreePort(cfg.port);
    this.assertNotEnded();
    this.consoleOut(`Launching VICE (x64sc) with binary monitor on ${LOCAL_HOST}:${port}...`);
    const vice = await launchViceForDebug(prgPath, vsPath, port, dropkickCfg, this.output,!!cfg.dropkickTest);
    this.viceProcess = vice;
    vice.once("exit", () => {
      if (!this.shuttingDown) {
        this.endSession();
      }
    });

    try {
      this.assertNotEnded();
      this.wireClientEvents();
      await this.client.connect(LOCAL_HOST, port, 40, 150);
      this.assertNotEnded();
      await this.initRegisters();
      if(cfg.dropkickTest){
 const test=cfg.dropkickTest;validateReplay(test,prgBytes);
 await synchronize(this.client);this.pendingStop=undefined;
 await injectPrg(this.client, prgBytes);
 for(const [a,n] of test.memory)await this.client.setMemory(a,Uint8Array.of(n));
 for(const [key,n] of Object.entries(initialRegisters(test.initial,test.start))){
 const id=this.regIdByName.get(key);if(id===undefined)throw Error("Missing VICE register "+key);
 await this.client.setRegister(id,n,0);
 }
 await this.refreshRegisters();
 // A temporary VICE checkpoint resumes the machine immediately on creation.
 // Stay stopped until the user continues from the injected test state.
 this.replayStop=await this.addCheckpoint(test.stop,CpuOp.Exec,false);
 }else await this.setEntryCheckpoint(prgBytes);
      this.assertNotEnded();
    } catch (err) {
      this.client.disconnect();
      await killVice(vice);
      throw err;
    }

    this.sendResponse(req);
    this.sendEvent("initialized");
  }

  private async handleAttach(req: DapRequest, cfg: DropkickDebugLaunchConfig): Promise<void> {
    this.launchConfig = cfg;
    this.attachedOnly = true;this.ntsc=ntscArgs(getDropkickConfig().viceArgs);

    const dropkickCfg = getDropkickConfig();
    const host = cfg.host || LOCAL_HOST;
    const port = cfg.port || dropkickCfg.viceBinaryMonitorPort;

    this.entryAsmPath = cfg.program || resolveEntryFile(dropkickCfg);
    this.program = await this.loadProgram(undefined, undefined);
    this.assertNotEnded();
    this.wireClientEvents();
    this.consoleOut(`Attaching to VICE binary monitor at ${host}:${port}...`);
    await this.client.connect(host, port, 10, 200);
    await this.initRegisters();
    this.assertNotEnded();

    this.sendResponse(req);
    this.sendEvent("initialized");
  }

  /** Stop where the program starts, when `stopOnEntry` is on. */
  private async setEntryCheckpoint(prgBytes?: Uint8Array): Promise<void> {
    const cfg = this.launchConfig;
    await this.removeEntryCheckpoint();
    if (this.attachedOnly || cfg?.stopOnEntry === false || cfg?.noDebug) {
      return;
    }
    const address = this.determineEntryAddress(cfg?.entryAddress, prgBytes);
    if (address === undefined) {
      return;
    }
    this.entryCheckpointId = await this.addCheckpoint(address, CpuOp.Exec, true);
    const label = this.program.symByAddr.get(address);
    this.consoleOut(`Entry breakpoint set at ${hex4(address)}${label ? ` (${label})` : ""}.`);
  }

  private async removeEntryCheckpoint(): Promise<void> {
    if (this.entryCheckpointId !== undefined) {
      await this.deleteCheckpoints([this.entryCheckpointId]);
      this.entryCheckpointId = undefined;
    }
  }

  private async addCheckpoint(
    address: number,
    cpuOperation: number = CpuOp.Exec,
    temporary = false,
    end = address,
  ): Promise<number> {
    this.assertNotEnded(); // so that the end of the session can remove all of them
    const setting = this.client
      .setCheckpoint(address, end, {
        stopWhenHit: true,
        enabled: true,
        cpuOperation,
        temporary,
      })
      .then(({ id }) => {
        this.checkpoints.set(id, { address, operation: cpuOperation, isExec: cpuOperation === CpuOp.Exec });
        return id;
      });
    this.settingCheckpoints.add(setting);
    try {
      return await setting;
    } finally {
      this.settingCheckpoints.delete(setting);
    }
  }

  private async deleteCheckpoints(ids: number[]): Promise<void> {
    for (const id of ids) {
      await this.client.deleteCheckpoint(id).catch((err) => {
        if (!(err instanceof ViceError)) {
          throw err; // no answer, so it can still be there
        }
        // It is gone: the user can delete it in VICE
      });
      this.checkpoints.delete(id);
      this.rules.delete(id);
      this.rasterStops.delete(id);
      this.breakpointIdByCheckpoint.delete(id);
    }
  }

  private async ioBank(){
    const id=(await this.client.banks()).get("io");
    if(id===undefined)throw Error("VICE has no I/O bank");
    return id;
  }
  private async initRegisters(): Promise<void> {
    this.ntsc=await this.client.videoStandard().catch(error=>{if(error instanceof ViceError)return this.ntsc;throw error;});
    this.regMeta = await this.client.getAvailableRegisters(0);
    this.regIdByName.clear();
    this.regMeta.forEach((meta) => {
      this.regIdByName.set(meta.name.toUpperCase(), meta.id);
    });
    await this.refreshRegisters();
  }

  private determineEntryAddress(
    explicit: string | number | undefined,
    prgBytes?: Uint8Array,
  ): number | undefined {
    if (explicit !== undefined) {
      if (typeof explicit === "string") {
        const { value } = this.findSymbol(explicit) ?? {};
        if (value !== undefined) {
          return value;
        }
      }
      const parsed = parseHexOrDecimal(explicit);
      if (parsed !== undefined) {
        return parsed;
      }
    }

    if (prgBytes) {
      const sysAddr = extractBasicUpstartTarget(prgBytes);
      if (sysAddr !== undefined) {
        return sysAddr;
      }
    }

    for (const candidate of ["start", "main", "init", "entry", "Start", "Main"]) {
      const addr = this.findSymbol(candidate)?.value;
      // A program can write several files, and the symbols of all of them are together
      const { lineMap } = this.program;
      if (addr !== undefined && (!lineMap || lineMap.locate(addr))) {
        return addr;
      }
    }

    if (prgBytes && prgBytes.length >= 2) {
      const loadAddr = prgBytes[0] | (prgBytes[1] << 8);
      if (loadAddr !== 0x0801) {
        return loadAddr;
      }
    }

    return undefined;
  }

  /**
   * Find the symbols and source lines of a program. The lines come from the bundled assembler, so
   * they are only used if one of the files that it makes is the same as the one in VICE. The same
   * goes for symbols, except those that were written together with the PRG.
   */
  private async loadProgram(
    prgPath: string | undefined,
    prgBytes: Uint8Array | undefined,
    built?: Pick<BuildResult,"assembly"|"symText">,defer=false,
  ): Promise<Program> {
    this.docIndexes.clear();
    const program: Program = { ...noProgram(),image:prgBytes,buildId:prgBytes?createHash("sha256").update(prgBytes).update(JSON.stringify(getDropkickConfig(this.entryAsmPath?vscode.Uri.file(this.entryAsmPath):undefined))).digest("hex"):undefined, prgPath };

    let symText = built?.symText;
    if (!built && prgPath) {
      symText = await fs.readFile(prgPath.replace(/\.prg$/i, ".sym"), "utf8").catch(() => undefined);
    }
    let symbols = symText === undefined ? undefined : parseSymFile(symText).flat;

    if (this.entryAsmPath) {
      const entryUri = vscode.Uri.file(this.entryAsmPath);
      const config = getDropkickConfig(entryUri);
      const result = built?.assembly ?? await this.wasmHost.assemble(
        this.entryAsmPath,
        config,
        getWorkspaceRoot(entryUri),
      );
      const paths = getOutputPaths(this.entryAsmPath, config);
      const lineTable = result.ok ? findLineTable(result, paths, prgPath, prgBytes) : undefined;
      if (lineTable) {
        program.lineMap = new LineMap(lineTable);
        symbols = result.parsedSym.flat;
        program.assembly=result;
        if(prgBytes&&result.session)program.buildId=result.session.id;
        program.publish=()=>this.symbolRegistry.update({
          session:result.session, entryPath: result.entryPath,
          files: result.loadedFiles,
          snapshot: result.snapshot && { ...result.snapshot, lines: lineTable },
          symbols,
        });
        if(!defer)program.publish();
      } else {
        const reason = result.ok
          ? "it makes a different program than the one in VICE"
          : (result.diagnostics[0]?.message ?? "it could not assemble the program");
        this.consoleOut(
          `No source line information from the bundled assembler: ${reason}. ${
            symbols
              ? "Breakpoints only work on lines with a label."
              : "Without a symbol file, breakpoints in the source don't work either."
          }`,
          "stderr",
        );
      }
    }

    symbols?.forEach((addr, name) => {
      program.symbols.set(name, addr);
      if (!program.symByAddr.has(addr)) {
        program.symByAddr.set(addr, name);
      }
    });
    return program;
  }

  private async patchPaused(undo:boolean){
 const old=this.program,entry=this.entryAsmPath;
 if(!this.isPaused||this.attachedOnly||!entry||!old.image||!old.assembly?.prg||!sameBytes(old.image,old.assembly.prg))throw Error("Pause a locally assembled default PRG first");
 let next=this.undoPatch;
 if(!undo){
 const uri=vscode.Uri.file(entry);
 const assembly=await this.wasmHost.assemble(entry,getDropkickConfig(uri),getWorkspaceRoot(uri));
 if(!assembly.ok||!assembly.prg)throw Error(assembly.diagnostics[0]?.message??"Missing default PRG");
 next=await this.loadProgram(old.prgPath,assembly.prg,{assembly,symText:assembly.symText},true);
 }
 if(!next?.image||!next.assembly)throw Error("No compatible patch available");
 function layout(program:Program){
 const s=program.assembly?.snapshot;
 if(!s||s.truncated)throw Error("Complete source map required");
 const blocks=s.blocks.filter(b=>!b.virtual).sort((a,b)=>a.start-b.start);
 if(blocks.some((b,n)=>n&&blocks[n-1].start+blocks[n-1].size>b.start))throw Error("Overlapping blocks");
 return JSON.stringify([blocks.map(b=>[b.start,b.size,b.segment]),s.emissions.map(e=>[e.address,e.bytes.length])]);
 }
 if(layout(old)!==layout(next))throw Error("Layout changed. Restart to apply.");
 const updated=next;
 await this.refreshRegisters();
 const count=await patchRam(this.client,old.image,next.image,this.currentPc,async()=>{
 this.program=updated;
 try{await this.refreshBreakpoints();updated.publish?.()}
 catch(e){this.program=old;old.publish?.();await this.refreshBreakpoints();throw e}
 });
 this.undoPatch=undo?undefined:old;
 this.capture.dispose();
 this.stackHistory.clear();
 return count;
 }
  private async handleConfigurationDone(req: DapRequest): Promise<void> {
    this.sendResponse(req);
    this.isConfigured = true;
    if (this.attachedOnly||this.launchConfig?.dropkickTest) {
      this.announceStop({ reason: "pause", breakpointIds: [] });
    } else if (this.pendingStop) {
      this.announceStop(this.pendingStop);
    } else {
      await this.goOn();
    }
  }

  private async handleSetBreakpoints(req: DapRequest): Promise<void> {
    const source = req.arguments?.source as { path?: string } | undefined;
    const requested = (req.arguments?.breakpoints as SourceBreakpointArg[] | undefined) ?? [];
    if (!source?.path) {
      this.sendResponse(req, { breakpoints: [] });
      return;
    }

    const file = normalizePosixPath(source.path);
    const old = this.sourceBreakpoints.get(file);
    const group = {
      requested,
      ids: requested.map(() => this.nextBreakpointId++),
      checkpointIds: old?.checkpointIds ?? [],
    };
    this.sourceBreakpoints.set(file, group);
    this.sendResponse(req, {
      breakpoints: await this.syncBreakpoints(group, (bp) => this.resolveLine(file, bp.line)),
    });
  }

  private async handleSetFunctionBreakpoints(req: DapRequest): Promise<void> {
    const requested = (req.arguments?.breakpoints as FunctionBreakpointArg[] | undefined) ?? [];
    this.functionBreakpoints = {
      requested,
      ids: requested.map(() => this.nextBreakpointId++),
      checkpointIds: this.functionBreakpoints.checkpointIds,
    };
    this.sendResponse(req, {
      breakpoints: await this.syncBreakpoints(this.functionBreakpoints, (bp) =>
        this.resolveFunction(bp.name.trim()),
      ),
    });
  }

  /** Replace the checkpoints of a group and describe the result for each breakpoint. */
  private async syncBreakpoints<T extends Options>(
    group: BreakpointGroup<T>,
    resolve: (breakpoint: T) => BreakpointTarget | Promise<BreakpointTarget>,
  ): Promise<Array<Record<string, unknown>>> {
    await this.deleteCheckpoints(group.checkpointIds);
    group.checkpointIds = [];

    const results: Array<Record<string, unknown>> = [];
    for (const [index, breakpoint] of group.requested.entries()) {
      const id = group.ids[index];
      const { line, addresses, message } = await resolve(breakpoint);
      const pending: number[] = [];
      try {
        const rule = new HitRule(breakpoint);
        const raster = "name" in breakpoint ? rasterLine(String(breakpoint.name)) : undefined;
        if(raster!==undefined && raster>=geometry(this.ntsc).lines)throw Error("Raster lines end at "+(geometry(this.ntsc).lines-1));
        const data = "dataId" in breakpoint ? breakpoint as DataBreakpoint : undefined;
        const operation = "name" in breakpoint && /^write:/i.test(String(breakpoint.name))?CpuOp.Store:!data ? CpuOp.Exec : data.accessType === "read" ? CpuOp.Load :
          data.accessType === "readWrite" ? CpuOp.Load | CpuOp.Store : CpuOp.Store;
        const conditions = [raster === undefined ? undefined : "RL == " + hex4(raster),
          breakpoint.condition?.trim()].filter(Boolean);
        const source = "line" in breakpoint || ("name" in breakpoint && operation === CpuOp.Exec
          && raster === undefined && parseHexOrDecimal(String(breakpoint.name)) === undefined);
        for (const address of addresses ?? []) {
          const guards = [...conditions, source ? ramCondition(address) : undefined].filter(Boolean);
          const condition = guards.length > 1 ? guards.map(s => "(" + s + ")").join(" && ") : guards[0];
          const checkpointId = await this.addCheckpoint(address, operation, false, raster === undefined ? address : 65535);
          pending.push(checkpointId);
          const point = this.checkpoints.get(checkpointId)!;
          point.line = raster;
          if (!point.isExec) point.last = await observedByte(this.client, address);
          if (condition) await this.client.setCondition(checkpointId, condition);
          if(raster!==undefined && condition)this.rasterStops.set(checkpointId,{condition,line:raster,waiting:false});
          this.rules.set(checkpointId, rule);
          this.breakpointIdByCheckpoint.set(checkpointId, id);
        }
        group.checkpointIds.push(...pending);
      } catch (error) {
        await this.deleteCheckpoints(pending);
        results.push({ id, verified: false, message: String(error) });
        continue;
      }
      results.push({
        id,
        verified: addresses !== undefined,
        ...(line !== undefined ? { line } : {}),
        ...(message ? { message } : {}),
        ...(addresses ? { instructionReference: memoryRef(addresses[0]) } : {}),
      });
    }
    return results;
  }

  /** Set all breakpoints again after the program changed, and tell VS Code where they are now. */
  private async refreshBreakpoints(): Promise<void> {
    const results: Array<Record<string, unknown>> = [];
    for (const [file, group] of this.sourceBreakpoints) {
      results.push(...(await this.syncBreakpoints(group, (bp) => this.resolveLine(file, bp.line))));
    }
    results.push(
      ...(await this.syncBreakpoints(this.functionBreakpoints, (bp) =>
        this.resolveFunction(bp.name.trim()),
      )),
    );
    results.forEach((breakpoint) =>
      this.sendEvent("breakpoint", { reason: "changed", breakpoint }),
    );
  }

  private resolveFunction(name: string): BreakpointTarget {
    const io=/^write:\$([a-f0-9]{4})$/i.exec(name);
    if(io)return {addresses:[parseInt(io[1],16)]};
    if (rasterLine(name) !== undefined) return { addresses: [0] };
    const { value, message } = this.findSymbol(name) ?? { value: parseHexOrDecimal(name) };
    return value === undefined
      ? { message: message ?? `Unknown symbol or address '${name}'` }
      : { addresses: [value & 0xffff] };
  }

  /**
   * Find a symbol as the source would in `index` at a 0-based `line`, or from the root. A name of
   * something in another scope also works, if there is only one.
   */
  private findSymbol(rawName: string, index?: DocumentIndex, line = 0): FoundSymbol | undefined {
    const { symbols } = this.program;
    const isRoot = rawName.startsWith("@");
    const name = isRoot ? rawName.slice(1) : rawName;
    const visible = index && !isRoot ? resolveVisibleSymbol(name, index, line) : undefined;
    if (visible?.isLocal) {
      return { name, message: `The address of '${name}' is not known, because it is local` };
    }
    if (visible) {
      const value = symbols.get(visible.fullName);
      return value === undefined ? undefined : { name: visible.fullName, value };
    }
    // It can also be in the same scope of another file
    const scope = isRoot ? [] : (index?.lineScopes[line] ?? []);
    const fullName = Array.from({ length: scope.length + 1 }, (_, up) =>
      [...scope.slice(0, scope.length - up), name].join("."),
    ).find((key) => symbols.has(key));
    if (fullName !== undefined) {
      return { name: fullName, value: symbols.get(fullName) };
    }
    const sameName = Array.from(symbols.keys()).filter((key) => key.endsWith(`.${name}`)).sort();
    if (sameName.length > 1) {
      const names = sameName.slice(0, MAX_NAMED_CHOICES).join(", ");
      const more = sameName.length > MAX_NAMED_CHOICES ? ", ..." : "";
      return { name, message: `There are several '${name}': ${names}${more}. Use the full name` };
    }
    return sameName.length === 1
      ? { name: sameName[0], value: symbols.get(sameName[0]) }
      : undefined;
  }

  /** The value of a symbol, as seen from where the program stopped, or of a number. */
  private async evaluateOperand(text: string): Promise<{ name?: string; value: number } | undefined> {
    const location = this.isPaused ? this.findSourceForAddress(this.currentPc) : undefined;
    const index = location && (await this.getDocumentIndex(location.file));
    const symbol = this.findSymbol(text, index, location && location.line - 1);
    if (symbol?.message) {
      throw new Error(`${symbol.message}.`);
    }
    const value = symbol?.value ?? parseHexOrDecimal(text);
    return value === undefined ? undefined : { name: symbol?.name, value };
  }

  /** Like `evaluateOperand`, but only for something that is an address. */
  private async evaluateAddress(text: string): Promise<number | undefined> {
    const value = (await this.evaluateOperand(text))?.value;
    if (value !== undefined && !isAddress(value)) {
      throw new Error(`'${text}' is ${value}, which is not a C64 address.`);
    }
    return value;
  }

  /** Find the addresses of a 1-based source line. */
  private async resolveLine(file: string, line: number): Promise<BreakpointTarget> {
    const index = await this.getDocumentIndex(file);
    if (this.program.lineMap) {
      // Don't slide from a macro that is never called to unrelated code after it
      const routine = index?.flat.find(
        ({ kind, line: start, endLine }) =>
          (kind === "macro" || kind === "pseudocommand" || kind === "function") &&
          start < line - 1 &&
          line - 1 <= endLine,
      );
      const found = this.program.lineMap.addressesFor(file, line, routine && routine.endLine + 1);
      if (!found) {
        return { line, message: "No code in the program comes from this line" };
      }
      return {
        line: found.line,
        addresses: found.addresses,
        ...(found.truncated
          ? { message: `Only set on the first ${found.addresses.length} copies of this line` }
          : {}),
      };
    }

    const label = index?.flat.find(
      (decl) =>
        decl.kind === "label" && decl.line === line - 1 && decl.isCodeLabel && !decl.isLocal,
    );
    const address = label && this.program.symbols.get(label.fullName);
    return address === undefined
      ? { line, message: "Could not map this line to a C64 address" }
      : { line, addresses: [address & 0xffff] };
  }

  private async getDocumentIndex(file: string): Promise<DocumentIndex | undefined> {
    const known = this.docIndexes.get(file);
    if (known) {
      return known;
    }
    const open = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.scheme === "file" && normalizePosixPath(doc.uri.fsPath) === file,
    );
    const text = open?.getText() ?? (await fs.readFile(file, "utf8").catch(() => undefined));
    if (text === undefined) {
      return undefined;
    }
    const index = indexSourceDocument(file, text);
    this.docIndexes.set(file, index);
    return index;
  }

  private register(name: string) {
    return this.latestRegs.get(this.regIdByName.get(name) ?? -1);
  }

  private async readStack(): Promise<StackReport> {
    const pc = this.currentPc;
    const sp = this.register("SP");
    const top = { frames: [{ pc }], sp };
    if (!this.isPaused || this.shuttingDown || sp === undefined || sp === 255) return top;
    if (this.stackReport) return this.stackReport;
    try {
      const report = await this.inspect(() => inspectStack(this.client, this.stackCode(), pc, sp, this.stackHistory.saved));
      this.stackReport = report;
      return report;
    } catch (error) {
      // A monitor read failure must never prevent navigation to the paused instruction.
      return { ...top, error: String(error) };
    }
  }

  private stackCode() {
    const snapshot = this.program.assembly?.snapshot;
    return this.program.stackCode ??= new StackCode(this.program.symByAddr, snapshot?.emissions, snapshot?.source);
  }

  private async handleStackTrace(req: DapRequest): Promise<void> {
    const frames = stackFrames(await this.readStack(), this.stackCode(), this.program.lineMap, pc => cpuBank(pc, this.port));
    const start = Math.max(0, Number(req.arguments?.startFrame ?? 0));
    const count = Number(req.arguments?.levels ?? 0);
    this.sendResponse(req, {
      stackFrames: frames.slice(start, count > 0 ? start + count : undefined),
      totalFrames: frames.length,
    });
  }

  private visibleSymbols() {
    return new Map([...this.program.symByAddr].filter(([address]) => cpuBank(address, this.port) === "RAM"));
  }

  private findSourceForAddress(address: number): MappedLocation | undefined {
    return cpuBank(address, this.port) === "RAM" ? this.program.lineMap?.locate(address) : undefined;
  }

  private async handleCpuLocation(req: DapRequest) {
    const target = req.arguments?.target;
    if (!this.isPaused) throw Error("Pause VICE to navigate to a register.");
    if (target !== "PC" && ![...vectors, ...hooks].some(vector => vector.name === target)) throw Error("Unknown CPU target");
    const address = target === "PC" ? this.currentPc :
      hooks.some(row => row.name === target) ? (await readHooks(this.client)).find(row => row.name === target)!.target :
      (await readVectors(this.client)).find(vector => vector.name === target)!.target;
    const location = await visibleSource(this.client, address, this.findSourceForAddress(address));
    if (location) return this.sendResponse(req, { address: hex4(address), location });

    // A ROM handler or a PRG without a source map still has inspectable code.
    const bytes = await this.readRange(address, Math.min(FULL_MEMORY, address + 96));
    if (!bytes.length) throw Error("VICE could not read the target address.");
    const disassembly = disassemble6502(bytes, address, 32).map(ins =>
      hex4(ins.address) + "   " + ins.bytesHex.padEnd(8) + "  " + ins.text);
    this.sendResponse(req, { address: hex4(address), disassembly });
  }

  private async handleVariables(req: DapRequest): Promise<void> {
    const ref = Number(req.arguments?.variablesReference ?? 0);

    if (ref === SCOPE_REGS) {
      if (this.client.isConnected() && this.isPaused) {
        try {
          this.latestRegs = await this.client.getRegisters(0);
          this.syncPcFromRegs();
        } catch {
          // Keep cached registers
        }
      }

      const variables: Array<Record<string, unknown>> = this.regMeta.map((meta) => {
        const val = this.latestRegs.get(meta.id) ?? 0;
        const upper = meta.name.toUpperCase();
        let formatted: string;
        if (upper === "FL") {
          formatted = `${hex2(val)} (${decode6502Flags(val)})`;
        } else if (meta.bits > 8) {
          formatted = `${hex4(val)} (${val})`;
        } else {
          formatted = `${hex2(val)} (${val})`;
        }
        return {
          name: meta.name,
          value: formatted,
          variablesReference: 0,
          ...(upper === "PC" ? { memoryReference: memoryRef(val), ...jumpContext("PC") } : {}),
        };
      });

      const live = this.isPaused && this.client.isConnected()
        ? await readVectors(this.client).catch(() => undefined) : undefined;
      for (const { name, address } of vectors) {
        const target = live?.find(vector => vector.name === name)?.target;
        variables.push({
          name,
          type: (name === "IRQ" ? "IRQ/BRK" : name) + " vector at " + hex4(address),
          value: target === undefined ? "Unavailable" : hex4(target),
          presentationHint: { attributes: ["readOnly"] },
          variablesReference: 0,
          ...(target === undefined ? {} : {
            ...jumpContext(name),
            memoryReference: memoryRef(target),
            evaluateName: "word(" + hex4(address) + ")",
          }),
        });
      }
      if (live) {
        const software = await readHooks(this.client).catch(() => []);
        for (const hook of software) {
          const vector = live.find(row => row.name === hook.vector)!;
          const routed = vector.target === hook.rom && cpuBank(hook.rom, this.port) === "KERNAL ROM";
          const symbol = cpuBank(hook.target, this.port) === "RAM" && this.program.symByAddr.get(hook.target);
          variables.push({
            name: hook.name,
            value: (routed ? hex4(vector.target) + " → " : "") + hex4(hook.address) + " → " + hex4(hook.target)
              + (symbol ? " " + symbol : "") + (routed ? "" : " (RAM hook)"),
            ...jumpContext(hook.name), memoryReference: memoryRef(hook.target),
            presentationHint: { attributes: ["readOnly"] }, variablesReference: 0,
          });
        }
        const vic = await this.ioBank().then(io => this.client.getMemory(0xd019, 0xd01a, 0, io, false)).catch(() => undefined);
        if (vic?.length === 2) {
          ["VIC IRQ pending", "VIC IRQ enabled"].forEach((name, i) => variables.push({
            name, value: hex2(vic[i]) + " " + irqBits(vic[i]), variablesReference: 0,
            presentationHint: { attributes: ["readOnly"] },
          }));
        }
      }
      this.sendResponse(req, { variables });
      return;
    }

    const registers = chips.get(ref);
    if (registers || ref === SCOPE_WATCHES) {
      const variables: Array<Record<string, unknown>> = [];
      const add = (address: number, name: string, value: number) => variables.push({
        name: hex4(address) + " " + name, value: hex2(value) + " (%" + value.toString(2).padStart(8,"0") + ")",
        memoryReference: memoryRef(address), variablesReference: 0,
      });
      const io=registers?await this.ioBank():0;
      for (const { base, size, name } of registers ?? []) {
        const bytes = await this.client.getMemory(base, base+size-1, 0, io, false);
        bytes.forEach((value, n) => add(base+n, name + " " + hex2(n), value));
      }
      if (!registers) {
        const scope = this.entryAsmPath ? vscode.Uri.file(this.entryAsmPath) : undefined;
        const watches = vscode.workspace.getConfiguration("dropkick", scope).get<string[]>("vice.memoryWatches", []);
        for (const watch of new Set([...watches, ...this.mapWatches])) {
          const match=/^(.+?)\[(\d+)\]$/.exec(watch);
          const base=match?.[1]??watch;
          const address = variableAddress(base) ?? this.findSymbol(base)?.value;
          if (address !== undefined && isAddress(address)) {
            const length=match?Math.min(256,Number(match[2]),65536-address):1;
            if(length)(await this.client.getMemory(address,address+length-1,0,0,false)).forEach((value,n)=>add(address+n,match?base+"["+n+"]":watch,value));
          } else variables.push({ name:watch, value:"Unresolved", variablesReference:0 });
        }
      }
      this.sendResponse(req, { variables });
      return;
    }
    if (ref === SCOPE_HARDWARE) {
      const variables: Array<Record<string, unknown>> = [];
      const io=await this.ioBank();
      for (const reg of VIC_CIA_WATCH_REGS) {
        try {
          const data = await this.client.getMemory(reg.addr, reg.addr, 0, io, false);
          const val = data[0] ?? 0;
          variables.push({
            name: reg.name,
            value: `${hex2(val)} (%${val.toString(2).padStart(8, "0")})`,
            variablesReference: 0,
            memoryReference: memoryRef(reg.addr),
          });
        } catch {
          // Ignore individual read errors
        }
      }
      this.sendResponse(req, { variables });
      return;
    }

    if (ref === SCOPE_SYMBOLS || ref >= SCOPE_SYMBOL_PAGES) {
      const entries = Array.from(this.program.symbols).sort(([, a], [, b]) => a - b);
      if (ref === SCOPE_SYMBOLS && entries.length > SYMBOLS_PER_PAGE) {
        const pages = Array.from({ length: Math.ceil(entries.length / SYMBOLS_PER_PAGE) }, (_, i) =>
          entries.slice(i * SYMBOLS_PER_PAGE, (i + 1) * SYMBOLS_PER_PAGE),
        );
        const variables = pages.map((page, i) => ({
          name: `${formatValue(page[0][1])} - ${formatValue(page[page.length - 1][1])}`,
          value: `${page.length} symbols`,
          variablesReference: SCOPE_SYMBOL_PAGES + i,
        }));
        this.sendResponse(req, { variables });
        return;
      }

      const first = ref === SCOPE_SYMBOLS ? 0 : (ref - SCOPE_SYMBOL_PAGES) * SYMBOLS_PER_PAGE;
      const variables = entries.slice(first, first + SYMBOLS_PER_PAGE).map(([name, value]) => ({
        name,
        value: isAddress(value) ? `${hex4(value)} (${value})` : String(value),
        variablesReference: 0,
        ...(isAddress(value) ? { memoryReference: memoryRef(value) } : {}),
      }));
      this.sendResponse(req, { variables });
      return;
    }

    if (ref === SCOPE_STACK_ANALYSIS) {
      const variables = stackDiagnostics(await this.readStack(), this.stackCode(), pc => cpuBank(pc, this.port));
      this.sendResponse(req, { variables });
      return;
    }

    if (ref === SCOPE_STACK) {
      const spId = this.regIdByName.get("SP");
      const sp = (spId !== undefined ? this.latestRegs.get(spId) : 0xff) ?? 0xff;
      const stackMem = this.stackReport?.page ?? await this.client.getMemory(0x0100, 0x01ff, 0, 0, false);
      const variables: Array<Record<string, unknown>> = [];
      for (let off = (sp & 0xff) + 1; off <= 0xff; off += 1) {
        const val = stackMem[off] ?? 0;
        variables.push({
          name: hex4(0x0100 + off),
          value: `${hex2(val)} (${val})`,
          variablesReference: 0,
          memoryReference: memoryRef(0x0100 + off),
        });
      }
      this.sendResponse(req, { variables });
      return;
    }

    if (ref === SCOPE_ZEROPAGE) {
      const zp = await this.client.getMemory(0x0002, 0x00ff, 0, 0, false);
      const variables: Array<Record<string, unknown>> = [];
      for (let i = 0; i < zp.length; i += 1) {
        const addr = 2 + i;
        if (zp[i] !== 0) {
          variables.push({
            name: hex2(addr),
            value: `${hex2(zp[i])} (${zp[i]})`,
            variablesReference: 0,
            memoryReference: memoryRef(addr),
          });
        }
      }
      this.sendResponse(req, { variables });
      return;
    }

    this.sendResponse(req, { variables: [] });
  }

  private async handleSetVariable(req: DapRequest): Promise<void> {
    const ref = Number(req.arguments?.variablesReference ?? 0);
    const name = String(req.arguments?.name ?? "");
    const rawVal = String(req.arguments?.value ?? "");

    if (ref === SCOPE_REGS) {
      if (vectors.some(v => v.name === name.toUpperCase())) throw Error("Hardware vectors are read-only");
      const regId = this.regIdByName.get(name.toUpperCase());
      const parsed = parseHexOrDecimal(rawVal);
      if (regId === undefined || parsed === undefined) {
        throw new Error(`Invalid register '${name}' or value '${rawVal}'`);
      }
      this.latestRegs = await this.client.setRegister(regId, parsed, 0);
      if (["PC", "SP"].includes(name.toUpperCase())) this.stackHistory.clear();
      this.syncPcFromRegs();
      await this.edited();
      const meta = this.regMeta.find((m) => m.id === regId);
      const formatted = meta && meta.bits > 8 ? hex4(parsed) : hex2(parsed);
      this.sendResponse(req, { value: formatted });
      return;
    }

    if(ref===SCOPE_WATCHES||ref===SCOPE_ZEROPAGE){
 const addr=variableAddress(name.split(" ")[0]),val=parseHexOrDecimal(rawVal);
 if(!this.isPaused||addr===undefined||addr<2||addr>65535||val===undefined||val<0||val>255)throw Error("Pause and select a resolved byte watch");
 await this.client.setMemory(addr,Uint8Array.of(val),0,0,false);
 await this.edited();
 this.sendResponse(req,{value:hex2(val)});return;
 }
 throw Error("Edit a CPU register or memory watch");
  }

  private async handleEvaluate(req: DapRequest): Promise<void> {
    const expr = String(req.arguments?.expression ?? "").trim();
    if (!expr) {
      this.sendResponse(req, { result: "", variablesReference: 0 });
      return;
    }

    // VS Code also evaluates the word under the mouse and watches. Those must not have effects,
    // so that hovering a label called `reset` does not reset the machine.
    if (req.arguments?.context === "repl" && (await this.runConsoleCommand(req, expr))) {
      return;
    }

    // Register lookup (A, X, Y, PC, SP, FL, LIN, CYC)
    const regId = this.regIdByName.get(expr.toUpperCase());
    if (regId !== undefined) {
      if (Number(req.arguments?.frameId) > 1) throw Error("Select the paused frame to inspect live registers");
      const val = this.latestRegs.get(regId) ?? 0;
      const meta = this.regMeta.find((m) => m.id === regId);
      const formatted = meta && meta.bits > 8 ? `${hex4(val)} (${val})` : `${hex2(val)} (${val})`;
      this.sendResponse(req, {
        result: formatted,
        variablesReference: 0,
        memoryReference: memoryRef(val),
      });
      return;
    }

    // Dereference byte `*$d020` or 16-bit word `word($0314)`
    const wordMatch = /^word\((.+)\)$/i.exec(expr);
    if (wordMatch) {
      const addr = await this.evaluateAddress(wordMatch[1].trim());
      if (addr !== undefined) {
        const bytes = await this.readWordBytes(addr);
        const word = (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
        this.sendResponse(req, {
          result: `${hex4(word)} (${word}) @ ${hex4(addr)}`,
          variablesReference: 0,
          memoryReference: memoryRef(word),
        });
        return;
      }
    }

    if (expr.startsWith("*")) {
      const addr = await this.evaluateAddress(expr.slice(1).trim());
      if (addr !== undefined) {
        const bytes = await this.client.getMemory(addr, addr, 0, 0, false);
        const val = bytes[0] ?? 0;
        this.sendResponse(req, {
          result: `${hex2(val)} (${val}, %${val.toString(2).padStart(8, "0")})`,
          variablesReference: 0,
          memoryReference: memoryRef(addr),
        });
        return;
      }
    }

    // Symbol or address lookup -> shows address AND live byte at that address
    const operand = await this.evaluateOperand(expr);
    if (operand) {
      const { name, value } = operand;
      const label = name && name !== expr ? `${name}: ` : ""; // which one a short name means
      if (!isAddress(value)) {
        this.sendResponse(req, { result: `${label}${value}`, variablesReference: 0 });
        return;
      }
      const bytes = await this.readWordBytes(value);
      const b0 = bytes[0] ?? 0;
      const w = b0 | ((bytes[1] ?? 0) << 8);
      this.sendResponse(req, {
        result: `${label}${hex4(value)} -> byte ${hex2(b0)}, word ${hex4(w)}`,
        variablesReference: 0,
        memoryReference: memoryRef(value),
      });
      return;
    }

    throw new Error(
      `Unknown expression '${expr}'. Try a symbol, register (A/X/Y/PC/SP/LIN/CYC), $addr, *$addr, word($addr), or 'm $0400 16' / 'd $1000 10' / 'b $1000' / 'w $d020'.`,
    );
  }

  /** Handle a command typed in the Debug Console. Returns false if `expr` isn't one. */
  private async runConsoleCommand(req: DapRequest, expr: string): Promise<boolean> {
    // Debug Console convenience commands: `m $0400 32`, `d $1000 10`, `b $1000`, `w $d020`, `reset`
    const tokens = expr.split(/\s+/);
    const cmd = tokens[0].toLowerCase();

    if (cmd === "m" && tokens.length >= 2) {
      const start = await this.evaluateAddress(tokens[1]);
      const count = Math.min(256, Math.max(1, Number.parseInt(tokens[2] ?? "16", 10) || 16));
      if (start !== undefined) {
        const mem = await this.readRange(start, Math.min(start + count, MEMORY_SIZE));
        const rows: string[] = [];
        for (let i = 0; i < mem.length; i += 8) {
          const slice = Array.from(mem.subarray(i, i + 8));
          rows.push(`${hex4(start + i)}: ${slice.map((b) => b.toString(16).padStart(2, "0")).join(" ")}`);
        }
        this.sendResponse(req, { result: rows.join("\n"), variablesReference: 0 });
        return true;
      }
    }

    if (cmd === "d" && tokens.length >= 1) {
      const start =
        tokens[1] !== undefined
          ? await this.evaluateAddress(tokens[1])
          : this.currentPc;
      const count = Math.min(64, Math.max(1, Number.parseInt(tokens[2] ?? "10", 10) || 10));
      if (start !== undefined) {
        const mem = await this.readRange(start, Math.min(start + count * 3, MEMORY_SIZE));
        const insns = disassemble6502(mem, start, count, this.visibleSymbols());
        const lines = insns.map(
          (ins) => `${hex4(ins.address)}: ${ins.bytesHex.padEnd(8)}  ${ins.text}`,
        );
        this.sendResponse(req, { result: lines.join("\n"), variablesReference: 0 });
        return true;
      }
    }

    if ((cmd === "b" || cmd === "break") && tokens[1]) {
      const addr = await this.evaluateAddress(tokens[1]);
      if (addr !== undefined) {
        const id = await this.addCheckpoint(addr);
        this.sendResponse(req, {
          result: `Breakpoint #${id} set at ${hex4(addr)}`,
          variablesReference: 0,
        });
        return true;
      }
    }

    if ((cmd === "w" || cmd === "watch") && tokens[1]) {
      const addr = await this.evaluateAddress(tokens[1]);
      if (addr !== undefined) {
        const id = await this.addCheckpoint(addr, CpuOp.Store);
        this.sendResponse(req, {
          result: `Write watchpoint #${id} set at ${hex4(addr)}`,
          variablesReference: 0,
        });
        return true;
      }
    }

    if (cmd === "reset") {
      await this.client.reset(tokens[1] === "hard");
      this.sendResponse(req, { result: "Sent reset to VICE", variablesReference: 0 });
      return true;
    }

    return false;
  }

  /** Read two bytes. Like the 6510, go on at $0000 after $ffff. */
  private async readWordBytes(address: number): Promise<Uint8Array> {
    const end = Math.min(address + 2, MEMORY_SIZE);
    const bytes = await this.readRange(address, end);
    return end - address === 2 ? bytes : Buffer.concat([bytes, await this.readRange(0, 1)]);
  }

  /** Read memory from `start` up to but not including `end`, which can be $10000. */
  private async readRange(start: number, end: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    for (let at = start; at < end; at += MEMORY_CHUNK) {
      const last = Math.min(end, at + MEMORY_CHUNK) - 1;
      chunks.push(await this.client.getMemory(at, last, 0, 0, false));
    }
    return Buffer.concat(chunks);
  }

  private async handleReadMemory(req: DapRequest): Promise<void> {
    const base = parseHexOrDecimal(String(req.arguments?.memoryReference ?? "0")) ?? 0;
    const requested = base + Number(req.arguments?.offset ?? 0);
    const requestedEnd = requested + Math.max(0, Number(req.arguments?.count ?? 64));
    const start = Math.min(FULL_MEMORY, Math.max(0, requested));
    const end = Math.max(start, Math.min(FULL_MEMORY, requestedEnd));
    const data = await this.readRange(start, end);
    this.sendResponse(req, {
      address: `0x${start.toString(16).padStart(4, "0")}`,
      data: Buffer.from(data).toString("base64"),
      unreadableBytes: requestedEnd - requested - data.length,
    });
  }

  private async handleWriteMemory(req: DapRequest): Promise<void> {
    const rawRef = String(req.arguments?.memoryReference ?? "$0000");
    const offset = Number(req.arguments?.offset ?? 0);
    const b64 = String(req.arguments?.data ?? "");
    const base = parseHexOrDecimal(rawRef) ?? 0;
    const start = (base + offset) & 0xffff;
    const bytes = new Uint8Array(Buffer.from(b64, "base64"));
    await this.client.setMemory(start, bytes, 0, 0, false);
    await this.edited();
    this.sendResponse(req, { bytesWritten: bytes.length });
  }

  private async handleDisassemble(req: DapRequest): Promise<void> {
    const args = req.arguments ?? {};
    const base = parseHexOrDecimal(String(args.memoryReference ?? "")) ?? this.currentPc;
    const address = Math.max(0, Math.min(0xffff, base + Number(args.offset ?? 0)));
    const instructionOffset = Number(args.instructionOffset ?? 0);
    const count = Math.max(0, Number(args.instructionCount ?? 32));

    // The longest instruction has 3 bytes
    const start = Math.max(0, address + 3 * Math.min(0, instructionOffset) - 3);
    const end = Math.min(FULL_MEMORY, address + 3 * Math.max(0, instructionOffset + count) + 3);
    const memory = new Uint8Array(FULL_MEMORY);
    memory.set(await this.readRange(start, end), start);

    const instructions = disassembleWindow(
      memory,
      address,
      instructionOffset,
      count,
      this.visibleSymbols(),
      (at) => cpuBank(at, this.port) === "RAM" && !!this.program.lineMap?.isStatementStart(at),
    ).map((ins) => {
      if (!ins) {
        return { address: INVALID_ADDRESS, instruction: "??", presentationHint: "invalid" };
      }
      const loc = this.findSourceForAddress(ins.address);
      return {
        address: memoryRef(ins.address),
        instructionBytes: ins.bytesHex,
        instruction: ins.text,
        ...(cpuBank(ins.address, this.port) !== "RAM" ? { symbol: cpuBank(ins.address, this.port) } :
          ins.symbol ? { symbol: ins.symbol } : {}),
        ...(loc
          ? { location: { name: path.basename(loc.file), path: loc.file }, line: loc.line }
          : {}),
      };
    });

    this.sendResponse(req, { instructions });
  }

  private async handleRestart(req: DapRequest): Promise<void> {
    if(this.launchConfig?.dropkickTest)throw Error("Relaunch the selected test from Test Explorer to reset its state");
    if (this.attachedOnly && !this.launchConfig?.program) {
      throw new Error('Set "program" in the attach configuration to rebuild and reload it.');
    }

    // The old program keeps running if this fails
    const canBuild = this.entryAsmPath && !this.launchConfig?.skipBuild && !this.launchConfig?.prg;
    const built = canBuild ? await this.build(this.entryAsmPath!) : undefined;
    const prgPath = built?.prgPath ?? this.program.prgPath;
    if (!prgPath) {
      throw new Error("No `.prg` file to reload.");
    }
    const prgBytes = built?.prgBytes ?? new Uint8Array(await fs.readFile(prgPath));
    const program = await this.loadProgram(prgPath, prgBytes, built);
    this.assertNotEnded();

    this.undoPatch=undefined;
    const previous = this.program;
    const wasPaused = this.isPaused;
    const { stepEndedAt, stepEndedByHit, hasAbandonedStep, isStepping } = this;
    const entry =
      this.entryCheckpointId === undefined
        ? undefined
        : this.checkpoints.get(this.entryCheckpointId)?.address;
    await this.cancelTarget();
    this.capture.dispose();
    this.sample = {};
    this.clock.reset();
    this.writers.clear();
    this.stackHistory.clear();
    this.program = program;
    try {
      await this.inspect(async () => {
        await this.refreshBreakpoints();
        await this.setEntryCheckpoint(prgBytes);
        this.consoleOut(`Hot-reloading ${path.basename(prgPath)} into VICE...`);
        this.forgetStops();
        this.isPaused = false;
        await this.client.autostart(prgPath, true, 0);
      });
    } catch (err) {
      this.program = previous;
      this.isPaused = wasPaused;
      Object.assign(this, { stepEndedAt, stepEndedByHit, hasAbandonedStep, isStepping });
      if (this.client.isConnected() && !this.shuttingDown) {
        await this.inspect(async () => {
          await this.removeEntryCheckpoint();
          await this.refreshBreakpoints();
          if (entry !== undefined) {
            this.entryCheckpointId = await this.addCheckpoint(entry, CpuOp.Exec, true);
          }
        }).catch(() => {}); // the first error says more
        if (!wasPaused) {
          await this.goOn();
        }
      }
      throw err;
    }
    this.sendResponse(req);
    if (wasPaused) {
      this.sendEvent("continued", { threadId: 1, allThreadsContinued: true });
    }
    if (!this.isPaused) {
      await this.goOn();
    }
  }

  private async handleDisconnect(req: DapRequest): Promise<void> {
    this.displayCpu();
    this.shuttingDown = true;
    const keepOpen = this.attachedOnly || Boolean(this.launchConfig?.keepViceOpen);

    if (!this.client.isConnected()) {
      this.client.disconnect(); // also ends attempts to connect
    } else {
      if (keepOpen) {
        // A request may be setting a breakpoint right now
        await Promise.race([this.queue, sleep(QUEUE_SETTLE_MS)]);
        await Promise.allSettled(this.settingCheckpoints);
        // Nobody is left to continue the program after a breakpoint
        await this.deleteCheckpoints(Array.from(this.checkpoints.keys())).catch(() => {});
        await this.client.resume().catch(() => {});
      } else {
        await this.client.quit();
      }
    }
    this.client.disconnect();

    if (!keepOpen && this.viceProcess) {
      await killVice(this.viceProcess);
      this.viceProcess = undefined;
    }

    this.sendResponse(req);
    if (req.command === "terminate") {
      this.endSession();
    }
  }
}
