import type { TraceStep } from "./machineState";

export interface ObservedStep {
  pc: number;
  sp: number;
  op?: number;
  // A multi-instruction step may have replaced the entire stack.
  returnsTo?: { pc: number; sp: number };
  a?: number;
  x?: number;
  y?: number;
  p?: number;
}

export type Saved =
  | { kind: "JSR"; pc: number; target: number; evidence: "recorded" | "stepped" }
  | { kind: "A" | "X" | "Y" | "P"; pc: number; value: number };

/** Only trust a contiguous stretch of execution. A pop retires its old slots. */
export class StackHistory {
  readonly saved = new Map<number, Saved>();
  private previous?: ObservedStep;
  private transfer?: { kind: "X" | "Y"; value: number };
  private end?: { pc: number; sp: number };

  clear() {
    this.saved.clear();
    this.previous = this.end = this.transfer = undefined;
  }

  begin(step: ObservedStep) {
    if (this.end && (this.end.pc !== step.pc || this.end.sp !== step.sp)) this.clear();
    this.previous = step;
  }

  finish(pc: number, sp: number | undefined, evidence: "recorded" | "stepped" = "stepped") {
    const prev = this.previous;
    this.previous = undefined;
    if (!prev || sp === undefined || prev.op === 0x9a) return this.clear();
    this.end = { pc, sp };
    if (prev.returnsTo) {
      this.transfer = undefined;
      if (pc !== prev.returnsTo.pc || sp !== prev.returnsTo.sp) return this.clear();
      for (const slot of this.saved.keys()) if (slot <= sp) this.saved.delete(slot);
      return;
    }
    const delta = prev.sp - sp;
    // 6510 saves X and Y via TXA/TYA followed by PHA. Require both the
    // observed transfer and a matching accumulator at the very next step.
    const transfer = this.transfer;
    this.transfer = undefined;
    if (delta === 0) {
      if (prev.op === 0x8a && prev.x !== undefined) this.transfer = { kind: "X", value: prev.x };
      if (prev.op === 0x98 && prev.y !== undefined) this.transfer = { kind: "Y", value: prev.y };
      return;
    }
    if (delta < -3 || delta > 3) return this.clear(); // wrap or a replaced stack
    if (delta < 0) {
      for (const slot of this.saved.keys()) {
        if (slot <= sp) this.saved.delete(slot);
      }
      return;
    }
    const slot = sp + 1;
    if (delta === 2 && prev.op === 0x20) {
      this.saved.set(slot, { kind: "JSR", pc: prev.pc, target: pc, evidence });
    } else if (delta === 1 && prev.op === 0x48 && prev.a !== undefined) {
      const kind = transfer && transfer.value === prev.a ? transfer.kind : "A";
      this.saved.set(slot, { kind, pc: prev.pc, value: prev.a });
    } else if (delta === 1 && prev.op === 0x08 && prev.p !== undefined) {
      this.saved.set(slot, { kind: "P", pc: prev.pc, value: prev.p | 0x30 });
    }
  }

  get awaitingReturn() { return !!this.previous?.returnsTo; }

  validate(page: Uint8Array) {
    if (page.length !== 256) return this.clear();
    for (const [slot, value] of this.saved) {
      const match = value.kind === "JSR"
        ? (page[slot] | (page[slot+1] << 8)) === ((value.pc + 2) & 0xffff)
        : page[slot] === value.value;
      if (!match) this.saved.delete(slot);
    }
  }

  replay(trace: TraceStep[], pc: number, sp?: number) {
    this.clear();
    trace.forEach(([address, , regs, , , op, , , , status], i) => {
      const next = trace[i + 1];
      this.begin({ pc: address, sp: regs[3], op, a: regs[0], x: regs[1], y: regs[2], p: status });
      this.finish(next?.[0] ?? pc, next?.[2][3] ?? sp, "recorded");
    });
  }
}
