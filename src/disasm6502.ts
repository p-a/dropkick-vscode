import { relativeTarget } from "./execution";
export type DisasmAddrMode =
  "imp" | "acc" | "imm" | "zp" | "zpx" | "zpy" | "abs" | "absx" | "absy" | "ind" | "izx" | "izy" | "rel";

interface OpcodeDef {
  mnemonic: string;
  mode: DisasmAddrMode;
  illegal?: boolean;
}

export interface DisasmInstruction {
  address: number;
  bytes: number[];
  bytesHex: string;
  text: string;
  symbol?: string;
}

const MODE_LENGTH: Record<DisasmAddrMode, number> = {
  imp: 1,
  acc: 1,
  imm: 2,
  zp: 2,
  zpx: 2,
  zpy: 2,
  rel: 2,
  izx: 2,
  izy: 2,
  abs: 3,
  absx: 3,
  absy: 3,
  ind: 3,
};

const OPCODES: Record<number, OpcodeDef> = {
  0x00: { mnemonic: "brk", mode: "imp" },
  0x01: { mnemonic: "ora", mode: "izx" },
  0x02: { mnemonic: "kil", mode: "imp", illegal: true },
  0x03: { mnemonic: "slo", mode: "izx", illegal: true },
  0x04: { mnemonic: "nop", mode: "zp", illegal: true },
  0x05: { mnemonic: "ora", mode: "zp" },
  0x06: { mnemonic: "asl", mode: "zp" },
  0x07: { mnemonic: "slo", mode: "zp", illegal: true },
  0x08: { mnemonic: "php", mode: "imp" },
  0x09: { mnemonic: "ora", mode: "imm" },
  0x0a: { mnemonic: "asl", mode: "acc" },
  0x0b: { mnemonic: "anc", mode: "imm", illegal: true },
  0x0c: { mnemonic: "nop", mode: "abs", illegal: true },
  0x0d: { mnemonic: "ora", mode: "abs" },
  0x0e: { mnemonic: "asl", mode: "abs" },
  0x0f: { mnemonic: "slo", mode: "abs", illegal: true },
  0x10: { mnemonic: "bpl", mode: "rel" },
  0x11: { mnemonic: "ora", mode: "izy" },
  0x12: { mnemonic: "kil", mode: "imp", illegal: true },
  0x13: { mnemonic: "slo", mode: "izy", illegal: true },
  0x14: { mnemonic: "nop", mode: "zpx", illegal: true },
  0x15: { mnemonic: "ora", mode: "zpx" },
  0x16: { mnemonic: "asl", mode: "zpx" },
  0x17: { mnemonic: "slo", mode: "zpx", illegal: true },
  0x18: { mnemonic: "clc", mode: "imp" },
  0x19: { mnemonic: "ora", mode: "absy" },
  0x1a: { mnemonic: "nop", mode: "imp", illegal: true },
  0x1b: { mnemonic: "slo", mode: "absy", illegal: true },
  0x1c: { mnemonic: "nop", mode: "absx", illegal: true },
  0x1d: { mnemonic: "ora", mode: "absx" },
  0x1e: { mnemonic: "asl", mode: "absx" },
  0x1f: { mnemonic: "slo", mode: "absx", illegal: true },
  0x20: { mnemonic: "jsr", mode: "abs" },
  0x21: { mnemonic: "and", mode: "izx" },
  0x22: { mnemonic: "kil", mode: "imp", illegal: true },
  0x23: { mnemonic: "rla", mode: "izx", illegal: true },
  0x24: { mnemonic: "bit", mode: "zp" },
  0x25: { mnemonic: "and", mode: "zp" },
  0x26: { mnemonic: "rol", mode: "zp" },
  0x27: { mnemonic: "rla", mode: "zp", illegal: true },
  0x28: { mnemonic: "plp", mode: "imp" },
  0x29: { mnemonic: "and", mode: "imm" },
  0x2a: { mnemonic: "rol", mode: "acc" },
  0x2b: { mnemonic: "anc", mode: "imm", illegal: true },
  0x2c: { mnemonic: "bit", mode: "abs" },
  0x2d: { mnemonic: "and", mode: "abs" },
  0x2e: { mnemonic: "rol", mode: "abs" },
  0x2f: { mnemonic: "rla", mode: "abs", illegal: true },
  0x30: { mnemonic: "bmi", mode: "rel" },
  0x31: { mnemonic: "and", mode: "izy" },
  0x32: { mnemonic: "kil", mode: "imp", illegal: true },
  0x33: { mnemonic: "rla", mode: "izy", illegal: true },
  0x34: { mnemonic: "nop", mode: "zpx", illegal: true },
  0x35: { mnemonic: "and", mode: "zpx" },
  0x36: { mnemonic: "rol", mode: "zpx" },
  0x37: { mnemonic: "rla", mode: "zpx", illegal: true },
  0x38: { mnemonic: "sec", mode: "imp" },
  0x39: { mnemonic: "and", mode: "absy" },
  0x3a: { mnemonic: "nop", mode: "imp", illegal: true },
  0x3b: { mnemonic: "rla", mode: "absy", illegal: true },
  0x3c: { mnemonic: "nop", mode: "absx", illegal: true },
  0x3d: { mnemonic: "and", mode: "absx" },
  0x3e: { mnemonic: "rol", mode: "absx" },
  0x3f: { mnemonic: "rla", mode: "absx", illegal: true },
  0x40: { mnemonic: "rti", mode: "imp" },
  0x41: { mnemonic: "eor", mode: "izx" },
  0x42: { mnemonic: "kil", mode: "imp", illegal: true },
  0x43: { mnemonic: "sre", mode: "izx", illegal: true },
  0x44: { mnemonic: "nop", mode: "zp", illegal: true },
  0x45: { mnemonic: "eor", mode: "zp" },
  0x46: { mnemonic: "lsr", mode: "zp" },
  0x47: { mnemonic: "sre", mode: "zp", illegal: true },
  0x48: { mnemonic: "pha", mode: "imp" },
  0x49: { mnemonic: "eor", mode: "imm" },
  0x4a: { mnemonic: "lsr", mode: "acc" },
  0x4b: { mnemonic: "alr", mode: "imm", illegal: true },
  0x4c: { mnemonic: "jmp", mode: "abs" },
  0x4d: { mnemonic: "eor", mode: "abs" },
  0x4e: { mnemonic: "lsr", mode: "abs" },
  0x4f: { mnemonic: "sre", mode: "abs", illegal: true },
  0x50: { mnemonic: "bvc", mode: "rel" },
  0x51: { mnemonic: "eor", mode: "izy" },
  0x52: { mnemonic: "kil", mode: "imp", illegal: true },
  0x53: { mnemonic: "sre", mode: "izy", illegal: true },
  0x54: { mnemonic: "nop", mode: "zpx", illegal: true },
  0x55: { mnemonic: "eor", mode: "zpx" },
  0x56: { mnemonic: "lsr", mode: "zpx" },
  0x57: { mnemonic: "sre", mode: "zpx", illegal: true },
  0x58: { mnemonic: "cli", mode: "imp" },
  0x59: { mnemonic: "eor", mode: "absy" },
  0x5a: { mnemonic: "nop", mode: "imp", illegal: true },
  0x5b: { mnemonic: "sre", mode: "absy", illegal: true },
  0x5c: { mnemonic: "nop", mode: "absx", illegal: true },
  0x5d: { mnemonic: "eor", mode: "absx" },
  0x5e: { mnemonic: "lsr", mode: "absx" },
  0x5f: { mnemonic: "sre", mode: "absx", illegal: true },
  0x60: { mnemonic: "rts", mode: "imp" },
  0x61: { mnemonic: "adc", mode: "izx" },
  0x62: { mnemonic: "kil", mode: "imp", illegal: true },
  0x63: { mnemonic: "rra", mode: "izx", illegal: true },
  0x64: { mnemonic: "nop", mode: "zp", illegal: true },
  0x65: { mnemonic: "adc", mode: "zp" },
  0x66: { mnemonic: "ror", mode: "zp" },
  0x67: { mnemonic: "rra", mode: "zp", illegal: true },
  0x68: { mnemonic: "pla", mode: "imp" },
  0x69: { mnemonic: "adc", mode: "imm" },
  0x6a: { mnemonic: "ror", mode: "acc" },
  0x6b: { mnemonic: "arr", mode: "imm", illegal: true },
  0x6c: { mnemonic: "jmp", mode: "ind" },
  0x6d: { mnemonic: "adc", mode: "abs" },
  0x6e: { mnemonic: "ror", mode: "abs" },
  0x6f: { mnemonic: "rra", mode: "abs", illegal: true },
  0x70: { mnemonic: "bvs", mode: "rel" },
  0x71: { mnemonic: "adc", mode: "izy" },
  0x72: { mnemonic: "kil", mode: "imp", illegal: true },
  0x73: { mnemonic: "rra", mode: "izy", illegal: true },
  0x74: { mnemonic: "nop", mode: "zpx", illegal: true },
  0x75: { mnemonic: "adc", mode: "zpx" },
  0x76: { mnemonic: "ror", mode: "zpx" },
  0x77: { mnemonic: "rra", mode: "zpx", illegal: true },
  0x78: { mnemonic: "sei", mode: "imp" },
  0x79: { mnemonic: "adc", mode: "absy" },
  0x7a: { mnemonic: "nop", mode: "imp", illegal: true },
  0x7b: { mnemonic: "rra", mode: "absy", illegal: true },
  0x7c: { mnemonic: "nop", mode: "absx", illegal: true },
  0x7d: { mnemonic: "adc", mode: "absx" },
  0x7e: { mnemonic: "ror", mode: "absx" },
  0x7f: { mnemonic: "rra", mode: "absx", illegal: true },
  0x80: { mnemonic: "nop", mode: "imm", illegal: true },
  0x81: { mnemonic: "sta", mode: "izx" },
  0x82: { mnemonic: "nop", mode: "imm", illegal: true },
  0x83: { mnemonic: "sax", mode: "izx", illegal: true },
  0x84: { mnemonic: "sty", mode: "zp" },
  0x85: { mnemonic: "sta", mode: "zp" },
  0x86: { mnemonic: "stx", mode: "zp" },
  0x87: { mnemonic: "sax", mode: "zp", illegal: true },
  0x88: { mnemonic: "dey", mode: "imp" },
  0x89: { mnemonic: "nop", mode: "imm", illegal: true },
  0x8a: { mnemonic: "txa", mode: "imp" },
  0x8b: { mnemonic: "xaa", mode: "imm", illegal: true },
  0x8c: { mnemonic: "sty", mode: "abs" },
  0x8d: { mnemonic: "sta", mode: "abs" },
  0x8e: { mnemonic: "stx", mode: "abs" },
  0x8f: { mnemonic: "sax", mode: "abs", illegal: true },
  0x90: { mnemonic: "bcc", mode: "rel" },
  0x91: { mnemonic: "sta", mode: "izy" },
  0x92: { mnemonic: "kil", mode: "imp", illegal: true },
  0x93: { mnemonic: "ahx", mode: "izy", illegal: true },
  0x94: { mnemonic: "sty", mode: "zpx" },
  0x95: { mnemonic: "sta", mode: "zpx" },
  0x96: { mnemonic: "stx", mode: "zpy" },
  0x97: { mnemonic: "sax", mode: "zpy", illegal: true },
  0x98: { mnemonic: "tya", mode: "imp" },
  0x99: { mnemonic: "sta", mode: "absy" },
  0x9a: { mnemonic: "txs", mode: "imp" },
  0x9b: { mnemonic: "tas", mode: "absy", illegal: true },
  0x9c: { mnemonic: "shy", mode: "absx", illegal: true },
  0x9d: { mnemonic: "sta", mode: "absx" },
  0x9e: { mnemonic: "shx", mode: "absy", illegal: true },
  0x9f: { mnemonic: "ahx", mode: "absy", illegal: true },
  0xa0: { mnemonic: "ldy", mode: "imm" },
  0xa1: { mnemonic: "lda", mode: "izx" },
  0xa2: { mnemonic: "ldx", mode: "imm" },
  0xa3: { mnemonic: "lax", mode: "izx", illegal: true },
  0xa4: { mnemonic: "ldy", mode: "zp" },
  0xa5: { mnemonic: "lda", mode: "zp" },
  0xa6: { mnemonic: "ldx", mode: "zp" },
  0xa7: { mnemonic: "lax", mode: "zp", illegal: true },
  0xa8: { mnemonic: "tay", mode: "imp" },
  0xa9: { mnemonic: "lda", mode: "imm" },
  0xaa: { mnemonic: "tax", mode: "imp" },
  0xab: { mnemonic: "lax", mode: "imm", illegal: true },
  0xac: { mnemonic: "ldy", mode: "abs" },
  0xad: { mnemonic: "lda", mode: "abs" },
  0xae: { mnemonic: "ldx", mode: "abs" },
  0xaf: { mnemonic: "lax", mode: "abs", illegal: true },
  0xb0: { mnemonic: "bcs", mode: "rel" },
  0xb1: { mnemonic: "lda", mode: "izy" },
  0xb2: { mnemonic: "kil", mode: "imp", illegal: true },
  0xb3: { mnemonic: "lax", mode: "izy", illegal: true },
  0xb4: { mnemonic: "ldy", mode: "zpx" },
  0xb5: { mnemonic: "lda", mode: "zpx" },
  0xb6: { mnemonic: "ldx", mode: "zpy" },
  0xb7: { mnemonic: "lax", mode: "zpy", illegal: true },
  0xb8: { mnemonic: "clv", mode: "imp" },
  0xb9: { mnemonic: "lda", mode: "absy" },
  0xba: { mnemonic: "tsx", mode: "imp" },
  0xbb: { mnemonic: "las", mode: "absy", illegal: true },
  0xbc: { mnemonic: "ldy", mode: "absx" },
  0xbd: { mnemonic: "lda", mode: "absx" },
  0xbe: { mnemonic: "ldx", mode: "absy" },
  0xbf: { mnemonic: "lax", mode: "absy", illegal: true },
  0xc0: { mnemonic: "cpy", mode: "imm" },
  0xc1: { mnemonic: "cmp", mode: "izx" },
  0xc2: { mnemonic: "nop", mode: "imm", illegal: true },
  0xc3: { mnemonic: "dcp", mode: "izx", illegal: true },
  0xc4: { mnemonic: "cpy", mode: "zp" },
  0xc5: { mnemonic: "cmp", mode: "zp" },
  0xc6: { mnemonic: "dec", mode: "zp" },
  0xc7: { mnemonic: "dcp", mode: "zp", illegal: true },
  0xc8: { mnemonic: "iny", mode: "imp" },
  0xc9: { mnemonic: "cmp", mode: "imm" },
  0xca: { mnemonic: "dex", mode: "imp" },
  0xcb: { mnemonic: "axs", mode: "imm", illegal: true },
  0xcc: { mnemonic: "cpy", mode: "abs" },
  0xcd: { mnemonic: "cmp", mode: "abs" },
  0xce: { mnemonic: "dec", mode: "abs" },
  0xcf: { mnemonic: "dcp", mode: "abs", illegal: true },
  0xd0: { mnemonic: "bne", mode: "rel" },
  0xd1: { mnemonic: "cmp", mode: "izy" },
  0xd2: { mnemonic: "kil", mode: "imp", illegal: true },
  0xd3: { mnemonic: "dcp", mode: "izy", illegal: true },
  0xd4: { mnemonic: "nop", mode: "zpx", illegal: true },
  0xd5: { mnemonic: "cmp", mode: "zpx" },
  0xd6: { mnemonic: "dec", mode: "zpx" },
  0xd7: { mnemonic: "dcp", mode: "zpx", illegal: true },
  0xd8: { mnemonic: "cld", mode: "imp" },
  0xd9: { mnemonic: "cmp", mode: "absy" },
  0xda: { mnemonic: "nop", mode: "imp", illegal: true },
  0xdb: { mnemonic: "dcp", mode: "absy", illegal: true },
  0xdc: { mnemonic: "nop", mode: "absx", illegal: true },
  0xdd: { mnemonic: "cmp", mode: "absx" },
  0xde: { mnemonic: "dec", mode: "absx" },
  0xdf: { mnemonic: "dcp", mode: "absx", illegal: true },
  0xe0: { mnemonic: "cpx", mode: "imm" },
  0xe1: { mnemonic: "sbc", mode: "izx" },
  0xe2: { mnemonic: "nop", mode: "imm", illegal: true },
  0xe3: { mnemonic: "isc", mode: "izx", illegal: true },
  0xe4: { mnemonic: "cpx", mode: "zp" },
  0xe5: { mnemonic: "sbc", mode: "zp" },
  0xe6: { mnemonic: "inc", mode: "zp" },
  0xe7: { mnemonic: "isc", mode: "zp", illegal: true },
  0xe8: { mnemonic: "inx", mode: "imp" },
  0xe9: { mnemonic: "sbc", mode: "imm" },
  0xea: { mnemonic: "nop", mode: "imp" },
  0xeb: { mnemonic: "sbc", mode: "imm", illegal: true },
  0xec: { mnemonic: "cpx", mode: "abs" },
  0xed: { mnemonic: "sbc", mode: "abs" },
  0xee: { mnemonic: "inc", mode: "abs" },
  0xef: { mnemonic: "isc", mode: "abs", illegal: true },
  0xf0: { mnemonic: "beq", mode: "rel" },
  0xf1: { mnemonic: "sbc", mode: "izy" },
  0xf2: { mnemonic: "kil", mode: "imp", illegal: true },
  0xf3: { mnemonic: "isc", mode: "izy", illegal: true },
  0xf4: { mnemonic: "nop", mode: "zpx", illegal: true },
  0xf5: { mnemonic: "sbc", mode: "zpx" },
  0xf6: { mnemonic: "inc", mode: "zpx" },
  0xf7: { mnemonic: "isc", mode: "zpx", illegal: true },
  0xf8: { mnemonic: "sed", mode: "imp" },
  0xf9: { mnemonic: "sbc", mode: "absy" },
  0xfa: { mnemonic: "nop", mode: "imp", illegal: true },
  0xfb: { mnemonic: "isc", mode: "absy", illegal: true },
  0xfc: { mnemonic: "nop", mode: "absx", illegal: true },
  0xfd: { mnemonic: "sbc", mode: "absx" },
  0xfe: { mnemonic: "inc", mode: "absx" },
  0xff: { mnemonic: "isc", mode: "absx", illegal: true },
};

function hex2(n: number): string {
  return (n & 0xff).toString(16).padStart(2, "0");
}

function hex4(n: number): string {
  return (n & 0xffff).toString(16).padStart(4, "0");
}

function formatAddr(addr: number, symbols?: Map<number, string>): string {
  const sym = symbols?.get(addr & 0xffff);
  return sym ? `${sym} ($${hex4(addr)})` : `$${hex4(addr)}`;
}

/**
 * Disassemble a buffer of 6502/6510 machine code starting at `startAddr`.
 */
export function disassemble6502(
  bytes: Uint8Array,
  startAddr: number,
  maxInstructions: number,
  symbols?: Map<number, string>,
): DisasmInstruction[] {
  const out: DisasmInstruction[] = [];
  let offset = 0;

  while (offset < bytes.length && out.length < maxInstructions) {
    const addr = (startAddr + offset) & 0xffff;
    const op = bytes[offset];
    const def = OPCODES[op];

    const len = MODE_LENGTH[def.mode];
    if (offset + len > bytes.length) {
      const remaining = Array.from(bytes.slice(offset));
      out.push({
        address: addr,
        bytes: remaining,
        bytesHex: remaining.map(hex2).join(" "),
        text: `.byte ${remaining.map((b) => `$${hex2(b)}`).join(", ")}`,
        symbol: symbols?.get(addr),
      });
      break;
    }

    const slice = Array.from(bytes.slice(offset, offset + len));
    const lo = slice[1] ?? 0;
    const hi = slice[2] ?? 0;
    const word = lo | (hi << 8);
    let operand = "";

    switch (def.mode) {
      case "imp":
        operand = "";
        break;
      case "acc":
        operand = " a";
        break;
      case "imm":
        operand = ` #$${hex2(lo)}`;
        break;
      case "zp":
        operand = ` $${hex2(lo)}`;
        break;
      case "zpx":
        operand = ` $${hex2(lo)},x`;
        break;
      case "zpy":
        operand = ` $${hex2(lo)},y`;
        break;
      case "abs":
        operand = ` ${formatAddr(word, symbols)}`;
        break;
      case "absx":
        operand = ` ${formatAddr(word, symbols)},x`;
        break;
      case "absy":
        operand = ` ${formatAddr(word, symbols)},y`;
        break;
      case "ind":
        operand = ` (${formatAddr(word, symbols)})`;
        break;
      case "izx":
        operand = ` ($${hex2(lo)},x)`;
        break;
      case "izy":
        operand = ` ($${hex2(lo)}),y`;
        break;
      case "rel": {
        const target = relativeTarget(addr + 2, lo);
        operand = ` ${formatAddr(target, symbols)}`;
        break;
      }
    }

    out.push({
      address: addr,
      bytes: slice,
      bytesHex: slice.map(hex2).join(" "),
      text: `${def.mnemonic}${operand}`,
      symbol: symbols?.get(addr),
    });
    offset += len;
  }

  return out;
}

/**
 * Start of the instruction that ends right before `address`. 6502 code can't be read backwards
 * with certainty, so this prefers what fits the known instruction starts, then official opcodes,
 * then longer instructions. The answer depends only on `address`, so a caller that asks for more
 * and more instructions gets a list that stays the same.
 */
function previousInstruction(
  memory: Uint8Array,
  address: number,
  isStart: (address: number) => boolean,
): number {
  const candidates = [3, 2, 1]
    .filter((length) => address >= length)
    .filter((length) => MODE_LENGTH[OPCODES[memory[address - length]].mode] === length)
    .map((length) => {
      const start = address - length;
      const skipsStart = [1, 2].some((n) => n < length && isStart(start + n));
      const score =
        (skipsStart ? -8 : 0) + (isStart(start) ? 4 : 0) + (OPCODES[memory[start]].illegal ? 0 : 2);
      return { start, score };
    })
    .sort((a, b) => b.score - a.score);
  return candidates[0]?.start ?? address - 1;
}

/**
 * Exactly `count` instructions from the 64 KiB `memory`, starting `instructionOffset`
 * instructions away from `address`. Entries outside the memory are undefined.
 */
export function disassembleWindow(
  memory: Uint8Array,
  address: number,
  instructionOffset: number,
  count: number,
  symbols?: Map<number, string>,
  isStart: (address: number) => boolean = () => false,
): Array<DisasmInstruction | undefined> {
  const before: Array<DisasmInstruction | undefined> = [];
  let start = address;
  while (before.length < -instructionOffset) {
    const end = start;
    start = end > 0 ? previousInstruction(memory, end, isStart) : 0;
    before.unshift(end > 0 ? disassemble6502(memory.subarray(start, end), start, 1, symbols)[0] : undefined);
  }

  const after = disassemble6502(
    memory.subarray(address),
    address,
    Math.max(0, instructionOffset + count),
    symbols,
  );
  const first = before.length + instructionOffset;
  return Array.from({ length: count }, (_, i) => [...before, ...after][first + i]);
}

/**
 * Decode C64 BASIC `10 SYS xxxx` stub in a PRG payload if present.
 * Returns the SYS target address or `undefined`.
 */
export function extractBasicUpstartTarget(prg: Uint8Array): number | undefined {
  if (prg.length < 10) {
    return undefined;
  }
  const loadAddr = prg[0] | (prg[1] << 8);
  if (loadAddr !== 0x0801) {
    return undefined;
  }
  // Standard stub: [loadLo, loadHi, nextLo, nextHi, lineLo, lineHi, 0x9e (SYS), ASCII digits...]
  const searchEnd = Math.min(prg.length, 32);
  let sysIdx = -1;
  for (let i = 6; i < searchEnd; i += 1) {
    if (prg[i] === 0x9e) {
      sysIdx = i;
      break;
    }
  }
  if (sysIdx < 0) {
    return undefined;
  }
  let digits = "";
  for (let i = sysIdx + 1; i < searchEnd; i += 1) {
    const b = prg[i];
    if (b === 0x20 && digits.length === 0) {
      continue;
    }
    if (b >= 0x30 && b <= 0x39) {
      digits += String.fromCharCode(b);
    } else {
      break;
    }
  }
  if (digits.length === 0) {
    return undefined;
  }
  const addr = Number.parseInt(digits, 10);
  return addr >= 0 && addr <= 0xffff ? addr : undefined;
}

export function access(bytes: Uint8Array, x: number, y: number, base?: number) {
  const { mode, mnemonic } = OPCODES[bytes[0]];
  const word = bytes[1] + 256 * bytes[2];
  if (mnemonic === "jsr" || mnemonic === "jmp") return null;
  switch (mode) {
    case "izx":
      return base ?? null;
    case "izy":
      return base === undefined ? null : (base + y) & 65535;
    case "zp":
      return bytes[1];
    case "zpx":
      return (bytes[1] + x) & 255;
    case "zpy":
      return (bytes[1] + y) & 255;
    case "abs":
      return word;
    case "absx":
      return (word + x) & 65535;
    case "absy":
      return (word + y) & 65535;
    default:
      return null;
  }
}

export function indirectPointer(bytes: Uint8Array, x: number) {
  const { mode } = OPCODES[bytes[0]];
  return mode === "izx" ? (bytes[1] + x) & 255 : mode === "izy" ? bytes[1] : null;
}
export async function writtenValue(
  op: number,
  { A, X, Y, FL, P }: Record<string, number>,
  read: () => Promise<number>,
  operand = 0,
) {
  const high = (operand >> 8) + 1;
  const carry = (FL ?? P) & 1;
  switch (OPCODES[op].mnemonic) {
    case "sta":
      return A;
    case "stx":
      return X;
    case "sty":
      return Y;
    case "sax":
      return A & X;
    case "tas":
    case "ahx":
      return A & X & high;
    case "shx":
      return X & high;
    case "shy":
      return Y & high;
    case "inc":
    case "isc":
    case "isb":
      return ((await read()) + 1) & 255;
    case "dec":
    case "dcp":
      return ((await read()) - 1) & 255;
    case "asl":
    case "slo":
      return ((await read()) << 1) & 255;
    case "lsr":
    case "sre":
      return (await read()) >> 1;
    case "rol":
    case "rla":
      return (((await read()) << 1) | carry) & 255;
    case "ror":
    case "rra":
      return ((await read()) >> 1) | (carry << 7);
    default:
      return null;
  }
}
