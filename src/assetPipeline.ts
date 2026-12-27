import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { raster } from "./assets";
import { panel } from "./panels";
import { digest } from "./artifact";
import { cancellation } from "./jobs";
import { getDropkickConfig } from "./config";
import type { DropkickWasmHost } from "./wasmHost";
function filename(file: string) {
  if (!file || /["\\\r\n]/.test(file)) throw Error("Choose a simple asset path");
  return '"' + file + '"';
}
export function recipe(input: string, mode: string) {
  const header = [
    ".var raw = LoadBinary(" + filename(input) + ")",
    '.segmentdef Converted [start=$0000,outBin="converted.bin"]',
    ".segment Converted",
  ];
  const body: Record<string, string[]> = {
    "Strip PRG header": [".fill raw.getSize()-2,raw.get(i+2)"],
    "Pad sprites (63 → 64)": [
      '.assert "Whole sprites", mod(raw.getSize(),63), 0',
      ".for(var n=0;n<raw.getSize();n=n+63) {",
      "    .fill 63,raw.get(n+i)",
      "    .byte 0",
      "}",
    ],
    "Invert character set": [".fill raw.getSize(),255-(raw.get(i)&255)"],
    RLE: [
      ".var n=0",
      ".while (n < raw.getSize()) {",
      "    .var v=raw.get(n)",
      "    .var count=1",
      "    .while (n+count<raw.getSize() && count<255 && raw.get(n+count)==v) {",
      "        .eval count=count+1",
      "    }",
      "    .byte count,v",
      "    .eval n=n+count",
      "}",
      ".byte 0",
    ],
  };
  if (!body[mode]) throw Error("Unknown conversion");
  return [...header, ...body[mode], ""].join("\n");
}
// Reference decoder: indexed source pointer via self-modification, output via
// a second absolute address. Timing assumes no VIC stalls and same-page branches.
export function compression(bytes: Uint8Array) {
  let runs = 0;
  for (let n = 0; n < bytes.length;) {
    const start = n++;
    while (n < bytes.length && n - start < 255 && bytes[n] === bytes[start]) n++;
    runs++;
  }
  // LDX abs, BEQ, LDA abs, advance source by two (CLC/LDA/ADC/STA/BCC),
  // then STA abs, INC low, BNE, DEX, BNE per byte. JMP for next run.
  return {
    size: runs * 2 + 1,
    cycles:
      7 + 29 * runs + 17 * bytes.length + 6 * Math.floor(bytes.length / 256) + 6 * Math.floor(runs / 128),
  };
}
export function diskRecipe(format: string, label: string, parts: { name: string; file: string }[]) {
  if (
    !["d64", "d81", "g64"].includes(format) ||
    !parts.length ||
    [label, ...parts.map((p) => p.name)].some((n) => !/^[-A-Z0-9 _]{1,16}$/.test(n))
  )
    throw Error("Use 1–16 letters, numbers, spaces, underscores or dashes");
  const directory = parts
    .map(({ name }, n) => '    [name="' + name + '",segments="Part' + n + '"]')
    .join(",\n");
  const data = parts.map(({ file }, n) => {
    const p = "partData" + n;
    return (
      ".var " +
      p +
      "=LoadBinary(" +
      filename(file) +
      ")\n.segment Part" +
      n +
      " [start=(" +
      p +
      ".get(0)&255)+256*(" +
      p +
      ".get(1)&255)]\n.fill " +
      p +
      ".getSize()-2," +
      p +
      ".get(i+2)"
    );
  });
  return [
    '.disk [filename="image.' + format + '",format="' + format + '",name="' + label + '",id="42"] {',
    directory,
    "}",
    ...data,
    "",
  ].join("\n");
}
export function registerPipeline(context: vscode.ExtensionContext, host: DropkickWasmHost) {
  const register = (id: string, run: () => Promise<unknown>) =>
    context.subscriptions.push(vscode.commands.registerCommand("dropkick." + id, run));
  const save = async (make: (dir: string) => string) => {
    const out = await vscode.window.showSaveDialog({
      filters: { "Assembly recipe": ["asm"] },
      saveLabel: "Create recipe",
    });
    if (!out) return;
    const root = path.dirname(out.fsPath),
      text = make(root);
    const cfg = { ...getDropkickConfig(out), plugins: [], allowExecPlugins: false, strictKickass: false };
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Checking asset recipe", cancellable: true },
      async (_, token) => {
        const job = cancellation(token);
        try {
          const result = await host.assemble(out.fsPath, cfg, root, job.signal, false, {
            file: out.fsPath,
            text,
          });
          job.signal.throwIfAborted();
          if (!result.ok) throw Error(result.diagnostics[0]?.message ?? "Invalid recipe");
          await fs.writeFile(out.fsPath, text, { flag: "wx" });
        } finally {
          job.dispose();
        }
      },
    );
    return vscode.window.showTextDocument(out);
  };
  register("convertAsset", async () => {
    const input = (await vscode.window.showOpenDialog({ canSelectMany: false }))?.[0];
    if (!input) return;
    const bytes = await fs.readFile(input.fsPath);
    if (!bytes.length || bytes.length > 65536) throw Error("Expected 1–65536 bytes");
    const { size, cycles } = compression(bytes);
    const mode = await vscode.window.showQuickPick(
      ["Strip PRG header", "Pad sprites (63 → 64)", "Invert character set", "RLE"],
      { title: bytes.length + " B raw · " + size + " B RLE · ~" + cycles + " CPU cycles to expand" },
    );
    if (mode) return save((dir) => recipe(path.relative(dir, input.fsPath).split(path.sep).join("/"), mode));
  });
  register("createDisk", async () => {
    const files = await vscode.window.showOpenDialog({
      canSelectMany: true,
      filters: { "C64 programs": ["prg"] },
    });
    if (!files?.length) return;
    const format = await vscode.window.showQuickPick(["d64", "g64", "d81"], { title: "Disk image" });
    if (!format) return;
    const label = await vscode.window.showInputBox({ title: "Disk name", value: "DROPKICK" });
    if (!label) return;
    const names: string[] = [];
    for (const file of files) {
      const name = await vscode.window.showInputBox({
        title: "Directory entry for " + path.basename(file.fsPath),
        value: path.parse(file.fsPath).name.toUpperCase().slice(0, 16),
      });
      if (!name) return;
      names.push(name.toUpperCase());
    }
    return save((dir) =>
      diskRecipe(
        format,
        label.toUpperCase(),
        files.map((f, n) => ({
          name: names[n],
          file: path.relative(dir, f.fsPath).split(path.sep).join("/"),
        })),
      ),
    );
  });
  register("compareAssets", async () => {
    const files = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: "Choose two assets or exported builds",
    });
    if (!files) return;
    if (files.length !== 2) throw Error("Choose exactly two files");
    const inputs = await Promise.all(
      files.map(async (f) => {
        const bytes = await fs.readFile(f.fsPath);
        if (!f.fsPath.endsWith(".json")) return new Map([["raw", bytes]]);
        const record = JSON.parse(bytes.toString());
        if (record.version !== 1 || record.format !== "dropkick")
          throw Error("Expected a single build artifact");
        return new Map<string, Buffer>(
          record.outputs.map((o: { name: string; data: string; sha256: string }) => {
            const b = Buffer.from(o.data, "base64");
            if (digest(b) !== o.sha256) throw Error("Checksum mismatch");
            return [o.name, b];
          }),
        );
      }),
    );
    const common = [...inputs[0].keys()].filter((k) => inputs[1].has(k));
    if (!common.length) throw Error("No matching outputs");
    const name = common.length === 1 ? common[0] : await vscode.window.showQuickPick(common);
    if (!name) return;
    const mode = await vscode.window.showQuickPick(["Sprites", "Charset", "Bitmap"]);
    if (!mode) return;
    const [left, right] = inputs.map((m) => m.get(name)!);
    const offset = name === "<default>" || name.endsWith(".prg") ? 2 : 0;
    const frames = [left, right].map((b) => raster(mode, b.subarray(offset)));
    const width = frames[0].width + frames[1].width + 4,
      height = Math.max(...frames.map((f) => f.height));
    const pixels = Array<number>(width * height).fill(11);
    frames.forEach((f, n) =>
      f.pixels.forEach(
        (v, k) =>
          (pixels[Math.floor(k / f.width) * width + (k % f.width) + (n ? frames[0].width + 4 : 0)] = v),
      ),
    );
    let count = 0;
    for (let n = 0; n < Math.max(left.length, right.length); n++) if (left[n] !== right[n]) count++;
    return panel(context, "Asset comparison", {
      title: mode + " · " + count + " bytes changed",
      summary: files.map((f) => path.basename(f.fsPath)).join("   |   "),
      frame: { width, height, pixels, palette: frames[0].palette },
      info: [left, right]
        .map(
          (b) => b.length + " B · " + compression(b).size + " B RLE · ~" + compression(b).cycles + " cycles",
        )
        .join("\n"),
    });
  });
}
