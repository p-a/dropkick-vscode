import { createProject, ROOT } from "../test/support/project.mjs";
import { DropkickWasmHost, getDropkickConfig } from "../dist/test-lib/host.mjs";
import { analysis } from "../dist/test-lib/symbolIndex.mjs";
import assert from "node:assert/strict";
const clean = [],
  host = new DropkickWasmHost(ROOT);
async function bench(name, budget, fn) {
  const samples = [];
  for (let n = 0; n < 21; n++) {
    const start = performance.now();
    await fn(n);
    if (n) samples.push(performance.now() - start);
  }
  const p95 = samples.sort((a, b) => a - b)[18];
  console.log(name, p95.toFixed(2), "ms p95 /", budget, "ms");
  assert.ok(p95 <= budget, name + " exceeded latency budget");
}
try {
  const engine = analysis();
  const files = Array.from({ length: 128 }, (_, n) => "part" + n + ".asm");
  const inputs = Object.fromEntries(files.map((file, n) => [file, "label" + n + ": .fill 32," + n]));
  for (const file of files) engine.analysis({ op: "update", file, text: inputs[file] });
  const file = "main.asm";
  inputs[file] = "*=$1000\njsr label1\n" + files.map((f) => '#import "' + f + '"').join("\n");
  files.push(file);
  await bench("edit", 100, (n) => engine.analysis({ op: "update", file, text: inputs[file] + "\n// " + n }));
  for (const method of ["hover", "completion", "definition"]) {
    await bench(method, method === "definition" ? 50 : 30, () => {
      const r = engine.analysis({
        op: "query",
        file,
        files,
        method: "textDocument/" + method,
        params: { position: { line: 1, character: 6 } },
      });
      assert.ok(r && !r.error);
    });
  }
  const p = createProject({ after: (fn) => clean.push(fn) }, inputs);
  const cfg = { ...getDropkickConfig(), seed: 42, incremental: true };
  const build = async () => {
    const a = await host.assemble(p.file(file), cfg, p.dir);
    assert.ok(a.ok, a.log);
  };
  await bench("128 imports · edited leaf", 200, async (n) => {
    p.write(files[0], "label0: .fill 32," + n);
    await build();
  });
  await bench("small edited build", 50, async (n) => {
    p.write(file, "*=$1000\nlda #" + n + "\nrts");
    await build();
  });
  // Cancel a live request, not one with a signal that was aborted before entry.
  p.write(file, "*=$1000\n.fill 60000, floor(random()*256)");
  await bench("cancel", 100, async () => {
    const controller = new AbortController();
    const pending = host.assemble(p.file(file), { ...cfg, incremental: false }, p.dir, controller.signal);
    const timer = setTimeout(() => controller.abort(), 2);
    try {
      await assert.rejects(pending, /abort/i);
    } finally {
      clearTimeout(timer);
    }
  });
  p.write(file, "*=$1000\nrts");
  await build();
} finally {
  host.dispose();
  for (const fn of clean) await fn();
}
