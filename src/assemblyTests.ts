import {ntscArgs} from "./viceProcess";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { execute, ExecutionCase } from "./executionTest";
import { specification, Suite } from "./projectModel";
import type { DropkickWasmHost } from "./wasmHost";
export type Outcome = {
  id: string;
  name: string;
  file: string;
  line: number;
  passed: boolean;
  message: string;
  cycles?: number;
  counts?: { branches: unknown[] };
  statements?: { file: string; line: number; hits: number }[];
  baselineName?: string;
  metrics?: { max: number; bytes: number; average: number };
  column?: number;
  coverage?: { file: string; line: number }[];
};

export async function collect(host: DropkickWasmHost, s: Suite, signal?: AbortSignal) {
  const result = await host.assemble(s.entry, s.config, s.root, signal, true);
  const cases: Outcome[] = [];
  const seen = new Map<string, number>();
  const push = (item: Omit<Outcome, "id">) => {
    const key = JSON.stringify([item.file, item.name]);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    cases.push({ ...item, id: key + "#" + n, name: item.name + (n > 1 ? " #" + n : "") });
  };
  if (!result.ok) {
    for (const d of result.diagnostics.filter((d) => d.severity === "error"))
      push({
        name: "Assembly",
        file: d.file,
        line: Math.max(0, d.line - 1),
        message: d.message,
        passed: false,
      });
    if (!cases.length) throw Error("Assembly failed");
  } else {
    if (!result.snapshot) throw Error("Missing test results");
    result.snapshot.checks.forEach(push);
  }
  const file = path.join(s.root, "dropkick.tests.json");
  const text = await fs.readFile(file, "utf8").catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  const execution = new Map<string, ExecutionCase>();
  if (text !== undefined && result.ok) {
    for (const test of specification(text, s)) {
      push({
        file,
        line: test.location?.line ?? 0,
        column: test.location?.column,
        name: test.name,
        passed: false,
        message: "Not run",
      });
      execution.set(cases[cases.length - 1].id, test);
    }
  }
  return {
    assembly: result,
    execution,
    cases,
    async run(
      item: Outcome,
      vice?: string,
      runSignal = signal,
      propose = false,
      forceTrace = false,
      candidate?: { version: number; baselines: Record<string, { cycles: number; bytes: number }> },
    ) {
      const test = execution.get(item.id);
      if (!test) return item;
      try {
        let baseline;
        const key = test.performance?.baseline;
        if (key && !propose) {
          const data =
            candidate ?? JSON.parse(await fs.readFile(path.join(s.root, "dropkick.baselines.json"), "utf8"));
          baseline = data.baselines?.[key];
          if (
            data.version !== 1 ||
            ![baseline?.cycles, baseline?.bytes].every((n) => Number.isSafeInteger(n) && n >= 0)
          )
            throw Error("Invalid or missing performance baseline " + key);
        }
        const stats = await execute(
          test,
          result,
          vice,
          baseline,
          runSignal,
          undefined,
          forceTrace,
          ntscArgs(s.config.viceArgs??[]),
        );
        return { ...item, ...stats, passed: !stats.failure, message: stats.failure ?? "" };
      } catch (e) {
        return { ...item, passed: false, message: String(e) };
      }
    },
  };
}
