import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DropkickWasm } from "../vendor/dropkick.mjs";
const root = resolve(process.argv[2]);
const dir = resolve("native-tools");
const version = DropkickWasm.forAnalysis(await readFile("vendor/dropkick_wasm.wasm")).analysis({
  op: "version",
});
const manifest = { version, platform: process.platform, arch: process.arch, hashes: {} };
await mkdir(dir, { recursive: true });
for (const tool of ["dropkick", "dropkick-lsp"]) {
  const name = tool + (process.platform === "win32" ? ".exe" : "");
  const file = join(root, name);
  if (execFileSync(file, ["--version"], { encoding: "utf8" }).trim() !== version)
    throw Error("Mismatched " + tool);
  const data = await readFile(file);
  manifest.hashes[name] = createHash("sha256").update(data).digest("hex");
  await writeFile(join(dir, name), data, { mode: 0o755 });
}
await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));

// Development packages must never pick up native binaries from a previous build.
const includes = ["manifest.json", ...Object.keys(manifest.hashes)].map((name) => "!native-tools/" + name);
await writeFile(join(dir, "package.ignore"), [await readFile(".vscodeignore", "utf8"), ...includes, ""].join("\n"));
