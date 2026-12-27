import { createHash } from "node:crypto";
import * as path from "node:path";
import { analysis } from "./symbolIndex";
import type { WasmAssembleResult } from "./wasmHost";
import type { DropkickConfig } from "./config";
export const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
export function binaries(a: WasmAssembleResult) {
  return [...(a.prg ? [{ name: "<default>", bytes: a.prg }] : []), ...a.files].map(({ name, bytes }) => ({
    name,
    sha256: digest(bytes),
    data: Buffer.from(bytes).toString("base64"),
  }));
}
export function artifact(a: WasmAssembleResult, c: DropkickConfig, root: string, tests: unknown[] = []) {
  const relative = (file: string) =>
    path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join("/") : file;
  const inputs = Object.entries(a.inputHashes ?? {})
    .map(([file, sha256]) => ({ file: relative(file), sha256 }))
    .sort((a, b) => a.file.localeCompare(b.file));
  const options = {
    target: c.buildTarget,
    profile: c.profile,
    seed: c.seed,
    defines: c.defines,
    strictKickass: c.strictKickass,
    libDirs: c.libDirs.map(relative),
    variablesHash: digest(JSON.stringify(c.cmdLineVars)),
    plugins: c.plugins.map(digest),
  };
  const tool = analysis().analysis({ op: "version" });
  const origin = <T extends { file: string }>(o: T) => ({ ...o, file: relative(o.file) });
  const s = a.snapshot;
  return {
    format: "dropkick",sessionId:a.session?.id,
    version: 1,
    tool,
    entry: relative(a.entryPath),
    inputs,
    options,
    inputHash: digest(JSON.stringify([tool, options, inputs])),
    outputs: binaries(a),
    symbols: [...a.parsedSym.flat],
    blocks: s?.blocks.map(origin),
    emissions: s?.emissions.map(origin),
    truncated: s?.truncated,
    lines: Array.from({ length: 1 + a.files.length }, (_, n) => {
      const l = a.lineTable?.(n - 1);
      return (
        l && {
          output: n - 1,
          files: l.files.map(relative),
          calls: Array.from(l.calls),
          data: Array.from(l.data),
        }
      );
    }),
    tests,
  };
}
export function inspectArtifact(text: string) {
  const a = JSON.parse(text);
  if (a.format !== "dropkick" || a.version !== 1 || !Array.isArray(a.outputs))
    throw Error("Unsupported Dropkick artifact");
  for (const o of a.outputs)
    if (digest(Buffer.from(o.data, "base64")) !== o.sha256) throw Error("Artifact checksum mismatch");
  return [
    a.entry + " · " + a.tool,
    a.inputHash,
    ...a.outputs.map((o: { name: string; sha256: string }) => o.name + " " + o.sha256),
    ...a.tests.map(
      (t: { name: string; passed: boolean; cycles: number }) =>
        (t.passed ? "PASS " : "FAIL ") + t.name + " " + (t.cycles ?? "") + " cycles",
    ),
    ...a.emissions.map(
      (e: { address: string; bytes: string; mnemonic: string; file: string; line: number }) =>
        e.address + "  " + e.bytes + "  " + e.mnemonic + "  " + e.file + ":" + (e.line + 1),
    ),
  ].join("\n");
}
