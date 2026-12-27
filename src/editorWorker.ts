import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { DropkickWasm } from "../vendor/dropkick.mjs";

const engine = DropkickWasm.forAnalysis(readFileSync(workerData));
parentPort!.on("message", ({ id, request }) => {
  try {
    parentPort!.postMessage({ id, result: engine.analysis(request) });
  } catch (error) {
    parentPort!.postMessage({ id, error: String(error) });
  }
});
