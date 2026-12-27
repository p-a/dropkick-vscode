import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { AssembleReply, AssembleRequest } from "./assemblerWorker";

const MAX_WORKERS = 4;
const MAX_IDLE_WORKERS = 2;

/** Sends a request to the worker and waits for the answer. */
export type RunAssembler = (request: AssembleRequest) => Promise<AssembleReply>;

/** Threads for the bundled assembler. Each one works on one program at a time. */
export class AssemblerPool {
  private readonly idle: Worker[] = [];
  private readonly waiting: Array<() => void> = [];
  private readonly all = new Set<Worker>();
  private busy = 0;
  private isDisposed = false;

  constructor(private readonly workerPath: string) {}

  /**
   * Lend a worker to `job`. If `signal` aborts, the worker is stopped at once, whatever it does,
   * and the promise rejects with the reason.
   */
  async use<T>(job: (run: RunAssembler) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.busy >= MAX_WORKERS) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.busy += 1;
    }
    try {
      signal?.throwIfAborted();
      return await this.runJob(job, signal);
    } finally {
      // Hand the place over to the next job, if there is one
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.busy -= 1;
      }
    }
  }

  private async runJob<T>(job: (run: RunAssembler) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.isDisposed) {
      throw new Error("The extension has been stopped.");
    }
    const worker = this.idle.pop() ?? this.createWorker();
    worker.ref();
    const ended = new AbortController();
    const failure = new Promise<never>((_, reject) => {
      const options = { signal: ended.signal };
      once(worker, "exit", options).then(
        () => reject(new Error("The assembler thread has ended.")),
        reject, // its "error" event, or the end of this job
      );
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true, ...options });
    });
    failure.catch(() => {}); // also if nothing waits for it any more

    const run: RunAssembler = async (request) => {
      const reply = once(worker, "message", { signal: ended.signal });
      reply.catch(() => {});
      worker.postMessage(request);
      const [message] = await Promise.race([reply, failure]);
      return message as AssembleReply;
    };
    let isReusable = false;
    try {
      const result = await Promise.race([job(run), failure]);
      isReusable = true;
      return result;
    } finally {
      ended.abort();
      if (isReusable && !this.isDisposed && this.idle.length < MAX_IDLE_WORKERS) {
        worker.unref(); // don't keep the process alive
        this.idle.push(worker);
      } else {
        this.stop(worker);
      }
    }
  }

  private createWorker(): Worker {
    const worker = new Worker(this.workerPath);
    this.all.add(worker);
    worker.on("error", () => {}); // the job that uses it hears about it too
    worker.once("exit", () => {
      this.all.delete(worker);
      const index = this.idle.indexOf(worker);
      if (index >= 0) {
        this.idle.splice(index, 1);
      }
    });
    return worker;
  }

  private stop(worker: Worker): void {
    void worker.terminate();
  }

  dispose(): void {
    this.isDisposed = true;
    this.all.forEach((worker) => this.stop(worker));
  }
}
