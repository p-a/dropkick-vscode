import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { extractImportedFiles } from "./symbolIndex";
import { getDropkickConfig, getWorkspaceRoot, resolveEntryFile, DropkickConfig } from "./config";
import type { DropkickWasmHost, WasmAssembleResult } from "./wasmHost";
import { cancellation } from "./jobs";
import { compareOutputs } from "./compatibility";

function local(file: string) {
  return (
    !path.isAbsolute(file) && !file.startsWith("-") && !file.split(/[\\/]/).includes("..") && !!file.trim()
  );
}
export function defaults(text: string) {
  const defines: string[] = [],
    libDirs: string[] = [],
    skipped: string[] = [];
  let output = "build";
  for (const line of text.split(/\r?\n/)) {
    const args = line.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
    for (let n = 0; n < args.length; n++) {
      const flag = args[n];
      if (flag.startsWith("#") || flag.startsWith("//")) break;
      if (!["-odir", "-libdir", "-define"].includes(flag)) {
        skipped.push(line.trim());
        break;
      }
      const arg = args[++n]?.replaceAll('"', "");
      if (!arg || !local(arg) || arg.startsWith(":")) {
        skipped.push(line.trim());
        break;
      }
      if (flag === "-odir") output = arg;
      else if (flag === "-libdir") libDirs.push(arg);
      else defines.push(arg);
    }
  }
  return { settings: { defines, libDirs, output }, skipped };
}
async function exists(file: string) {
  return fs.stat(file).then(
    () => true,
    () => false,
  );
}
export async function scan(root: string, signal: AbortSignal) {
  const entries: { file: string; score: number }[] = [],
    sources = new Map<string, string[]>(),
    configs: string[] = [],
    files = new Set<string>();
  const visit = async (dir: string) => {
    signal.throwIfAborted();
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      signal.throwIfAborted();
      const file = path.join(dir, d.name);
      if (d.isDirectory() && !["node_modules", "build", "target", "dist", ".git"].includes(d.name))
        await visit(file);
      if (!d.isFile()) continue;
      if (files.size >= 5000) throw Error("Choose a smaller project folder (5000 files maximum)");
      files.add(file);
      if (/^(kickass\.cfg|dropkick\.json|makefile|tasks\.json|launch\.json|build\.(sh|bat))$/i.test(d.name))
        configs.push(path.relative(root, file));
      if (!/\.(asm|s|inc|lib)$/i.test(d.name) || (await fs.stat(file)).size > 2000000) continue;
      const text = await fs.readFile(file, { encoding: "utf8", signal });
      sources.set(file, extractImportedFiles(text));
      if (/\.(asm|s)$/i.test(d.name))
        entries.push({
          file,
          score: Number(/^main\./i.test(d.name)) * 3 + Number(/BasicUpstart|^\s*\*\s*=/m.test(text)) * 2,
        });
    }
  };
  await visit(root);
  const cfg = configs.find((c) => /^kickass\.cfg$/i.test(c));
  const { settings, skipped } = defaults(cfg ? await fs.readFile(path.join(root, cfg), "utf8") : "");
  const imported = new Set<string>(),
    missing: string[] = [];
  for (const [file, refs] of sources)
    for (const ref of refs) {
      const matched = [path.dirname(file), root, ...settings.libDirs.map((d) => path.resolve(root, d))]
        .map((d) => path.resolve(d, ref))
        .find((f) => files.has(f));
      if (matched) {
        imported.add(matched);
        continue;
      }
      const possible = [...files].filter((f) => f.endsWith(path.sep + ref));
      if (possible.length === 1 && local(ref)) {
        const dir = path.relative(root, possible[0].slice(0, -ref.length));
        if (dir && !settings.libDirs.includes(dir)) settings.libDirs.push(dir);
        imported.add(possible[0]);
      } else missing.push(path.relative(root, file) + " → " + ref);
    }
  return {
    settings,
    configs,
    missing,
    skipped,
    entries: entries
      .map((e) => ({ label: path.relative(root, e.file), score: e.score - (imported.has(e.file) ? 8 : 0) }))
      .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label)),
  };
}
export function launch(entry: string) {
  return {
    version: "0.2.0",
    configurations: [
      {
        name: "Dropkick · " + entry,
        type: "dropkick-vice",
        request: "launch",
        program: entry,
        stopOnEntry: true,
      },
    ],
  };
}
export async function compareKick(
  jar: string,
  root: string,
  a: WasmAssembleResult,
  cfg: DropkickConfig,
  signal: AbortSignal,
) {
  if (!a.loadedFiles.includes(a.entryPath)) throw Error("Comparison needs a readable entry file");
  const work = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "dropkick-reference-"));
  try {
    const copy = (file: string) => {
      const relative = path.relative(root, file);
      if (relative && !local(relative)) throw Error("Comparison needs project-local inputs: " + file);
      return path.resolve(work, relative);
    };
    for (const file of a.loadedFiles) {
      signal.throwIfAborted();
      const target = copy(file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(file, target);
    }
    const entry = copy(a.entryPath),
      out = path.join(work, ".comparison");
    await fs.mkdir(out);
    const file = path.join(out, "reference.prg");
    if (cfg.seed != null) {
      if (!/^[+-]?\d+$/.test(String(cfg.seed))) throw Error("Invalid seed");
      const source = await fs.readFile(entry, "utf8");
      await fs.writeFile(entry, ".eval setSeed(" + cfg.seed + ")\n" + source.replace(/^\uFEFF/, ""));
    }
    const args = [
      "-Djava.awt.headless=true",
      "-jar",
      jar,
      entry,
      "-odir",
      out,
      "-symbolfile",
      ...(a.prg ? ["-o", file] : []),
      ...cfg.defines.flatMap((k) => ["-define", k]),
      ...cfg.libDirs.flatMap((d) => ["-libdir", copy(path.resolve(root, d))]),
      ...Object.entries(cfg.cmdLineVars).map(([k, v]) => ":" + k + "=" + v),
    ];
    let output = "",
      failed = false;
    try {
      const r = await promisify(execFile)("java", args, {
        cwd: work,
        signal,
        timeout: 60000,
        maxBuffer: 2 ** 21,
      });
      output = r.stdout + "\n" + r.stderr;
    } catch (error) {
      signal.throwIfAborted();
      const err = error as { code?: number; stdout?: string; stderr?: string };
      if (typeof err.code !== "number" || !err.stdout?.includes("Kick Assembler v5.25")) throw error;
      failed = true;
      output = err.stdout + "\n" + err.stderr;
    }
    if (!output.includes("Kick Assembler v5.25")) throw Error("Select KickAssembler 5.25");
    return await compareOutputs(root, entry, out, output, a, failed, cfg.seed != null);
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
export function registerMigration(context: vscode.ExtensionContext, host: DropkickWasmHost) {
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.onboard", async () => {
      const root = getWorkspaceRoot();
      if (!root) throw Error("Open a project folder first");
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Scanning assembly sources",
          cancellable: true,
        },
        async (_, token) => {
          const job = cancellation(token);
          try {
            return await scan(root, job.signal);
          } finally {
            job.dispose();
          }
        },
      );
      if (!result.entries.length) throw Error("No assembly entries found");
      const pick = await vscode.window.showQuickPick(result.entries, {
        title: "Choose entry · " + result.configs.join(", "),
      });
      if (!pick) return;
      const entry = pick.label.split(path.sep).join("/");
      const project = { entry, ...result.settings, strictKickass: true };
      const launchFile = path.join(root, ".vscode", "launch.json"),
        projectFile = path.join(root, "dropkick.json");
      const proposals: [string, object][] = [];
      if (!(await exists(projectFile))) proposals.push([projectFile, project]);
      if (!(await exists(launchFile))) proposals.push([launchFile, launch(entry)]);
      const preview = [
        "Detected",
        ...result.configs,
        "Unresolved literal dependencies",
        ...result.missing,
        "Skipped configuration lines",
        ...result.skipped,
        ...proposals.map(([f, v]) => f + "\n" + JSON.stringify(v, null, 2)),
      ].join("\n");
      await vscode.window.showTextDocument(
        await vscode.workspace.openTextDocument({ content: preview, language: "plaintext" }),
        vscode.ViewColumn.Beside,
      );
      if (
        proposals.length &&
        (await vscode.window.showInformationMessage(
          "Create " + proposals.length + " missing configuration files? Existing files stay unchanged.",
          "Create",
        )) === "Create"
      ) {
        for (const [file, value] of proposals) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
        }
      }
      return vscode.window.showTextDocument(vscode.Uri.file(path.resolve(root, entry)));
    }),
    vscode.commands.registerCommand("dropkick.compareKick", async () => {
      if (!vscode.workspace.isTrusted) throw Error("Comparison requires a trusted project");
      const cfg = getDropkickConfig(),
        root = getWorkspaceRoot(),
        entry = resolveEntryFile(cfg);
      if (!root || !entry) throw Error("Choose a project entry first");
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === "file"))
        throw Error("Save changed files before comparison");
      const jar = (
        await vscode.window.showOpenDialog({
          canSelectMany: false,
          filters: { "KickAssembler 5.25": ["jar"] },
          openLabel: "Select trusted KickAss.jar",
        })
      )?.[0];
      if (!jar) return;
      if (
        (await vscode.window.showWarningMessage(
          "Run " +
            jar.fsPath +
            " with Java on a temporary copy of this project? Only run trusted JARs and assembly sources.",
          { modal: true },
          "Run comparison",
        )) !== "Run comparison"
      )
        return;
      return vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Comparing against KickAssembler 5.25",
          cancellable: true,
        },
        async (_, token) => {
          const job = cancellation(token);
          try {
            const a = await host.assemble(
              entry,
              { ...cfg, incremental: false, strictKickass: true },
              root,
              job.signal,
            );
            const result = await compareKick(jar.fsPath, root, a, cfg, job.signal);
            await vscode.window.showTextDocument(
              await vscode.workspace.openTextDocument({ language: "plaintext", content: result.report }),
              vscode.ViewColumn.Beside,
            );
            const o = result.origin;
            if (
              o &&
              (await vscode.window.showWarningMessage(result.message, "Open source")) === "Open source"
            )
              return vscode.window.showTextDocument(vscode.Uri.file(o.file), {
                selection: new vscode.Range(o.line - 1, 0, o.line - 1, 0),
              });
            if (!o)
              void (result.ok
                ? vscode.window.showInformationMessage(result.message)
                : vscode.window.showWarningMessage(result.message));
          } finally {
            job.dispose();
          }
        },
      );
    }),
  );
}
