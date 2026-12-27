import type { Saved } from "./stackHistory";
import type { AssemblySnapshot } from "../vendor/dropkick.mjs";
import type { LineMap, MappedLocation } from "./lineMap";
import { readBank } from "./machineState";
import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";

const hex = (n: number) => "$" + n.toString(16).padStart(4, "0");
const word = (bytes: Uint8Array, i: number) => bytes[i] | (bytes[(i + 1) & 0xffff] << 8);

/** Keep constants, operand labels and data out of nearest-code-label searches. */
export class StackCode {
  readonly op = new Map<number, number>();
  private readonly prior = new Map<number, number>();
  private readonly macroNames = new Map<string, string>();

  constructor(
    readonly symbols: Map<number, string>,
    emissions: AssemblySnapshot["emissions"] = [],
    source: AssemblySnapshot["source"] = [],
  ) {
    for (const { file, line, text } of source) {
      const match = /^\s*(?:[\w.]+\s*:)?\s*:?([a-zA-Z_][\w.]*)\s*\(/.exec(text);
      if (match) this.macroNames.set(file + ":" + (line + 1), match[1]);
    }
    for (const row of emissions) {
      const pc = parseInt(row.address.slice(1), 16);
      const opcode = parseInt(row.bytes.slice(0, 2), 16);
      if (pc > 0xffff || !Number.isFinite(opcode)) continue;
      this.op.set(pc, opcode);
      if (opcode !== 0x60 && opcode !== 0x40) this.prior.set(pc + (row.bytes.length + 1) / 3, pc);
    }
  }

  expansion(site: MappedLocation) {
    return this.macroNames.get(site.file + ":" + site.line) ?? sourceOf(site)?.name + ":" + site.line;
  }

  name(pc: number) {
    const exact = this.symbols.get(pc);
    if (exact) return exact + " (" + hex(pc) + ")";
    let at = pc;
    while (this.op.has(at) && pc - at < 4096) {
      const prev = this.prior.get(at);
      if (prev === undefined || prev >= at) break;
      const label = this.symbols.get(prev);
      if (label) return label + " +$" + (pc - prev).toString(16).padStart(2, "0") + " (" + hex(pc) + ")";
      at = prev;
    }
    return hex(pc);
  }

  reaches(target: number, pc: number) {
    if (target === pc) return true;
    if (!this.op.size) return target < pc && pc - target <= 255;
    for (let at = pc; at > target && pc - at < 4096;) {
      const prev = this.prior.get(at);
      if (prev === undefined || prev >= at) break;
      if (prev === target) return true;
      at = prev;
    }
    return false;
  }
}

export interface StackFrame {
  pc: number;
  slot?: number;
  uncertain?: boolean;
  evidence?: "recorded" | "stepped";
  interrupt?: "BRK" | "NMI" | "IRQ" | "IRQ/NMI";
}

export interface StackReport {
  frames: StackFrame[];
  sp?: number;
  page?: Uint8Array;
  error?: string;
  saved?: ReadonlyMap<number, Saved>;
}

// JSR pushes the address of its final operand, high byte first. RTS adds one.
const callSite = (page: Uint8Array, slot: number) => (word(page, slot) - 2) & 0xffff;

// Hardware interrupts save P, low PC and high PC. BRK saves PC+2 and sets B
// in the stacked copy of P. A plausible status byte alone is insufficient.
function interruptSite(code: StackCode, page: Uint8Array, slot: number) {
  if (slot > 253 || !(page[slot] & 0x20)) return;
  const brk = !!(page[slot] & 0x10);
  const pc = (word(page, slot + 1) - (brk ? 2 : 0)) & 0xffff;
  if (code.op.size && (!code.op.has(pc) || (brk && code.op.get(pc) !== 0))) return;
  return { pc, brk };
}

function interruptFrame(
  code: StackCode,
  child: number,
  page: Uint8Array,
  slot: number,
  cpu: Uint8Array,
): StackFrame | undefined {
  const site = interruptSite(code, page, slot);
  if (!site) return;
  const irq = word(cpu, 0xfffe);
  const nmi = word(cpu, 0xfffa);
  const hook = (address: number) => word(cpu, address) !== 0 && code.reaches(word(cpu, address), child);
  const irqMatch = irq !== 0 && (code.reaches(irq, child) || (irq === 0xff48 && hook(site.brk ? 0x316 : 0x314)));
  const nmiMatch = nmi !== 0 && (code.reaches(nmi, child) || (nmi === 0xfe43 && hook(0x318)));
  if (site.brk) {
    if (!irqMatch || cpu[site.pc] !== 0) return;
    return { pc: site.pc, slot, interrupt: "BRK" };
  }
  if (!irqMatch && !nmiMatch) return;
  const interrupt = irqMatch && nmiMatch ? "IRQ/NMI" : irqMatch ? "IRQ" : "NMI";
  return { pc: site.pc, slot, interrupt };
}

export function unwind(
  code: StackCode,
  pc: number,
  sp: number,
  page: Uint8Array,
  cpu: Uint8Array,
  saved: ReadonlyMap<number, Saved> = new Map(),
): StackReport {
  const frames: StackFrame[] = [{ pc }];
  let skipped = false;
  for (let slot = sp + 1; slot < 255; slot++) {
    const observed = saved.get(slot);
    if (observed) {
      if (observed.kind === "JSR") {
        if (callSite(page, slot) === observed.pc) {
          frames.push({ pc: observed.pc, slot, evidence: observed.evidence });
          skipped = false;
        }
        slot++;
      }
      continue;
    }
    // Never consume an observed push as part of a speculative address.
    if (saved.has(slot + 1)) continue;
    const interrupted = interruptFrame(code, frames.at(-1)!.pc, page, slot, cpu);
    if (interrupted && !saved.has(slot + 2)) {
      frames.push({ ...interrupted, uncertain: true });
      slot += 2;
      skipped = false;
      continue;
    }
    const site = callSite(page, slot);
    if (
      cpu[site] === 0x20 &&
      (!code.op.size || code.op.get(site) === 0x20) &&
      code.reaches(word(cpu, (site + 1) & 65535), frames.at(-1)!.pc)
    ) {
      frames.push({ pc: site, slot, uncertain: skipped || !code.op.size });
      slot++;
      skipped = false;
    } else {
      // PHA, PHP and application data may be interleaved with return words.
      skipped = true;
    }
  }
  return { frames, sp, page, saved };
}

export async function inspectStack(
  client: ViceBinaryMonitorClient,
  code: StackCode,
  pc: number,
  sp: number,
  saved?: ReadonlyMap<number, Saved>,
): Promise<StackReport> {
  const page = await client.getMemory(0x100, 0x1ff, 0, 0, false);
  if (page.length !== 256) throw Error("Incomplete stack page");
  const sites = new Set<number>();
  let vectors = false;
  for (let slot = sp + 1; slot < 255; slot++) {
    if (saved?.has(slot) || saved?.has(slot + 1)) continue;
    const site = callSite(page, slot);
    if (!code.op.size || code.op.get(site) === 0x20) sites.add(site);
    const interrupt = interruptSite(code, page, slot);
    if (interrupt) {
      vectors = true;
      if (interrupt.brk) sites.add(interrupt.pc);
    }
  }
  // Validate against live CPU-visible opcodes, including patches and bank switches.
  // Limit round trips even for a stack full of arbitrary data.
  if (sites.size > 4 || sites.has(0xffff) || sites.has(0xfffe))
    return unwind(code, pc, sp, page, await readBank(client, 0), saved);
  const cpu = new Uint8Array(65536);
  if (vectors) {
    const data = await client.getMemory(0xfffa, 0xffff, 0, 0, false);
    if (data.length !== 6) throw Error("Incomplete interrupt vectors");
    cpu.set(data, 0xfffa);
    if (word(cpu, 0xfffe) === 0xff48 || word(cpu, 0xfffa) === 0xfe43)
      cpu.set(await client.getMemory(0x314, 0x319, 0, 0, false), 0x314);
  }
  for (const site of sites) {
    const data = await client.getMemory(site, site + 2, 0, 0, false);
    if (data.length !== 3) throw Error("Incomplete call instruction");
    cpu.set(data, site);
  }
  return unwind(code, pc, sp, page, cpu, saved);
}

function sourceOf(location?: MappedLocation) {
  return location ? { name: location.file.split(/[\\/]/).pop(), path: location.file } : undefined;
}

export function stackFrames(report: StackReport, code: StackCode, lines?: LineMap, bank: (pc: number) => string = () => "RAM") {
  let id = 0;
  return report.frames.flatMap((frame) => {
    const { pc, uncertain, interrupt } = frame;
    const overlay = bank(pc);
    const visible = overlay === "RAM";
    const location = visible ? lines?.locate(pc) : undefined;
    const note = frame.evidence
      ? " [" + frame.evidence + "]"
      : interrupt
        ? " [possible " + interrupt + "]"
        : uncertain
          ? " [possible caller]"
          : "";
    const runtime = {
      id: ++id,
      name: (visible ? code.name(pc) : overlay + " (" + hex(pc) + ")") + note,
      line: location?.line ?? 0,
      column: 1,
      instructionPointerReference: "0x" + hex(pc).slice(1),
      source: sourceOf(location),
    };
    const expansions = ((visible && lines?.expansions(pc)) || []).map((site) => ({
      id: ++id,
      name: "[macro] " + code.expansion(site),
      line: site.line,
      column: 1,
      source: sourceOf(site),
    }));
    return [runtime, ...expansions];
  });
}

/** These are descriptions of the live stack, never editable historical registers. */
export function stackDiagnostics(report: StackReport, code: StackCode, bank: (pc: number) => string = () => "RAM") {
  const name = (pc: number) => bank(pc) === "RAM" ? code.name(pc) : bank(pc) + " (" + hex(pc) + ")";
  const { sp, page, saved } = report;
  const variables: { name: string; value: string; variablesReference: number; memoryReference?: string }[] =
    [];
  const byte = (value: number) => "$" + value.toString(16).padStart(2, "0");
  const add = (name: string, value: string, slot?: number) =>
    variables.push({
      name,
      value,
      variablesReference: 0,
      ...(slot === undefined ? {} : { memoryReference: "0x" + (256 + slot).toString(16).padStart(4, "0") }),
    });
  if (sp === undefined) {
    add("Stack unavailable", "VICE did not supply SP");
    return variables;
  }
  add("Usage", 255 - sp + " / 256 bytes above SP " + byte(sp));
  if (sp < 16) add("Low stack space", sp + 1 + " pushes until SP wraps");
  if (report.error) add("Stack unavailable", report.error);
  if (!page) return variables;
  const occupied = new Set<number>();
  for (const frame of report.frames) {
    const { slot, pc, interrupt } = frame;
    if (slot === undefined) continue;
    occupied.add(slot).add(slot + 1);
    const location = hex(256 + slot);
    if (interrupt) {
      occupied.add(slot + 2);
      add(
        location + " · possible " + interrupt,
        "Saved P " + byte(page[slot]) + " · RTI to " + hex(word(page, slot + 1)),
        slot,
      );
    } else {
      const kind = frame.evidence ?? (frame.uncertain ? "possible" : "inferred");
      const observed = saved?.get(slot);
      const target = observed?.kind === "JSR" ? " → " + name(observed.target) : "";
      add(
        location + " · " + kind + " JSR",
        name(pc) + target + " · RTS to " + hex((pc + 3) & 65535),
        slot,
      );
    }
  }
  saved?.forEach((value, slot) => {
    const location = hex(256 + slot);
    occupied.add(slot);
    if (value.kind === "JSR") {
      occupied.add(slot + 1);
      const expected = (value.pc + 2) & 65535;
      const actual = word(page, slot);
      if (actual !== expected)
        add(
          location + " · return address changed",
          "Expected " +
            hex(expected) +
            ", found " +
            hex(actual) +
            " · check for stack corruption or a custom return",
          slot,
        );
    } else {
      const changed = page[slot] === value.value ? "" : " · now " + byte(page[slot]);
      add(
        location + " · saved " + value.kind,
        byte(value.value) + changed + " · pushed at " + hex(value.pc),
        slot,
      );
    }
  });
  const unclassified = 255 - sp - occupied.size;
  if (unclassified > 0) add("Unclassified", unclassified + " bytes · see raw stack");
  return variables;
}
