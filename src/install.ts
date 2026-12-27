import * as fs from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { engineVersion } from "./kit";

const toolNames = ["dropkick", "dropkick-lsp"].map((n) => n + (process.platform === "win32" ? ".exe" : ""));
type Tools = { cli?: string; server?: string };
const stateKey = "dropkick.previousTools";
export async function installPair(source: string, storage: string, expected: string): Promise<Tools> {
  const manifest = JSON.parse(await fs.readFile(join(source, "manifest.json"), "utf8"));
  if (
    manifest.version !== expected ||
    manifest.arch !== process.arch ||
    manifest.platform !== process.platform
  )
    throw Error("Install the Dropkick VSIX for this platform and engine version.");
  await fs.mkdir(storage, { recursive: true });
  const dir = await fs.mkdtemp(join(storage, "tools-"));
  try {
    for (const name of toolNames) {
      const bytes = await fs.readFile(join(source, name));
      if (createHash("sha256").update(bytes).digest("hex") !== manifest.hashes[name])
        throw Error("Checksum mismatch for " + name);
      await fs.writeFile(join(dir, name), bytes, { flag: "wx", mode: 0o755 });
    }
    return { cli: join(dir, toolNames[0]), server: join(dir, toolNames[1]) };
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}
export function registerInstaller(context: vscode.ExtensionContext) {
  async function switchTools(rollback: boolean) {
    if (!vscode.workspace.isTrusted) return;
    const cfg = vscode.workspace.getConfiguration("dropkick");
    const previous = {
      cli: cfg.inspect<string>("executablePath")?.globalValue,
      server: cfg.inspect<string>("languageServer.path")?.globalValue,
    };
    const source = join(context.extensionPath, "native-tools");
    if (
      !rollback &&
      !(await fs.stat(join(source, "manifest.json")).then(
        (s) => s.isFile(),
        () => false,
      ))
    )
      return vscode.window.showInformationMessage(
        "Install a platform-specific Dropkick VSIX to get native tools. This build includes WASM.",
      );
    const older = context.globalState.get<Tools>(stateKey);
    if (rollback && !older)
      return vscode.window.showInformationMessage("No previous tool settings recorded.");
    const action = rollback ? "Restore" : "Install";
    if (
      (await vscode.window.showWarningMessage(
        action + " the CLI and language server in your user settings?",
        { modal: true },
        action,
      )) !== action
    )
      return;
    const next = rollback
      ? older!
      : await installPair(source, context.globalStorageUri.fsPath, engineVersion());
    const apply = async (t: Tools) => {
      await cfg.update("executablePath", t.cli, vscode.ConfigurationTarget.Global);
      await cfg.update("languageServer.path", t.server, vscode.ConfigurationTarget.Global);
    };
    try {
      await apply(next);
      await context.globalState.update(stateKey, previous);
    } catch (e) {
      await apply(previous);
      throw e;
    }
    if (
      (await vscode.window.showInformationMessage("Reload to switch language servers.", "Reload")) ===
      "Reload"
    )
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.installTools", () => switchTools(false)),
    vscode.commands.registerCommand("dropkick.rollbackTools", () => switchTools(true)),
  );
}
