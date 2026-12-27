import { EventEmitter } from "node:events";
import * as net from "node:net";

const STX = 0x02;
const API_VERSION = 0x02;
const ASYNC_REQUEST_ID = 0xffffffff;
const CONNECT_TIMEOUT_MS = 5000;

export const ViceCmd = {
  MemoryGet: 0x01,
  MemorySet: 0x02,
  CheckpointGet: 0x11,
  CheckpointSet: 0x12,
  CheckpointDelete: 0x13,
  CheckpointList: 0x14,
  ConditionSet: 0x22,
  RegistersGet: 0x31,
  RegistersSet: 0x32,
  AdvanceInstructions: 0x71,
  ExecuteUntilReturn: 0x73,
  Ping: 0x81,
  RegistersAvailable: 0x83,
  Exit: 0xaa,
  Quit: 0xbb,
  Reset: 0xcc,
  Autostart: 0xdd,
} as const;

export const ViceResp = {
  MemoryGet: 0x01,
  MemorySet: 0x02,
  CheckpointInfo: 0x11,
  Registers: 0x31,
  Jam: 0x61,
  Stopped: 0x62,
  Resumed: 0x63,
  Ping: 0x81,
  RegistersAvailable: 0x83,
  Exit: 0xaa,
  Quit: 0xbb,
  Reset: 0xcc,
  Autostart: 0xdd,
} as const;

export const CpuOp = {
  Load: 0x01,
  Store: 0x02,
  Exec: 0x04,
} as const;

export interface ViceRegisterMeta {
  id: number;
  bits: number;
  name: string;
}

export interface ViceCheckpointInfo {
  id: number;
  currentlyHit: boolean;
  startAddress: number;
  endAddress: number;
  stopWhenHit: boolean;
  enabled: boolean;
  cpuOperation: number;
  temporary: boolean;
  hitCount: number;
  ignoreCount: number;
  hasCondition: boolean;
  memspace: number;
}

export interface ViceFrame {
  responseType: number;
  errorCode: number;
  requestId: number;
  body: Buffer;
}

interface PendingRequest {
  resolve: (frame: ViceFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Encode a VICE Binary Monitor v2 request packet.
 */
export function encodeViceCommand(
  commandId: number,
  requestId: number,
  body: Buffer = Buffer.alloc(0),
): Buffer {
  const header = Buffer.alloc(11);
  header[0] = STX;
  header[1] = API_VERSION;
  header.writeUInt32LE(body.length, 2);
  header.writeUInt32LE(requestId >>> 0, 6);
  header[10] = commandId & 0xff;
  return body.length > 0 ? Buffer.concat([header, body]) : header;
}

/**
 * Parse all complete VICE Binary Monitor v2 response frames from `buf`,
 * returning parsed frames and any trailing incomplete bytes.
 */
export function decodeViceFrames(buf: Buffer): { frames: ViceFrame[]; remaining: Buffer } {
  const frames: ViceFrame[] = [];
  let offset = 0;

  while (offset + 12 <= buf.length) {
    if (buf[offset] !== STX) {
      // Re-sync to next STX byte if stream ever drifts
      const nextStx = buf.indexOf(STX, offset + 1);
      if (nextStx < 0) {
        return { frames, remaining: Buffer.alloc(0) };
      }
      offset = nextStx;
      continue;
    }

    const bodyLen = buf.readUInt32LE(offset + 2);
    const totalLen = 12 + bodyLen;
    if (offset + totalLen > buf.length) {
      break;
    }

    const responseType = buf[offset + 6];
    const errorCode = buf[offset + 7];
    const requestId = buf.readUInt32LE(offset + 8);
    const body = Buffer.from(buf.subarray(offset + 12, offset + totalLen));
    frames.push({ responseType, errorCode, requestId, body });
    offset += totalLen;
  }

  return {
    frames,
    remaining: offset > 0 ? Buffer.from(buf.subarray(offset)) : buf,
  };
}

/** VICE answered a command with an error, as opposed to not answering at all. */
export class ViceError extends Error {}

export function parseCheckpointInfo(body: Buffer): ViceCheckpointInfo {
  return {
    id: body.length >= 4 ? body.readUInt32LE(0) : 0,
    currentlyHit: body.length >= 5 ? body[4] !== 0 : false,
    startAddress: body.length >= 7 ? body.readUInt16LE(5) : 0,
    endAddress: body.length >= 9 ? body.readUInt16LE(7) : 0,
    stopWhenHit: body.length >= 10 ? body[9] !== 0 : true,
    enabled: body.length >= 11 ? body[10] !== 0 : true,
    cpuOperation: body.length >= 12 ? body[11] : CpuOp.Exec,
    temporary: body.length >= 13 ? body[12] !== 0 : false,
    hitCount: body.length >= 17 ? body.readUInt32LE(13) : 0,
    ignoreCount: body.length >= 21 ? body.readUInt32LE(17) : 0,
    hasCondition: body.length >= 22 ? body[21] !== 0 : false,
    memspace: body.length >= 23 ? body[22] : 0,
  };
}

export function parseRegistersAvailable(body: Buffer): ViceRegisterMeta[] {
  if (body.length < 2) {
    return [];
  }
  const count = body.readUInt16LE(0);
  const result: ViceRegisterMeta[] = [];
  let offset = 2;

  for (let i = 0; i < count && offset < body.length; i += 1) {
    const itemSize = body[offset];
    if (itemSize < 3 || offset + 1 + itemSize > body.length) {
      break;
    }
    const id = body[offset + 1];
    const bits = body[offset + 2];
    const nameLen = body[offset + 3];
    const name = body.subarray(offset + 4, offset + 4 + nameLen).toString("utf8");
    result.push({ id, bits, name });
    offset += 1 + itemSize;
  }
  return result;
}

export function parseRegisterValues(body: Buffer): Map<number, number> {
  const values = new Map<number, number>();
  if (body.length < 2) {
    return values;
  }
  const count = body.readUInt16LE(0);
  let offset = 2;

  for (let i = 0; i < count && offset < body.length; i += 1) {
    const itemSize = body[offset];
    if (itemSize < 3 || offset + 1 + itemSize > body.length) {
      break;
    }
    const id = body[offset + 1];
    const val = body.readUInt16LE(offset + 2);
    values.set(id, val);
    offset += 1 + itemSize;
  }
  return values;
}

/**
 * TCP client for the VICE Binary Monitor Protocol v2 (`-binarymonitor`).
 *
 * Events emitted:
 * - `"stopped"` (`pc: number`)
 * - `"resumed"` (`pc: number`)
 * - `"checkpoint"` (`info: ViceCheckpointInfo`)
 * - `"registers"` (`values: Map<number, number>`)
 * - `"close"` ()
 */
export class ViceBinaryMonitorClient extends EventEmitter {
  private socket: net.Socket | undefined;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private nextRequestId = 1;
  private readonly lateSets=new Set<number>();
  private readonly pending = new Map<number, PendingRequest>();
  private connected = false;
  private closed = false;
  /** The connection attempt that is going on */
  private connecting: net.Socket | undefined;

  isConnected(): boolean {
    return this.connected && Boolean(this.socket) && !this.socket!.destroyed;
  }

  async connect(host: string, port: number, maxRetries = 25, retryDelayMs = 150): Promise<void> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < maxRetries && !this.closed; attempt += 1) {
      try {
        await this.connectOnce(host, port);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt + 1 < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    }

    throw new Error(
      `Could not connect to VICE binary monitor at ${host}:${port}: ${lastError?.message ?? "timeout"}`,
    );
  }

  private connectOnce(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });

      this.connecting = socket;
      const timer = setTimeout(
        () => socket.destroy(new Error(`no answer within ${CONNECT_TIMEOUT_MS} ms`)),
        CONNECT_TIMEOUT_MS,
      );

      const onClose = (): void => {
        clearTimeout(timer);
        reject(new Error("Disconnected from VICE binary monitor"));
      };
      socket.once("error", reject);
      socket.once("close", onClose);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", reject);
        socket.off("close", onClose);
        this.connecting = undefined;
        this.socket = socket;
        this.connected = true;
        this.rxBuffer = Buffer.alloc(0);

        socket.on("data", (chunk: Buffer) => this.handleData(chunk));
        socket.on("close", () => this.handleClose());
        socket.on("error", () => this.handleClose());
        resolve();
      });
    });
  }

  /** Close the connection for good, also if it is still being made. */
  disconnect(): void {
    this.closed = true;
    this.connecting?.destroy();
    this.connected = false;
    if (this.socket) {
      this.socket.destroy();
      this.socket = undefined;
    }
    this.rejectAllPending(new Error("Disconnected from VICE binary monitor"));
  }

  private handleClose(): void {
    if (!this.connected) {
      return;
    }
    this.connected = false;
    this.socket = undefined;
    this.rejectAllPending(new Error("VICE binary monitor connection closed"));
    this.emit("close");
  }

  private rejectAllPending(err: Error): void {
    this.pending.forEach((entry) => {
      clearTimeout(entry.timer);
      entry.reject(err);
    });
    this.pending.clear();this.lateSets.clear();
  }

  private handleData(chunk: Buffer): void {
    this.rxBuffer = this.rxBuffer.length > 0 ? Buffer.concat([this.rxBuffer, chunk]) : chunk;
    const { frames, remaining } = decodeViceFrames(this.rxBuffer);
    this.rxBuffer = remaining;

    frames.forEach((frame) => {
      const waiter = this.pending.get(frame.requestId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(frame.requestId);
        if (frame.errorCode !== 0) {
          waiter.reject(
            new ViceError(
              `VICE binary monitor error 0x${frame.errorCode.toString(16).padStart(2, "0")} for response 0x${frame.responseType.toString(16).padStart(2, "0")}`,
            ),
          );
        } else {
          waiter.resolve(frame);
        }
        return;
      }

      if(this.lateSets.delete(frame.requestId)){
        if(!frame.errorCode && frame.responseType===ViceResp.CheckpointInfo && frame.body.length>=4)
          void this.deleteCheckpoint(frame.body.readUInt32LE(0)).catch(e=>this.emit("cleanupError",e));
        return;
      }
      if(frame.responseType===ViceResp.Jam){
        const pc=frame.body.length>=2?frame.body.readUInt16LE(0):0;
        this.emit("jam",pc);
        this.emit("stopped",pc);
        return;
      }
      // Async event (requestId === 0xffffffff) or unsolicited state update
      if (frame.requestId === ASYNC_REQUEST_ID || !waiter) {
        if (frame.responseType === ViceResp.Stopped && frame.body.length >= 2) {
          this.emit("stopped", frame.body.readUInt16LE(0));
        } else if (frame.responseType === ViceResp.Resumed && frame.body.length >= 2) {
          this.emit("resumed", frame.body.readUInt16LE(0));
        } else if (frame.responseType === ViceResp.CheckpointInfo && frame.body.length >= 9) {
          this.emit("checkpoint", parseCheckpointInfo(frame.body));
        } else if (frame.responseType === ViceResp.Registers && frame.body.length >= 2) {
          this.emit("registers", parseRegisterValues(frame.body));
        }
      }
    });
  }

  sendCommand(
    commandId: number,
    body: Buffer = Buffer.alloc(0),
    timeoutMs = 5000,
  ): Promise<ViceFrame> {
    if (!this.isConnected() || !this.socket) {
      return Promise.reject(new Error("Not connected to VICE binary monitor"));
    }

    const requestId = this.nextRequestId++;
    if (this.nextRequestId >= 0x7fffffff) {
      this.nextRequestId = 1;
    }

    const packet = encodeViceCommand(commandId, requestId, body);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        if(commandId===ViceCmd.CheckpointSet)this.lateSets.add(requestId);
        reject(
          new Error(
            `VICE binary monitor command 0x${commandId.toString(16).padStart(2, "0")} timed out`,
          ),
        );
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer });
      this.socket!.write(packet, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  async videoStandard():Promise<import("./machineState").Video>{
    const name=Buffer.from("MachineVideoStandard");
    const {body}=await this.sendCommand(0x51,Buffer.concat([Buffer.from([name.length]),name]));
    if(body.length<6 || body[0]!==1 || body[1]!==4)throw Error("Invalid VICE video standard");
    const standard=body.readUInt32LE(2);
    if(standard===3)return "ntscold";
    if(standard===4)return "paln";
    if(standard!==1 && standard!==2)throw Error("Unsupported VICE timing model "+standard);
    return standard===2;
  }
  async banks():Promise<Map<string,number>>{
    const {body}=await this.sendCommand(0x82);
    const result=new Map<string,number>();
    let pos=2;
    for(let n=body.readUInt16LE(0);n>0;n--){
      const size=body[pos],end=pos+1+size;
      if(size<3||end>body.length||body[pos+3]>size-3)throw Error("Invalid VICE memory bank");
      result.set(body.toString("ascii",pos+4,pos+4+body[pos+3]),body.readUInt16LE(pos+1));pos=end;
    }
    return result;
  }

  async ping(): Promise<void> {
    await this.sendCommand(ViceCmd.Ping);
  }

  async getAvailableRegisters(memspace = 0): Promise<ViceRegisterMeta[]> {
    const body = Buffer.from([memspace & 0xff]);
    const frame = await this.sendCommand(ViceCmd.RegistersAvailable, body);
    return parseRegistersAvailable(frame.body);
  }

  async getRegisters(memspace = 0): Promise<Map<number, number>> {
    const body = Buffer.from([memspace & 0xff]);
    const frame = await this.sendCommand(ViceCmd.RegistersGet, body);
    return parseRegisterValues(frame.body);
  }

  async setRegister(regId: number, value: number, memspace = 0): Promise<Map<number, number>> {
    const body = Buffer.alloc(7);
    body[0] = memspace & 0xff;
    body.writeUInt16LE(1, 1);
    body[3] = 3; // item size: 1 byte id + 2 bytes value
    body[4] = regId & 0xff;
    body.writeUInt16LE(value & 0xffff, 5);
    const frame = await this.sendCommand(ViceCmd.RegistersSet, body);
    return parseRegisterValues(frame.body);
  }

  async getMemory(
    startAddr: number,
    endAddr: number,
    memspace = 0,
    bankId = 0,
    sideEffects = false,
  ): Promise<Uint8Array> {
    const body = Buffer.alloc(8);
    body[0] = sideEffects ? 1 : 0;
    body.writeUInt16LE(startAddr & 0xffff, 1);
    body.writeUInt16LE(endAddr & 0xffff, 3);
    body[5] = memspace & 0xff;
    body.writeUInt16LE(bankId & 0xffff, 6);
    const frame = await this.sendCommand(ViceCmd.MemoryGet, body);
    if (frame.body.length < 2) {
      return new Uint8Array(0);
    }
    const len = frame.body.readUInt16LE(0);
    return new Uint8Array(frame.body.subarray(2, 2 + len));
  }

  async setMemory(
    startAddr: number,
    data: Uint8Array,
    memspace = 0,
    bankId = 0,
    sideEffects = false,
  ): Promise<void> {
    if (data.length === 0) {
      return;
    }
    const endAddr = (startAddr + data.length - 1) & 0xffff;
    const header = Buffer.alloc(8);
    header[0] = sideEffects ? 1 : 0;
    header.writeUInt16LE(startAddr & 0xffff, 1);
    header.writeUInt16LE(endAddr, 3);
    header[5] = memspace & 0xff;
    header.writeUInt16LE(bankId & 0xffff, 6);
    await this.sendCommand(ViceCmd.MemorySet, Buffer.concat([header, Buffer.from(data)]));
  }

  async setCheckpoint(
    startAddr: number,
    endAddr: number,
    options?: {
      stopWhenHit?: boolean;
      enabled?: boolean;
      cpuOperation?: number;
      temporary?: boolean;
      memspace?: number;
    },
  ): Promise<ViceCheckpointInfo> {
    const body = Buffer.alloc(9);
    body.writeUInt16LE(startAddr & 0xffff, 0);
    body.writeUInt16LE(endAddr & 0xffff, 2);
    body[4] = options?.stopWhenHit === false ? 0 : 1;
    body[5] = options?.enabled === false ? 0 : 1;
    body[6] = options?.cpuOperation ?? CpuOp.Exec;
    body[7] = options?.temporary ? 1 : 0;
    body[8] = options?.memspace ?? 0;
    const frame = await this.sendCommand(ViceCmd.CheckpointSet, body);
    return parseCheckpointInfo(frame.body);
  }

  async setCondition(id: number, expression: string): Promise<void> {
    const bytes = Buffer.from(expression, "utf8");
    if (!/^[ -~]+$/.test(expression) || bytes.length > 255) {
      throw new Error("VICE conditions require 1–255 printable ASCII characters");
    }
    const body = Buffer.alloc(5 + bytes.length);
    body.writeUInt32LE(id, 0);
    body[4] = bytes.length;
    bytes.copy(body, 5);
    await this.sendCommand(ViceCmd.ConditionSet, body);
  }

  async deleteCheckpoint(id: number): Promise<void> {
    const body = Buffer.alloc(4);
    body.writeUInt32LE(id >>> 0, 0);
    await this.sendCommand(ViceCmd.CheckpointDelete, body);
  }

  async advanceInstructions(stepOver: boolean, count = 1): Promise<void> {
    const body = Buffer.alloc(3);
    body[0] = stepOver ? 1 : 0;
    body.writeUInt16LE(Math.max(1, count) & 0xffff, 1);
    await this.sendCommand(ViceCmd.AdvanceInstructions, body);
  }

  async executeUntilReturn(): Promise<void> {
    await this.sendCommand(ViceCmd.ExecuteUntilReturn);
  }

  async resume(): Promise<void> {
    await this.sendCommand(ViceCmd.Exit);
  }

  async reset(hard = false): Promise<void> {
    const body = Buffer.from([hard ? 1 : 0]);
    await this.sendCommand(ViceCmd.Reset, body);
  }

  async autostart(prgPath: string, runAfterLoading = true, fileIndex = 0): Promise<void> {
    const pathBytes = Buffer.from(prgPath, "utf8");
    if (pathBytes.length > 255) {
      throw new Error(`PRG path exceeds VICE binary monitor 255-byte limit: ${prgPath}`);
    }
    const body = Buffer.alloc(4 + pathBytes.length);
    body[0] = runAfterLoading ? 1 : 0;
    body.writeUInt16LE(fileIndex & 0xffff, 1);
    body[3] = pathBytes.length;
    pathBytes.copy(body, 4);
    await this.sendCommand(ViceCmd.Autostart, body, 10000);
  }

  async quit(): Promise<void> {
    try {
      await this.sendCommand(ViceCmd.Quit, Buffer.alloc(0), 1500);
    } catch {
      // VICE closes the socket immediately on quit
    }
  }
}
