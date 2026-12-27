import * as vscode from "vscode";
import { normalizePosixPath } from "./diagnosticsParser";

export type MemoryBank = "ram" | "cpu";
export interface MemoryStop {
  number: number;
  banks: string[];
  entry?: string;
  pc: number;
  read: (bank: MemoryBank) => Promise<Uint8Array>;
}

/** All visible maps share one lazy read per bank at the active stop. */
export class LiveMemory {
  private readonly changes = new vscode.EventEmitter<void>();
  private session?: string;
  private stop?: MemoryStop;
  private readonly reads = new Map<MemoryBank, Promise<Uint8Array>>();

  get entry() { return this.stop?.entry; }

  select(session?: string, stop?: MemoryStop) {
    if (this.session === session && this.stop === stop) return;
    this.session = session;
    this.stop = stop;
    this.reads.clear();
    this.changes.fire();
  }

  follow(view: vscode.WebviewPanel, entry?: string) {
    let source: MemoryBank | "assembly" = "ram";
    let ready = false;
    let revision = 0;
    let shown: MemoryStop | undefined;
    const post = (state: object) => view.webview.postMessage({ memory: true, source, ...state });
    const refresh = async () => {
      const rev = ++revision;
      if (!ready || !view.visible || source === "assembly") return;
      const { session, stop } = this;
      if (!session || (entry && stop?.entry && normalizePosixPath(entry) !== normalizePosixPath(stop.entry))) {
        shown = undefined;
        await post({ state: "inactive" });
        return;
      }
      if (!stop) {
        await post({ state: "running", session });
        return;
      }
      if (shown === stop) return;
      try {
        const request = this.reads.get(source) ?? stop.read(source);
        this.reads.set(source, request);
        const bytes = await request;
        if (rev !== revision) return;
        if (await post({ state: "paused", session, number: stop.number, banks: stop.banks, pc: stop.pc, bytes: bytes.buffer }) && rev === revision)
          shown = stop;
      } catch (error) {
        if (rev !== revision) return;
        this.reads.delete(source);
        await post({ state: "error", session, error: String(error) });
      }
    };
    const update = () => { void refresh().catch(() => { /* panel closed during delivery */ }); };
    const listeners = [
      this.changes.event(update),
      view.onDidChangeViewState(update),
      view.webview.onDidReceiveMessage(message => {
        if (message?.memory === "ready") {
          ready = true;
        } else if (["ram", "cpu", "assembly"].includes(message?.memory)) {
          source = message.memory;
        } else return;
        shown = undefined;
        update();
      }),
    ];
    view.onDidDispose(() => {
      ++revision;
      listeners.forEach(listener => listener.dispose());
    });
  }

  dispose() {
    this.changes.dispose();
    this.reads.clear();
    this.stop = undefined;
  }
}
