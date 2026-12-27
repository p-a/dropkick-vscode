import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { history } from "./projectModel";
import { describe, extract, DiskFile } from "./assets";
import { artifact, binaries, digest, inspectArtifact } from "./artifact";
import { panel } from "./panels";
import type { DropkickConfig } from "./config";
import type { DropkickWasmHost, WasmAssembleResult } from "./wasmHost";
export function diskIndex(file: string, bytes: Uint8Array) {
  const kind = path.extname(file).slice(1).toLowerCase(),
    files: DiskFile[] = [];
  describe(kind, bytes, files);
  const result = new Map<string, string>();
  for (const f of files) {
    const key = f.name + " (" + f.type + ")";
    let name = key,
      n = 1;
    while (result.has(name)) name = key + " #" + ++n;
    result.set(name, digest(extract(kind, bytes, f)));
  }
  return result;
}
export function registerBuildViews(context: vscode.ExtensionContext, host: DropkickWasmHost) {
  const store = context.workspaceState;
  const key = "buildSizes.v1";
  let last: { a: WasmAssembleResult; c: DropkickConfig; root: string } | undefined;
  const report = async (content: string) =>
    vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument({ content, language: "plaintext" }),
    );
  const register = (name: string, run: () => Promise<unknown>) =>
    context.subscriptions.push(vscode.commands.registerCommand("dropkick." + name, run));
  register("diskDiff", async () => {
    const files = await vscode.window.showOpenDialog({
      canSelectMany: true,
      filters: { "Disk images": ["d64", "g64", "d81"] },
    });
    if (!files) return;
    if (files.length !== 2) throw Error("Select two disk images");
    const [a, b] = await Promise.all(
      files.map(async (f) => diskIndex(f.fsPath, await fs.readFile(f.fsPath))),
    );
    const rows = [...new Set([...a.keys(), ...b.keys()])]
      .filter((k) => a.get(k) !== b.get(k))
      .map((k) => (!b.has(k) ? "Removed " : !a.has(k) ? "Added " : "Changed ") + k);
    return report(
      [...files.map((f) => f.fsPath), ...(rows.length ? rows : ["Directory file contents match"])].join("\n"),
    );
  });
  register("artifacts", async () => {
    const list = history.flatMap((b) =>
      b.artifacts.flatMap((file) => (file ? [{ label: path.basename(file), description: file, file }] : [])),
    );
    const item = await vscode.window.showQuickPick([...new Map(list.map((o) => [o.file, o])).values()], {
      title: "Build outputs",
    });
    if (item) await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(item.file));
  });
  register("sizes", async () =>
    report(store.get<string[]>(key, []).join("\n") || "Enable dropkick.persistBuildHistory and build first."),
  );
  register("openArtifact", async () => {
    const file = (await vscode.window.showOpenDialog({ filters: { Artifact: ["json"] } }))?.[0];
    if (file) {
      const text = await fs.readFile(file.fsPath, "utf8");
      const a = JSON.parse(text);
      return report(
        a.builds
          ? a.builds.map((b: unknown) => inspectArtifact(JSON.stringify(b))).join("\n")
          : inspectArtifact(text),
      );
    }
  });
  for (const cmd of ["exportArtifact", "verifyBuild", "dependencyGraph"])
    register(cmd, async () => {
      if (!last) throw Error("Build with the bundled assembler first");
      const { a, c, root } = last;
      if (cmd === "exportArtifact") {
        const uri = await vscode.window.showSaveDialog({ filters: { Artifact: ["json"] } });
        if (uri) await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(artifact(a, c, root))));
      } else if (cmd === "verifyBuild") {
        host.invalidate();
        const fresh = await host.assemble(a.entryPath, { ...c, incremental: false }, root);
        if (!fresh.ok) throw Error("Reassembly failed");
        if (JSON.stringify(binaries(a)) !== JSON.stringify(binaries(fresh)))
          throw Error("Output differs from the last build. Check sources, options and seed.");
        return vscode.window.showInformationMessage("All generated binary outputs reproduced byte for byte.");
      } else {
        const relative = (f: string) => path.relative(root, f);
        const edges = a.dependencies ?? [];
        const links = [
          ...edges,
          ...a.loadedFiles
            .filter((f) => f !== a.entryPath && !edges.some((e) => e[1] === f))
            .map((f) => [a.entryPath, f]),
        ];
        panel(context, "Build dependencies", {
          title: relative(a.entryPath),
          summary: a.loadedFiles.length + " inputs · select a file to filter links",
          links: links.map((e) => e.map(relative)),
          info: Object.entries(a.inputHashes ?? {})
            .map(([file, h]) => relative(file) + "  " + h.slice(0, 12))
            .join("\n"),
        });
      }
    });
  return (a: WasmAssembleResult | undefined, c: DropkickConfig, root: string) => {
    last = a?.ok ? { a, c, root } : undefined;
    const b = history[0];
    if (store && vscode.workspace.getConfiguration("dropkick").get("persistBuildHistory", false) && b?.ok) {
      const row = [
        new Date(b.created).toISOString(),
        path.basename(b.entry),
        c.buildTarget,
        c.profile,
        b.size ?? "named outputs",
        b.digest?.slice(0, 12),
      ].join("  ");
      void store.update(key, [row, ...store.get<string[]>(key, [])].slice(0, 100));
    }
  };
}
