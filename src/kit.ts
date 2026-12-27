import { readFileSync } from "node:fs";
import { lstat, mkdtemp, rename, rm, realpath, mkdir, writeFile, readFile } from "node:fs/promises";
import * as path from "node:path";
import { analysis } from "./symbolIndex";
export type Preset = {
  target?: string;
  profile?: string;
  video?: "PAL" | "NTSC" | "NTSC-OLD" | "PAL-N";
  budget?: number;
  stopOnEntry?: boolean;
};
type Manifest = { version: number; requires: string; presets: Record<string, Preset>; default: string };
let version: string | undefined;
const manifests = new Map<string, Manifest | undefined>();
export function forgetKits() {
  manifests.clear();
}
export function engineVersion() {
  return (version ??= String(analysis().analysis({ op: "version" })));
}
export function preset(root: string, name?: string, warn?: (message: string) => void) {
  let data: Manifest;
  try {
    if (!manifests.has(root))
      manifests.set(root, JSON.parse(readFileSync(path.join(root, "dropkick.studio.json"), "utf8")));
    const saved = manifests.get(root);
    if (!saved && !name) return;
    if (!saved) throw Error("Missing dropkick.studio.json");
    data = saved;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !name) {
      manifests.set(root, undefined);
      return;
    }
    throw e;
  }
  if (data.version !== 1) throw Error("Unsupported Studio manifest format");
  // Older manifests pinned just the product and protocol. Preserve the exact
  // fingerprint comparison whenever the manifest includes one.
  const legacyVersion = engineVersion().replace(/ \/ [0-9a-f]{64}$/, "");
  if (data.requires !== engineVersion() && data.requires !== legacyVersion) {
    const message =
      "Project requires " +
      data.requires +
      " · installed " +
      engineVersion() +
      ". Update the extension or project kit.";
    if (!warn) throw Error(message);
    warn(message);
  }
  const key = name || data.default,
    p = data.presets?.[key];
  if (
    !Object.hasOwn(data.presets ?? {}, key) ||
    !p ||
    typeof p !== "object" ||
    Array.isArray(p) ||
    [p.profile, p.target].some((v) => v !== undefined && typeof v !== "string") ||
    (p.video !== undefined && !["PAL", "NTSC", "NTSC-OLD", "PAL-N"].includes(p.video)) ||
    (p.budget !== undefined && (!Number.isSafeInteger(p.budget) || p.budget < 0)) ||
    (p.stopOnEntry !== undefined && typeof p.stopOnEntry !== "boolean")
  )
    throw Error("Invalid Studio preset " + key);
  return { key, p, names: Object.keys(data.presets) };
}
export const workflow = [
  "name: Dropkick",
  "on: [push, pull_request]",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  detect:",
  "    runs-on: ubuntu-latest",
  "    outputs:",
  "      vice: ${{ steps.requirements.outputs.vice }}",
  "    steps:",
  "      - uses: actions/checkout@v7",
  "        with:",
  "          persist-credentials: false",
  "      - uses: actions/setup-node@v7",
  "        with:",
  "          node-version: 22",
  "      - id: requirements",
  "        run: |",
  "          required=$(node .dropkick/dist/testRunner.js --needs-vice)",
  "          echo \"vice=$required\" >> \"$GITHUB_OUTPUT\"",
  "  test:",
  "    needs: detect",
  "    runs-on: ${{ needs.detect.outputs.vice == 'true' && 'macos-latest' || 'ubuntu-latest' }}",
  "    steps:",
  "      - uses: actions/checkout@v7",
  "        with:",
  "          persist-credentials: false",
  "      - uses: actions/setup-node@v7",
  "        with:",
  "          node-version: 22",
  "      - name: Install VICE for emulator tests",
  "        if: needs.detect.outputs.vice == 'true'",
  "        run: |",
  "          brew install vice",
  "          echo \"DROPKICK_VICE=$(command -v x64sc)\" >> \"$GITHUB_ENV\"",
  "      - run: node .dropkick/dist/testRunner.js --doctor",
  "      - run: node .dropkick/dist/testRunner.js > results.json",
  "        env:",
  "          DROPKICK_COVERAGE: coverage.json",
  "          DROPKICK_TRENDS: trends.jsonl",
  "          DROPKICK_JUNIT: results.xml",
  "          DROPKICK_ARTIFACT: build.json",
  "      - uses: actions/upload-artifact@v7",
  "        if: always()",
  "        with:",
  "          name: dropkick",
  "          path: |",
  "            results.*",
  "            coverage.json",
  "            build.json",
  "            trends.jsonl",
  "",
].join("\n");
export async function makeKit(root: string, extension: string, config: Preset, update = false) {
  const files = new Map<string, string | Buffer>([
    [
      "dropkick.studio.json",
      JSON.stringify(
        { version: 1, requires: engineVersion(), default: "dev", presets: { dev: config } },
        null,
        2,
      ) + "\n",
    ],
    [".github/workflows/dropkick.yml", workflow],
  ]);
  for (const f of [
    "dist/testRunner.js",
    "dist/assemblerWorker.js",
    "dist/editorWorker.js",
    "vendor/dropkick_wasm.wasm",
  ])
    files.set(".dropkick/" + f, await readFile(path.join(extension, f)));
  // vsce gives the root LICENSE a .txt suffix in the packaged extension.
  const license = await readFile(path.join(extension, "LICENSE")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return readFile(path.join(extension, "LICENSE.txt"));
  });
  files.set(".dropkick/LICENSE", license);
  if (update) {
    const manifest = JSON.parse(await readFile(path.join(root, "dropkick.studio.json"), "utf8"));
    if (manifest.version !== 1) throw Error("Unsupported Studio manifest format");
    files.delete(".github/workflows/dropkick.yml");
    files.delete("dropkick.studio.json");
    files.set(
      "dropkick.studio.json",
      JSON.stringify({ ...manifest, requires: engineVersion() }, null, 2) + "\n",
    );
    const dir = await mkdtemp(path.join(root, ".kit-"));
    const undo: Array<() => Promise<void>> = [];
    try {
      const base = await realpath(root);
      for (const [name, data] of files) {
        const dest = path.join(root, name),
          tmp = path.join(dir, String(undo.length));
        await writeFile(tmp, data);
        await mkdir(path.dirname(dest), { recursive: true });
        if ((await realpath(path.dirname(dest))) !== path.dirname(path.join(base, name)))
          throw Error("Unexpected link in kit path");
        let saved = true;
        try {
          if (!(await lstat(dest)).isFile()) throw Error("Expected an ordinary kit file at " + dest);
          await rename(dest, tmp + ".old");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          saved = false;
        }
        undo.push(() => (saved ? rename(tmp + ".old", dest) : rm(dest, { force: true })));
        await rename(tmp, dest);
      }
    } catch (error) {
      for (const restore of undo.reverse()) await restore();
      await rm(dir, { recursive: true });
      throw error;
    }
    await rm(dir, { recursive: true });
    forgetKits();
    return [];
  }
  const skipped: string[] = [];
  for (const [f, data] of files) {
    const file = path.join(root, f);
    await mkdir(path.dirname(file), { recursive: true });
    try {
      await writeFile(file, data, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      skipped.push(f);
    }
  }
  forgetKits();
  return skipped;
}
