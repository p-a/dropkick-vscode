import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { createHash } from "node:crypto";

export const starters = {
 "Sprite display":"BasicUpstart2(start)\n*=$1000\nstart: lda #$80\nsta $07f8\nlda #100\nsta $d000\nsta $d001\nlda #1\nsta $d027\nsta $d015\nrts\n*=$2000\n.fill 63,$ff\n",
 "Game frame loop":"BasicUpstart2(start)\n*=$1000\nstart: lda #100\nwait: cmp $d012\nbne wait\njsr tick\nleave: lda $d012\ncmp #100\nbeq leave\njmp start\ntick: inc $0400\nrts\n",
  "Border color": "BasicUpstart2(start)\n*=$1000\nstart: lda #6\nsta $d020\nrts\n",
  "Library with tests": '#import "lib.asm"\n.assert "double", double(3), 6\n*=$1000\nlda #double(3)\nrts\n',
  "Raster wait":
    "BasicUpstart2(start)\n*=$1000\nstart: lda #100\nwait: cmp $d012\nbne wait\ninc $d020\nrts\n",
};
export async function scaffold(dir: string, name: keyof typeof starters) {
  await fs.mkdir(dir);
  const write = (file: string, text: string) => fs.writeFile(path.join(dir, file), text, { flag: "wx" });
  await write(
    "dropkick.json",
    JSON.stringify(
      {
        entry: "main.asm",
        output: "build",
        defaultProfile: "debug",
        profiles: { debug: { defines: ["DEBUG"] }, release: { strictKickass: true },competition:{strictKickass:true,seed:1,defines:["COMPETITION"]} },
      },
      null,
      2,
    ) + "\n",
  );
  await write("main.asm", starters[name]);
  if (name === "Library with tests") await write("lib.asm", ".function double(n) { .return n*2 }\n");
  await write(".gitignore", "/build/\n");
}
export async function newProject() {
  const name = await vscode.window.showQuickPick(Object.keys(starters), { title: "C64 starter project" });
  if (!name) return;
  const root = (
    await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Choose parent folder",
    })
  )?.[0];
  if (!root) return;
  const folder = await vscode.window.showInputBox({
    title: "New project folder",
    validateInput: (v) => (/^[\w-][\w .-]*$/.test(v) ? null : "Choose a folder name"),
  });
  if (!folder) return;
  const dir = path.join(root.fsPath, folder);
  await scaffold(dir, name as keyof typeof starters);
  await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(dir), true);
}

// Session-only receipts. Never trust an on-disk list of paths to remove.
const receipts = new Map<string, Map<string, string>>();
async function fingerprint(root: string, file: string) {
  const stat = await fs.lstat(file);
  const rel = path.relative(root, file);
  if (
    !stat.isFile() ||
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    (await fs.realpath(file)) !== path.join(await fs.realpath(root), rel)
  )
    return;
  return [
    stat.dev,
    stat.ino,
    stat.mtimeMs,
    createHash("sha256")
      .update(await fs.readFile(file))
      .digest("hex"),
  ].join("/");
}
export async function remember(entry: string, root: string, files: string[]) {
  const key = JSON.stringify([entry, root]);
  const saved = receipts.get(key) ?? new Map<string, string>();
  for (const file of files) {
    const id = await fingerprint(root, file).catch(() => undefined);
    if (id && file !== entry) saved.set(file, id);
  }
  receipts.set(key, saved);
}
export async function clean(entry: string, root: string) {
  const key = JSON.stringify([entry, root]);
  let removed = 0;
  for (const [file, id] of receipts.get(key) ?? []) {
    if (id === (await fingerprint(root, file).catch(() => undefined))) {
      await fs.unlink(file);
      removed++;
    }
  }
  receipts.delete(key);
  return removed;
}
