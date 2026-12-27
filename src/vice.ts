import { ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import * as vscode from "vscode";
import { DropkickConfig, ViceQuickStartMode } from "./config";
import { ViceBinaryMonitorClient } from "./viceBinaryMonitor";

import {killVice,OWN_PROCESS_GROUP} from "./viceProcess";
export {killVice};

interface ManagedViceState {
  process: ChildProcess;
  monitorPort?: number;
}

let managedVice: ManagedViceState | undefined;

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      return true;
    }
    await fs.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(executable: string): Promise<string | undefined> {
  if (path.isAbsolute(executable)) {
    return (await isExecutableFile(executable)) ? executable : undefined;
  }
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter).filter((d) => d.length > 0)) {
    const candidate = path.join(dir, executable);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}


/**
 * Find an available ephemeral TCP port on 127.0.0.1 for VICE's binary monitor.
 */
export function findFreePort(requested=0): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(requested, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close(() => reject(new Error("Could not allocate local TCP port")));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Locate VICE `x64sc` via `dropkick.vice.path`, PATH, or macOS `/Applications/vice*` bundles.
 */
export async function findViceExecutable(config: DropkickConfig): Promise<string | undefined> {
  if(vscode.workspace.isTrusted===false)return undefined;
  if (config.vicePath) {
    if (await isExecutableFile(config.vicePath)) {
      return config.vicePath;
    }
    const onPath = await findOnPath(config.vicePath);
    if (onPath) {
      return onPath;
    }
    return undefined;
  }

  const exeName = process.platform === "win32" ? "x64sc.exe" : "x64sc";
  const onPath = await findOnPath(exeName);
  if (onPath) {
    return onPath;
  }

  if (process.platform === "darwin") {
    const macCandidates: string[] = [
      "/opt/homebrew/bin/x64sc",
      "/usr/local/bin/x64sc",
    ];

    try {
      const entries = await fs.readdir("/Applications");
      const viceDirs = entries
        .filter((name) => name.toLowerCase().startsWith("vice"))
        .sort()
        .reverse();
      viceDirs.forEach((dir) => {
        macCandidates.push(path.join("/Applications", dir, "bin", "x64sc"));
      });
    } catch {
      // Ignore if /Applications cannot be listed
    }

    for (const candidate of macCandidates) {
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}

function buildQuickStartArgs(mode: ViceQuickStartMode, prgPath: string): string[] {
  switch (mode) {
    case "hotReload":
    case "inject":
      return [
        "-autostartprgmode",
        "1",
        "-autostart-warp",
        "+autostart-delay-random",
        "-autostart",
        prgPath,
      ];
    case "disk":
      return ["-autostartprgmode", "2", "-autostart-warp", "-autostart", prgPath];
    case "virtualfs":
      return ["-autostartprgmode", "0", "-autostart-warp", "-autostart", prgPath];
    case "plain":
    default:
      return [prgPath];
  }
}

async function tryHotReload(port: number, prgPath: string, output: vscode.OutputChannel): Promise<boolean> {
  const client = new ViceBinaryMonitorClient();
  try {
    await client.connect("127.0.0.1", port, 2, 100);
    await client.autostart(prgPath, true, 0);
    await client.resume();
    client.disconnect();
    output.appendLine(`[vice] Hot-reloaded ${prgPath} into running VICE (127.0.0.1:${port})`);
    return true;
  } catch {
    client.disconnect();
    return false;
  }
}

/**
 * Stop the managed VICE process launched by `launchVice` (if still running).
 */
export async function stopManagedVice(output?: vscode.OutputChannel): Promise<void> {
  if (!managedVice) {
    return;
  }
  const current = managedVice;
  managedVice = undefined;

  if (current.monitorPort) {
    const client = new ViceBinaryMonitorClient();
    try {
      await client.connect("127.0.0.1", current.monitorPort, 1, 50);
      await client.quit();
      client.disconnect();
      output?.appendLine("[vice] Closed running VICE instance.");
      return;
    } catch {
      client.disconnect();
    }
  }

  await killVice(current.process);
}

/**
 * Launch or hot-reload a C64 `.prg` in VICE `x64sc`.
 *
 * In default `hotReload` mode:
 * - If a managed VICE window is already open, injects and starts the new `.prg` in milliseconds
 *   via VICE's binary monitor (`0xdd` Autostart) without reopening VICE.
 * - Otherwise launches `x64sc` with RAM-inject autostart (`-autostartprgmode 1 -autostart-warp`)
 *   and `-moncommands <file>.vs`.
 */
export async function launchVice(
  prgPath: string,
  vsPath: string | undefined,
  config: DropkickConfig,
  output: vscode.OutputChannel,
): Promise<{ hotReloaded: boolean }> {
  const mode = config.viceQuickStartMode;

  if (mode === "hotReload" && managedVice?.monitorPort && managedVice.process.exitCode === null) {
    const ok = await tryHotReload(managedVice.monitorPort, prgPath, output);
    if (ok) {
      return { hotReloaded: true };
    }
  }

  if (config.viceReuseWindow && managedVice && managedVice.process.exitCode === null) {
    await stopManagedVice(output);
  }

  const vicePath = await findViceExecutable(config);
  if (!vicePath) {
    throw new Error(
      "Could not find VICE `x64sc`. Set `dropkick.vice.path` in VS Code settings or add `x64sc` to your PATH.",
    );
  }

  const args: string[] = [...config.viceArgs];
  let monitorPort: number | undefined;

  if (mode === "hotReload") {
    monitorPort = await findFreePort();
    args.push("-binarymonitor", "-binarymonitoraddress", `ip4://127.0.0.1:${monitorPort}`);
  }

  if (vsPath) {
    try {
      await fs.access(vsPath);
      args.push("-moncommands", vsPath);
    } catch {
      // Skip -moncommands if no .vs file was produced
    }
  }

  args.push(...buildQuickStartArgs(mode, prgPath));
  output.appendLine(`[vice] ${vicePath} ${args.join(" ")}`);

  const child = await new Promise<ChildProcess>((resolve, reject) => {
    const proc = spawn(vicePath, args, {
      cwd: path.dirname(prgPath),
      detached: OWN_PROCESS_GROUP,
      stdio: "ignore",
      windowsHide: false,
    });
    proc.once("error", reject);
    proc.once("spawn", () => resolve(proc));
  });

  managedVice = { process: child, monitorPort };
  child.once("exit", () => {
    if (managedVice?.process === child) {
      managedVice = undefined;
    }
  });

  return { hotReloaded: false };
}

/**
 * Launch VICE `x64sc` configured for an integrated VS Code debug session
 * (`-binarymonitor -autostartprgmode 1 -autostart-warp -moncommands <vs> -autostart <prg>`).
 */
export async function launchViceForDebug(
  prgPath: string,
  vsPath: string | undefined,
  binaryMonitorPort: number,
  config: DropkickConfig,
  output: vscode.OutputChannel,
  injectTest=false,
): Promise<ChildProcess> {
  const vicePath = await findViceExecutable(config);
  if (!vicePath) {
    throw new Error(
      "Could not find VICE `x64sc`. Set `dropkick.vice.path` in VS Code settings or add `x64sc` to your PATH.",
    );
  }

  const args: string[] = [
    ...config.viceArgs,
    "-binarymonitor",
    "-binarymonitoraddress",
    `ip4://127.0.0.1:${binaryMonitorPort}`,
  ];

  if (vsPath && !injectTest) {
    try {
      await fs.access(vsPath);
      args.push("-moncommands", vsPath);
    } catch {
      // Optional
    }
  }

  if(!injectTest)args.push(
    "-autostartprgmode",
    "1",
    "-autostart-warp",
    "+autostart-delay-random",
    "-autostart",
    prgPath,
  );

  output.appendLine(`[vice debug] ${vicePath} ${args.join(" ")}`);

  return new Promise<ChildProcess>((resolve, reject) => {
    const proc = spawn(vicePath, args, {
      cwd: path.dirname(prgPath),
      detached: OWN_PROCESS_GROUP,
      stdio: "ignore",
      windowsHide: false,
    });
    proc.once("error", reject);
    proc.once("spawn", () => resolve(proc));
  });
}
