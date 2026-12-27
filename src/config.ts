import {forgetKits,preset,Preset} from "./kit";
import { readFileSync } from "node:fs";
import { analysis } from "./symbolIndex";
import * as path from "node:path";
import * as vscode from "vscode";
import { normalizeU64BaseUrl } from "./ultimate64";

/** Passwords by the address of the device, as JSON */
const U64_PASSWORDS_SECRET_KEY = "dropkick.u64.passwords";
/** Held one password for all devices. It isn't used, because its device is not known. */
const OLD_U64_PASSWORD_SECRET_KEY = "dropkick.u64.password";

export type ViceQuickStartMode = "hotReload" | "inject" | "disk" | "virtualfs" | "plain";

export interface DropkickConfig {
  studio?:Preset;incremental?:boolean;
  profile?: string;
  profiles?: string[];
  buildTarget?:string;buildTargets?:string[];
  profileError?: string;
  executablePath: string;
  preferWasmBuild: boolean;
  entryFile: string;
  outputDir: string;
  strictKickass: boolean;
  seed: number | string | null;
  cmdLineVars: Record<string, string>;
  defines: string[];
  libDirs: string[];
  plugins: string[];
  allowExecPlugins: boolean;
  emitSymbolFile: boolean;
  showMemoryMap: boolean;
  diagnosticsEnabled: boolean;
  diagnosticsDebounceMs: number;
  vicePath: string;
  viceArgs: string[];
  viceQuickStartMode: ViceQuickStartMode;
  viceReuseWindow: boolean;
  viceBinaryMonitorPort: number;
  u64Host: string;
  u64TimeoutMs: number;
  statusBarEnabled: boolean;
  codeLensEnabled: boolean;
}

/** Keep CLI arguments and WASM options in the same representable range. */
export function assemblyOptionsError({ seed, cmdLineVars, profileError }: DropkickConfig): string | undefined {
  if (profileError) return profileError;
  if (seed != null) {
    const valid = typeof seed === "string" ? /^[+-]?\d+$/.test(seed) : Number.isSafeInteger(seed);
    if (!valid || BigInt.asIntN(64, BigInt(seed)) !== BigInt(seed)) {
      return "dropkick.seed must be a signed 64-bit integer. Quote large integers in settings.json.";
    }
  }
  if (!cmdLineVars || typeof cmdLineVars !== "object" || Array.isArray(cmdLineVars) ||
      Object.entries(cmdLineVars).some(([key, value]) =>
        !key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0"))) {
    return "dropkick.cmdLineVars requires string values and nonempty names without '='.";
  }
}

interface Profile {
  entry?: string;
  output?: string;
  seed?: string;
  defines?: string[];
  libDirs?: string[];
  strictKickass?: boolean;
  names?: string[];targets?:string[];target?:string;
  selected?: string;
  error?: string;
}
const profiles = new Map<string, Profile>();
const warned=new Set<string>();
export function forgetProfiles(): void { profiles.clear();forgetKits();warned.clear(); }

function profile(root: string | undefined, name: string,target:string): Profile {
  if (!root) return {};
  const key = JSON.stringify([root, name,target]);
  const cached = profiles.get(key);
  if (cached) return cached;
  let result: Profile;
  try {
    const text = readFileSync(path.join(root, "dropkick.json"), "utf8");
    result = analysis().analysis({ op: "profile", text, name,target }) as Profile;
    if (result.error && (name||target)) {
      const base = analysis().analysis({ op: "profile", text, name: "" }) as Profile;
      result.names = base.names;result.targets=base.targets;
    }
  } catch (e) {
    result = (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : { error: String(e) };
  }
  profiles.set(key, result);
  return result;
}

export function testVicePath(scope?:vscode.Uri) {
  return vscode.workspace.isTrusted
    ? vscode.workspace.getConfiguration("dropkick",scope).inspect<string>("vice.path")?.globalValue?.trim()
    : undefined;
}

export function getDropkickConfig(scope?: vscode.Uri): DropkickConfig {
  scope ??= vscode.window.activeTextEditor?.document.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri;
  const cfg = vscode.workspace.getConfiguration("dropkick", scope);
  const target=cfg.get<string>("target","").trim();
 const root=getWorkspaceRoot(scope);
 let studio:Preset|undefined,problem:string|undefined;
 try{studio=root?preset(root,cfg.get<string>("preset",""),vscode.window.showWarningMessage?(message)=>{
 if(!warned.has(root)){warned.add(root);void vscode.window.showWarningMessage(message+" Run Dropkick: Update Portable Project Kit.");}
 }:undefined)?.p:undefined;}catch(e){problem=String(e)}
 const project=profile(root,cfg.get<string>("profile","")||studio?.profile||"",cfg.get<string>("buildTarget","")||studio?.target||"");
  return {
    studio,incremental:cfg.get<boolean>("incremental",false),profiles: project.names,buildTarget:project.target,buildTargets:project.targets,
    profile: project.selected,
    profileError: problem??(project.error && "dropkick.json: " + project.error),
    executablePath: cfg.get<string>("executablePath", "").trim(),
    preferWasmBuild: cfg.get<boolean>("preferWasmBuild", false),
    entryFile: target==="@active"?"":target||(project.entry ?? cfg.get<string>("entryFile", "").trim()),
    outputDir: project.output ? path.resolve(root!,project.output) : (root ? path.resolve(root,cfg.get<string>("outputDir","build").trim()||"build") : cfg.get<string>("outputDir","build").trim()||"build"),
    strictKickass: project.strictKickass ?? cfg.get<boolean>("strictKickass", false),
    seed: project.seed ?? cfg.get<number | string | null>("seed", null),
    cmdLineVars: cfg.get<Record<string, string>>("cmdLineVars", {}),
    defines: project.defines ?? cfg.get<string[]>("defines", []).filter((d) => d.trim().length > 0),
    libDirs: project.libDirs ?? cfg.get<string[]>("libDirs", []).filter((d) => d.trim().length > 0),
    plugins: cfg.get<string[]>("plugins", []).filter((p) => p.trim().length > 0),
    allowExecPlugins: cfg.get<boolean>("allowExecPlugins", false),
    emitSymbolFile: cfg.get<boolean>("emitSymbolFile", true),
    showMemoryMap: cfg.get<boolean>("showMemoryMap", true),
    diagnosticsEnabled: cfg.get<boolean>("diagnostics.enabled", true),
    diagnosticsDebounceMs: cfg.get<number>("diagnostics.debounceMs", 250),
    vicePath: cfg.get<string>("vice.path", "").trim(),
    viceArgs: [...cfg.get<string[]>("vice.args", []),...(studio?.video?[studio.video==="NTSC-OLD"?"-ntscold":"-"+studio.video.toLowerCase().replace("-","")]:[])],
    viceQuickStartMode: cfg.get<ViceQuickStartMode>("vice.quickStartMode", "hotReload"),
    viceReuseWindow: cfg.get<boolean>("vice.reuseWindow", true),
    viceBinaryMonitorPort: cfg.get<number>("vice.binaryMonitorPort", 6502),
    u64Host: (cfg.get<string>("u64.host", "").trim() || process.env.U64_HOST?.trim() || ""),
    u64TimeoutMs: cfg.get<number>("u64.timeoutMs", 5000),
    statusBarEnabled: cfg.get<boolean>("statusBar.enabled", true),
    codeLensEnabled: cfg.get<boolean>("codeLens.enabled", true),
  };
}

type U64Passwords = Record<string, string>;

async function readU64Passwords(secrets: vscode.SecretStorage): Promise<U64Passwords> {
  try {
    return JSON.parse((await secrets.get(U64_PASSWORDS_SECRET_KEY)) ?? "{}") as U64Passwords;
  } catch {
    return {};
  }
}

/** `U64_PASSWORD` is meant for the user's own device, not for one that a project chooses. */
function getEnvPassword(address: string, scope?: vscode.ConfigurationScope): string | undefined {
  const { U64_HOST: envHost, U64_PASSWORD: password } = process.env;
  const host = vscode.workspace.getConfiguration("dropkick", scope).inspect<string>("u64.host");
  const isFromProject = [host?.workspaceValue, host?.workspaceFolderValue].some((value) => value?.trim());
  const isEnvHost = Boolean(envHost?.trim()) && normalizeU64BaseUrl(envHost!) === address;
  return password && (isEnvHost || !isFromProject) ? password : undefined;
}

/** The password for one device. A project can set `dropkick.u64.host`, so others don't get it. */
export async function getU64Password(
  secrets: vscode.SecretStorage,
  host: string,
  scope?: vscode.ConfigurationScope,
): Promise<string | undefined> {
  const address = normalizeU64BaseUrl(host);
  const passwords = await readU64Passwords(secrets);
  return Object.hasOwn(passwords, address) ? passwords[address] : getEnvPassword(address, scope);
}

/** Store the password for one device. An empty one removes it. */
export async function setU64Password(
  secrets: vscode.SecretStorage,
  host: string,
  password: string,
): Promise<void> {
  const address = normalizeU64BaseUrl(host);
  const { [address]: _old, ...others } = await readU64Passwords(secrets);
  const passwords = password ? { ...others, [address]: password } : others;
  await secrets.store(U64_PASSWORDS_SECRET_KEY, JSON.stringify(passwords));
  await secrets.delete(OLD_U64_PASSWORD_SECRET_KEY);
}

export async function clearU64Passwords(secrets: vscode.SecretStorage): Promise<void> {
  await secrets.delete(U64_PASSWORDS_SECRET_KEY);
  await secrets.delete(OLD_U64_PASSWORD_SECRET_KEY);
}

/**
 * Resolve the workspace folder for a given file URI or active editor.
 */
export function getWorkspaceRoot(uri?: vscode.Uri): string | undefined {
  if (uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) {
      return folder.uri.fsPath;
    }
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active) {
    const folder = vscode.workspace.getWorkspaceFolder(active);
    if (folder) {
      return folder.uri.fsPath;
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Resolve the file to assemble: `dropkick.entryFile`, else `sourceUri` (the file that a button or
 * check belongs to), else the active or an open Dropkick editor.
 */
export function resolveEntryFile(
  config: DropkickConfig,
  sourceUri?: vscode.Uri,
): string | undefined {
  const wsRoot = getWorkspaceRoot(sourceUri);
  if (config.entryFile) {
    return path.isAbsolute(config.entryFile)
      ? config.entryFile
      : wsRoot
        ? path.resolve(wsRoot, config.entryFile)
        : path.resolve(config.entryFile);
  }

  if (sourceUri?.scheme === "file") {
    return sourceUri.fsPath;
  }

  const activeDoc = vscode.window.activeTextEditor?.document;
  if (activeDoc && activeDoc.languageId === "dropkick" && activeDoc.uri.scheme === "file") {
    return activeDoc.uri.fsPath;
  }

  const openDropkick = vscode.workspace.textDocuments.find(
    (doc) => doc.languageId === "dropkick" && doc.uri.scheme === "file",
  );
  return openDropkick?.uri.fsPath;
}

export function resolveLibDirs(config: DropkickConfig, workspaceRoot?: string): string[] {
  return config.libDirs.map((dir) =>
    path.isAbsolute(dir) ? dir : workspaceRoot ? path.resolve(workspaceRoot, dir) : path.resolve(dir),
  );
}
