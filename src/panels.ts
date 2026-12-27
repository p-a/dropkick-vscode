import type { LiveMemory } from "./liveMemory";
import {listen} from "./panelMessages";
import * as vscode from "vscode";
import { history } from "./projectModel";
import { benchmark, hires } from "./assetTools";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { editPixel, describe, formats, raster, extract, DiskFile, pixelOffset } from "./assets";
import { hex, image, mapping } from "./hardware";
import { layout } from "./memoryMap";
import type { DropkickSymbolRegistry } from "./languageFeatures";
import { normalizePosixPath } from "./diagnosticsParser";

export function panel(context: vscode.ExtensionContext, title: string, data: object) {
  const view = vscode.window.createWebviewPanel("dropkick.preview", title, vscode.ViewColumn.Beside, {
    enableScripts: true,
    localResourceRoots: [],
    retainContextWhenHidden: true,
  });
  const nonce = randomBytes(16).toString("hex");
  const script = readFileSync(path.join(context.extensionPath, "media/panel.js"), "utf8");
  const html = readFileSync(path.join(context.extensionPath, "media/panel.html"), "utf8");
  view.webview.html = html
    .replaceAll("NONCE", nonce)
    .replace("SCRIPT_BODY", () => script)
    .replace("INITIAL_DATA", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
  return view;
}

const colors = ["#69cdd0", "#f4b670", "#9990f7", "#85cc86", "#f483ac", "#70a9ee", "#cdcd78"];
export function registerMap(context: vscode.ExtensionContext, registry: DropkickSymbolRegistry, live: LiveMemory) {
  registerHardware(context);
  for (const memory of [false, true])
    context.subscriptions.push(
      vscode.commands.registerCommand(
        memory ? "dropkick.previewMemory" : "dropkick.previewAsset",
        (uri?: vscode.Uri) =>
          preview(context, registry, memory, uri).catch((e) => vscode.window.showErrorMessage(String(e))),
      ),
    );
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.visualMemory", () => {
      const doc = vscode.window.activeTextEditor?.document;
      const debugging = vscode.debug.activeDebugSession?.type === "dropkick-vice";
      const program = live.entry ? registry.entry(normalizePosixPath(live.entry))
        : doc && registry.program(normalizePosixPath(doc.uri.fsPath));
      if (!program?.snapshot && !debugging) {
        void vscode.window.showWarningMessage("Open an assembled source file or start a VICE debug session first.");
        return;
      }
      const blocks = program?.snapshot?.blocks ?? [];
      const { data, owner } = image(blocks);
      const previous = program?.previousBlocks && image(program.previousBlocks);
      const { used, free } = layout(blocks);
      const segments = [...new Set(blocks.map((b) => b.segment))];
      const changed = Array.from(owner, (id, n) =>
        previous && (data[n] !== previous.data[n] || (id === -1) !== (previous.owner[n] === -1)) ? 1 : 0,
      );
      const overlay = Array.from(owner, (_, n) => {
        const { cpu, vic } = mapping(n);
        return vic !== "RAM" ? 3 : cpu === "I/O" ? 2 : cpu.endsWith("ROM") ? 1 : 0;
      });
      const view = panel(context, "Dropkick · Memory", {
        title: "Memory map",
        mode: "map",
        live: true,
        assembled: !!program?.snapshot,
        summary:
          used +
          " B allocated  ·  " +
          free +
          " B free  ·  " +
          (previous ? changed.reduce((a: number, b) => a + b, 0) + " addresses changed" : "First assembly"),
        segments: segments.map((name, n) => [name, colors[n % colors.length]]),
        blocks: blocks.map((b) => [b.segment, b.name, hex(b.start), b.size, b.virtual]),
        bytes: [...data],
        owners: [...owner],
        changed,
        overlay,
        labels: [...(program?.symbols ?? [])].map(([name, value]) => [value, name]),
      });
      live.follow(view, program?.entryPath ?? live.entry);
      listen(view.webview,async (msg) => {
        const addr = msg?.address;
        if (!Number.isInteger(addr) || addr < 0 || addr >= 65536) return;
        if (msg.mapActions) {
          const session = vscode.debug.activeDebugSession;
          if (!view.visible || session?.type !== "dropkick-vice" || msg.session !== session.id) return;
          const pick = await vscode.window.showQuickPick([
            { label: "Run to Next CPU Write", action: "write" },
            { label: "Run to Next CPU Read", action: "read" },
            { label: "Find Last Recorded Store", action: "writer" },
            { label: "Go to Last Recorded Store", action: "jump" },
            { label: "Toggle Session Memory Watch", action: "watch" },
            { label: "Copy Address", action: "copy" },
            { label: "Copy Displayed Byte", action: "byte" },
          ], {title: "CPU address " + hex(addr)});
          if (!pick || vscode.debug.activeDebugSession?.id !== session.id) return;
          if (pick.action === "copy") return vscode.env.clipboard.writeText(hex(addr));
          if (pick.action === "byte") {
            if (!Number.isInteger(msg.byte) || msg.byte < 0 || msg.byte > 255) throw Error("Byte unavailable");
            return vscode.env.clipboard.writeText("$" + msg.byte.toString(16).padStart(2, "0"));
          }
          const jump = pick.action === "jump";
          const result = await session.customRequest("dropkick.map", {
            action: jump ? "writer" : pick.action, address: addr, number: msg.number,
          });
          if (jump && result?.location) {
            const { file, line } = result.location;
            const at = new vscode.Position(line - 1, 0);
            await vscode.window.showTextDocument(vscode.Uri.file(file), {
              viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(at, at),
            });
          } else if (result?.message) void vscode.window.showInformationMessage(result.message);
          return;
        }
        if (!program?.snapshot) return;
        const label = [...(program?.symbols ?? [])].find(([, value]) => addr === value);
        const origin =
          (label && program.snapshot.definitions[label[0]]) ||
          program.snapshot?.emissions.find((i) => parseInt(i.address.slice(1), 16) === addr) ||
          blocks[owner[addr]];
        if (!origin || !path.isAbsolute(origin.file)) return;
        const at = new vscode.Position(origin.line, 0);
        await vscode.window.showTextDocument(vscode.Uri.file(origin.file), {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(at, at),
        });
      });
    }),
  );
}

async function preview(
  context: vscode.ExtensionContext,
  registry: DropkickSymbolRegistry,
  memory: boolean,
  uri?: vscode.Uri,
) {
  let assetUri: vscode.Uri | undefined,
    dirty = false;
  let bytes: Uint8Array,
    title = "Assembly";
  const source = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (memory) {
    const doc = vscode.window.activeTextEditor?.document;
    const snapshot = doc && registry.program(normalizePosixPath(doc.uri.fsPath))?.snapshot;
    if (!snapshot) throw Error("Open an assembled document first");
    bytes = image(snapshot.blocks).data;
  } else {
    const file = uri ?? (await vscode.window.showOpenDialog({ canSelectMany: false }))?.[0];
    if (!file) return;
    assetUri = file;
    bytes = await vscode.workspace.fs.readFile(file);
    title = path.basename(file.fsPath);
  }
  const ext = path.extname(title).slice(1).toLowerCase();
  const summary = title + " · " + bytes.length + " bytes";
  if (ext === "idx" && bytes.length === 64000) {
    const result = hires(bytes);
    const view = panel(context, title, {
      title: "Hires conversion",
      summary: result.conflicts + " cells exceed two colors · excess colors mapped to background",
      frame: result.frame,
      converted: true,
    });
    listen(view.webview,async (m) => {
      if (m.converted) {
        const file = await vscode.window.showSaveDialog({
          saveLabel: "Save 8000 bitmap + 1000 screen bytes",
        });
        if (file) await vscode.workspace.fs.writeFile(file, result.bytes);
      }
    });
    return;
  }
  if (["sid", "d64", "d81", "g64"].includes(ext)) {
    const files: DiskFile[] = [];
    const view = panel(context, title, {
      title: ext.toUpperCase(),
      summary,
      info: describe(ext, bytes, files),
      files: files.map((f) => f.name),
    });
    listen(view.webview,async (msg) => {
      if (!Number.isInteger(msg?.index) || !files[msg.index]) return;
      try {
        const file = files[msg.index];
        const data = extract(ext, bytes, file);
        if (msg.save) {
          const destination = await vscode.window.showSaveDialog({ saveLabel: "Extract " + file.name });
          if (destination) await vscode.workspace.fs.writeFile(destination, data);
        } else {
          const info = Array.from(
            { length: Math.min(256, Math.ceil(data.length / 16)) },
            (_, n) =>
              hex(n * 16) +
              "  " +
              Buffer.from(data.subarray(n * 16, n * 16 + 16))
                .toString("hex")
                .match(/../g)
                ?.join(" "),
          ).join("\n");
          panel(context, file.name, {
            title: file.name,
            summary: data.length + " bytes · first 4 KiB",
            info,
          });
        }
      } catch (e) {
        void vscode.window.showErrorMessage(String(e));
      }
    });
    return;
  }
  const kind = ["koa", "kla"].includes(ext)
    ? "Koala"
    : await vscode.window.showQuickPick(formats, { title: "Preview as" });
  if (!kind) return;
  const screen = /screen/i.test(kind),
    bitmap = /bitmap|Koala/i.test(kind);
  const start = memory
    ? screen
      ? "0400"
      : "2000"
    : ext === "prg" || (kind === "Koala" && bytes.length === 10003)
      ? "2"
      : "0";
  const offset = parseInt(start, 16);
  const defaults = screen
    ? [start, memory ? "d800" : "3e8", memory ? "2000" : "7d0"]
    : bitmap
      ? [start, (offset + 8000).toString(16), (offset + 9000).toString(16)]
      : [start];
  const input = await vscode.window.showInputBox({
    title:
      "Hex offsets · " + (screen ? "screen, color, charset" : bitmap ? "bitmap, screen, color" : "start"),
    value: defaults.join(", "),
  });
  if (!input) return;
  const [pos, s, c] = input.split(",").map((x) => {
    const v = x.trim().replace(/^\$/, "");
    if (!/^[a-f0-9]+$/i.test(v)) throw Error("Invalid offset");
    return parseInt(v, 16);
  });
  if (bitmap && (s === undefined || c === undefined)) throw Error("Provide bitmap, screen and color offsets");
  if (kind === "Koala" && bytes.length < c + 1001) throw Error("Truncated Koala picture");
  if (
    screen &&
    (c + 2048 > bytes.length || s + 1000 > bytes.length || pos + 1000 > bytes.length || c === undefined)
  )
    throw Error("Provide screen, color RAM and charset offsets");
  const draw = () =>
    screen
      ? raster(kind, bytes.subarray(c), bytes.subarray(pos), bytes.subarray(s))
      : raster(
          kind,
          bytes.subarray(pos),
          bitmap ? bytes.subarray(s) : undefined,
          bitmap ? bytes.subarray(c) : undefined,
          [kind === "Koala" ? bytes[c + 1000] : 0, 5, 14, 1],
        );
  const editable = !memory && ["Sprites", "Multicolor sprites", "Charset"].includes(kind);
  const dependencies = () =>
    Array.from(
      new Set(
        history
          .filter((b) => assetUri && b.dependencies?.includes(normalizePosixPath(assetUri.fsPath)))
          .map((b) => b.entry + " → " + b.artifacts.join(", ")),
      ),
    );
  const data = () => ({
    title: kind,
    summary: title + " · " + bytes.length + " bytes",
    info: dependencies().join("\n"),
    frame: draw(),
    asset: kind,
    source: memory,
    editable,
    compose: screen && !memory,
    count: Math.floor((bytes.length - pos + 1) / 64),
    benchmark: !memory && bytes.length <= 4096,
    patch: !memory && !!dependencies().length,
  });

  const view = panel(context, title, data());
  if (assetUri) {
    const file = assetUri;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(file.fsPath)), "*"),
    );
    let generation = 0;
    const reload = async (uri: vscode.Uri) => {
      if (uri.fsPath !== file.fsPath) return;
      const id = ++generation;
      try {
        const next = await vscode.workspace.fs.readFile(uri);
        if (id !== generation) return;
        if (dirty) {
          void vscode.window.showWarningMessage(
            "Asset changed on disk. Save edits separately and reopen to reload.",
          );
          return;
        }
        if (next.length !== bytes.length) {
          void vscode.window.showWarningMessage("Asset resized. Reopen to confirm offsets.");
          return;
        }
        bytes = Uint8Array.from(next);
        await view.webview.postMessage(data());
      } catch (e) {
        void vscode.window.showWarningMessage(String(e));
      }
    };
    watcher.onDidChange(reload);
    watcher.onDidCreate(reload);
    view.onDidDispose(() => {
      generation++;
      watcher.dispose();
    });
    listen(view.webview,async (m) => {
      if (m.benchmark) {
        const result = await benchmark(bytes);
        void vscode.window.showInformationMessage(
          result.packed +
            " B RLE / " +
            bytes.length +
            " B original · " +
            result.cycles +
            " measured 6510 cycles (flat RAM)",
        );
      }
      if (m.patch && dependencies().length && !dirty) {
        const session = vscode.debug.activeDebugSession;
        if (session?.type !== "dropkick-vice") throw Error("Pause VICE first");
        if (
          (await vscode.window.showWarningMessage(
            "Reassemble the active VICE project and apply all compatible PRG changes?",
            { modal: true },
            "Apply",
          )) !== "Apply"
        )
          return;
        const result = await session.customRequest("dropkick.patch", { asset: file.fsPath });
        void vscode.window.showInformationMessage("Patched " + result.count + " bytes");
      }
    });
  }
  if (editable || (screen && !memory)) {
    bytes = Uint8Array.from(bytes);
    const { width, height } = draw();
    listen(view.webview,async (m) => {
      if (
        screen &&
        Number.isInteger(m.cell) &&
        m.cell >= 0 &&
        m.cell < 1000 &&
        Number.isInteger(m.code) &&
        m.code >= 0 &&
        m.code < 256 &&
        Number.isInteger(m.color) &&
        m.color >= 0 &&
        m.color < 16
      ) {
        bytes[pos + m.cell] = m.code;
        bytes[s + m.cell] = m.color;
        dirty = true;
        await view.webview.postMessage(data());
        return;
      }
      if (m.saveCopy) {
        const out = await vscode.window.showSaveDialog({
          saveLabel: "Save edited asset",
          filters: { Binary: ["bin"] },
        });
        if (out) await vscode.workspace.fs.writeFile(out, bytes);
      } else if (
        editable &&
        Number.isInteger(m.y) &&
        m.y >= 0 &&
        m.y < height &&
        Number.isInteger(m.x) &&
        m.x >= 0 &&
        m.x < width &&
        Number.isInteger(m.ink) &&
        m.ink >= 0 &&
        m.ink <= (kind === "Multicolor sprites" ? 3 : 1) &&
        pos + pixelOffset(kind, m.x, m.y, width) < bytes.length
      ) {
        dirty = true;
        editPixel(bytes, kind, pos, m.x, m.y, width, m.ink);
      }
    });
  }
  if (memory && source) {
    const program = () => registry.program(normalizePosixPath(source));
    const sub = registry.onListing(() => {
      const snapshot = program()?.snapshot;
      if (!snapshot) return;
      bytes = image(snapshot.blocks).data;
      void view.webview.postMessage(data());
    });
    view.onDidDispose(() => sub.dispose());
    listen(view.webview,async (msg) => {
      if (!Number.isInteger(msg?.x) || !Number.isInteger(msg.y)) return;
      const addr =
        (screen ? c : pos) +
        pixelOffset(kind, msg.x, msg.y, msg.width, screen ? bytes.subarray(pos) : undefined);
      const snapshot = program()?.snapshot;
      const origin =
        snapshot?.emissions.find((r) => parseInt(r.address.slice(1), 16) === addr) ??
        snapshot?.blocks.find((b) => addr >= b.start && addr < b.start + b.size);
      if (!origin || !path.isAbsolute(origin.file)) return;
      const at = new vscode.Position(origin.line, 0);
      await vscode.window.showTextDocument(vscode.Uri.file(origin.file), {
        viewColumn: vscode.ViewColumn.One,
        selection: new vscode.Range(at, at),
      });
    });
  }
}

function registerHardware(context: vscode.ExtensionContext) {
  let current: vscode.WebviewPanel | undefined,
    sessionId = "",
    revision = 0;
  const update = async (session: vscode.DebugSession) => {
    if (!current || session.id !== sessionId) return;
    const rev = ++revision;
    try {
      const data = await session.customRequest("dropkick.hardware");
      if (rev === revision) await current?.webview.postMessage(data);
    } catch (e) {
      if (rev === revision) void vscode.window.showWarningMessage(String(e));
    }
  };
  context.subscriptions.push(
    vscode.debug.registerDebugAdapterTrackerFactory("dropkick-vice", {
      createDebugAdapterTracker(session) {
        return {
          onDidSendMessage: (message) => {
            if (message.type !== "event" || sessionId !== session.id) return;
            if (message.event === "stopped" || message.event === "invalidated") void update(session);
            if (["continued", "terminated"].includes(message.event)) {
              ++revision;
              void current?.webview.postMessage({
                title: "C64",
                summary: message.event === "continued" ? "Running · waiting for a stop" : "Session ended",
              });
            }
          },
        };
      },
    }),
    vscode.commands.registerCommand("dropkick.liveHardware", () => {
      const session = vscode.debug.activeDebugSession;
      if (session?.type !== "dropkick-vice")
        return vscode.window.showWarningMessage("Start a Dropkick VICE debug session first.");
      current?.dispose();
      sessionId = session.id;
      const view = panel(context, "Dropkick · Live C64", {
        title: "C64",
        summary: "Pause to inspect hardware",
      });
      current = view;
      view.onDidDispose(() => {
        if (view === current) {
          ++revision;
          current = undefined;
        }
      });
      void update(session);
    }),
  );
}
