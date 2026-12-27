import { Worker } from "node:worker_threads";
import * as path from "node:path";
import type { CancellationToken } from "vscode";

export function cancellation(token: CancellationToken) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const sub = token.onCancellationRequested(stop);
  if (token.isCancellationRequested) stop();
  return { signal: controller.signal, dispose: () => sub.dispose() };
}
export class LatestJob {
  private active?: AbortController;
  async run<T>(task: (signal: AbortSignal) => Promise<T>) {
    this.dispose();
    const current = (this.active = new AbortController());
    try {
      const result = await task(current.signal);
      current.signal.throwIfAborted();
      return result;
    } finally {
      if (this.active === current) this.active = undefined;
    }
  }
  dispose() {
    this.active?.abort();
    this.active = undefined;
  }
}
// Isolate CPU-heavy requests from language completions. A cancellation can
// terminate WASM even while the worker's event loop is busy.
export async function background<T>(request: object, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const root = typeof __dirname === "string" ? path.dirname(__dirname) : process.cwd();
  const worker = new Worker(path.join(root, "dist/editorWorker.js"), {
    workerData: path.join(root, "vendor/dropkick_wasm.wasm"),
  });
  let stop = () => {};
  try {
    return await new Promise<T>((resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      worker.once("error", reject);
      worker.once("exit", () => reject(Error("Analysis worker stopped")));
      worker.once("message", (m) => (m.error ? reject(Error(m.error)) : resolve(m.result)));
      worker.postMessage({ id: 1, request });
    });
  } finally {
    signal.removeEventListener("abort", stop);
    await worker.terminate();
  }
}
