import { LiveMemory } from "./liveMemory";
import { registerCpuDisplay } from "./cpuDisplay";
import {explainIssue} from "./feedback";
import {project} from "./projectSession";
import {geometry} from "./machineState";
import {ntscArgs} from "./viceProcess";
import {changed as testsChanged} from "./dashboard";
import {registerInstaller} from "./install";
import {cancellation} from "./jobs";
import {registerMigration} from "./migration";
import {registerPipeline} from "./assetPipeline";
import {registerBudgets} from "./routineBudget";
import {registerDashboard} from "./dashboard";
import {registerLanguageTools} from "./languageTools";
import {registerBuildViews} from "./buildViews";
import {registerSidebar} from "./sidebar";
import {registerProfiler} from "./profiler";
import {buildRecord,history} from "./projectModel";
import {registerTests} from "./testing";
import {newProject,clean} from "./projectTools";
import {getOutputPaths} from "./builder";
import {layout} from "./memoryMap";
import * as path from "node:path";
import * as vscode from "vscode";
import { buildDropkickProject, BuildResult } from "./builder";
import {
  clearU64Passwords,
  DropkickConfig,
  forgetProfiles,
  getDropkickConfig,
  getU64Password,
  getWorkspaceRoot,
  resolveEntryFile,
  setU64Password,
} from "./config";
import {
  DropkickCodeLensProvider,
  DropkickDefinitionProvider,
  DropkickDocumentSymbolProvider,
  DropkickHoverProvider,
  DropkickReferenceProvider,
  DropkickSymbolRegistry,
} from "./languageFeatures";
import { registerCompletionItem } from "./completion";
import { registerSignatureHelp } from "./signature";
import { registerDocumentSemanticTokens } from "./semantic";
import { registerRename } from "./rename";
import { registerCodeActions } from "./fixes";
import { registerInlayHints } from "./inlays";
import { bundled, editorClient } from "./languageClient";
import { normalizePosixPath } from "./diagnosticsParser";
import { prepareAnalysis, forgetDocument } from "./symbolIndex";
import { registerFormatter } from "./formatter";
import { registerMap } from "./panels";
import {registerEditing} from "./editing";
import { registerInspection } from "./inspection";
import { LiveChecks } from "./liveChecks";
import {ultimate64} from "./emulator";
import { normalizeU64BaseUrl, U64DeployMode } from "./ultimate64";
import { launchVice, stopManagedVice } from "./vice";
import {
  DropkickDebugConfigurationProvider,
  DropkickViceDebugAdapterFactory,
} from "./viceDebugAdapter";
import { DropkickWasmHost } from "./wasmHost";

const NO_PRG_MESSAGE = "The build succeeded, but it wrote no `.prg` file to run.";
const DROPKICK_SELECTOR: vscode.DocumentSelector = { language: "dropkick", scheme: "file" };

export function activate(context: vscode.ExtensionContext) {
  if(context.extensionUri)return prepareAnalysis(context.extensionPath).then(()=>start(context));
  return start(context);
}
function start(context:vscode.ExtensionContext){
  if(vscode.workspace.isTrusted===false){
    // Restricted Mode only indexes open buffers, without project or disk access.
    const subscriptions:vscode.ExtensionContext["subscriptions"]=[];
    const registry=new DropkickSymbolRegistry(bundled({extensionPath:context.extensionPath,subscriptions}));
    subscriptions.push(registry,vscode.languages.registerDocumentSymbolProvider(DROPKICK_SELECTOR,new DropkickDocumentSymbolProvider(registry)));
    const limited={dispose:()=>subscriptions.splice(0).forEach(item=>item.dispose())};
    const grant=vscode.workspace.onDidGrantWorkspaceTrust(()=>{
      grant.dispose();limited.dispose();start(context);
    });
    context.subscriptions.push(limited,grant);
    return;
  }
  const output = vscode.window.createOutputChannel("Dropkick");
  const diagnostics = vscode.languages.createDiagnosticCollection("dropkick");
  const wasmHost = new DropkickWasmHost(context.extensionPath);
  let backend = "wasm";
  const symbolRegistry = new DropkickSymbolRegistry(editorClient(context, output, () => { backend = "native"; }));
  registerInstaller(context);
  context.subscriptions.push(vscode.commands.registerCommand("dropkick.explain",async()=>{
    const editor=vscode.window.activeTextEditor;
    if(!editor)return vscode.commands.executeCommand("workbench.actions.view.problems");
    const ds=vscode.languages.getDiagnostics(editor.document.uri).filter(d=>d.source?.toLowerCase()==="dropkick");
    const d=ds.find(d=>d.range.contains(editor.selection.active))??ds[0];
    if(!d)return vscode.commands.executeCommand("workbench.actions.view.problems");
    editor.selection=new vscode.Selection(d.range.start,d.range.end);
    editor.revealRange(d.range);
    const line=editor.document.lineAt(d.range.start.line).text;
    const doc=await vscode.workspace.openTextDocument({language:"plaintext",content:[d.message,editor.document.uri.fsPath+" line "+(d.range.start.line+1),line,explainIssue(d.message,line)].join("\n\n")});
    await vscode.window.showTextDocument(doc,vscode.ViewColumn.Beside);
  }));
  registerFormatter(context, DROPKICK_SELECTOR, symbolRegistry);
  const refreshDashboard=registerDashboard(context,symbolRegistry);
  const refreshStudio=registerSidebar(context,symbolRegistry,()=>backend);
  const memory = new LiveMemory();
  context.subscriptions.push(memory);
  registerMap(context, symbolRegistry, memory);
  registerProfiler(context,symbolRegistry);
  registerBudgets(context,symbolRegistry);
  registerPipeline(context,wasmHost);
  registerMigration(context,wasmHost);
 context.subscriptions.push(vscode.commands.registerCommand("dropkick.namedTarget",async()=>{
 const cfg=getDropkickConfig();
 const chosen=await vscode.window.showQuickPick([{label:"Project default",value:""},...(cfg.buildTargets??[]).map(value=>({label:value,value}))],{title:"Build target (clears the manual entry)"});
 if(chosen){
 const settings=vscode.workspace.getConfiguration("dropkick",vscode.window.activeTextEditor?.document.uri);
 const scope=(vscode.workspace.workspaceFolders?.length??0)>1?vscode.ConfigurationTarget.WorkspaceFolder:vscode.ConfigurationTarget.Workspace;
 await settings.update("target","",scope);
 await settings.update("buildTarget",chosen.value,scope);
 }
 }));
 for(const undo of [false,true])context.subscriptions.push(vscode.commands.registerCommand(undo?"dropkick.undoPatch":"dropkick.patch",async()=>{
 const session=vscode.debug.activeDebugSession;
 if(session?.type!=="dropkick-vice")return vscode.window.showWarningMessage("Pause a Dropkick VICE session first");
 const result=await session.customRequest("dropkick.patch",{undo});
 void vscode.window.showInformationMessage("Updated "+result.count+" bytes in paused VICE");
 }));
  const record=registerBuildViews(context,wasmHost);
  const tests=registerTests(context,wasmHost);
  registerInspection(context, symbolRegistry);
  registerEditing(context,symbolRegistry,wasmHost);
  registerLanguageTools(context,symbolRegistry,wasmHost);
  registerCompletionItem(context, DROPKICK_SELECTOR, symbolRegistry);
  registerSignatureHelp(context, DROPKICK_SELECTOR, symbolRegistry);
  registerDocumentSemanticTokens(context, DROPKICK_SELECTOR, symbolRegistry);
  registerRename(context, DROPKICK_SELECTOR, symbolRegistry);
  registerCodeActions(context, DROPKICK_SELECTOR, symbolRegistry);
  registerInlayHints(context, DROPKICK_SELECTOR, symbolRegistry);
  const liveChecks = new LiveChecks(wasmHost, symbolRegistry, diagnostics, output);

  if(vscode.workspace.onDidChangeWorkspaceFolders){
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(()=>{
      forgetProfiles();liveChecks.restart();refreshDashboard();refreshStudio();
    }));
  }
  if (vscode.workspace.createFileSystemWatcher) {
    const watcher = vscode.workspace.createFileSystemWatcher("**/{*.asm,*.inc,*.s,*.lib,*.sym,dropkick.json,dropkick.studio.json}");
    const changed = (uri: vscode.Uri) => {
      if (["dropkick.json","dropkick.studio.json"].includes(path.basename(uri.fsPath))) {
        forgetProfiles();refreshDashboard();refreshStudio();
        updateStatusBar();
        liveChecks.restart();
      } else liveChecks.diskChange(uri);
    };
    context.subscriptions.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed),
      watcher.onDidDelete(changed));
  }
  context.subscriptions.push(output, diagnostics, wasmHost, liveChecks, symbolRegistry);

  context.subscriptions.push(
    vscode.languages.registerDocumentSymbolProvider(DROPKICK_SELECTOR, new DropkickDocumentSymbolProvider(symbolRegistry)),
    vscode.languages.registerDefinitionProvider(DROPKICK_SELECTOR, new DropkickDefinitionProvider(symbolRegistry)),
    vscode.languages.registerHoverProvider(DROPKICK_SELECTOR, new DropkickHoverProvider(symbolRegistry)),
    vscode.languages.registerReferenceProvider(DROPKICK_SELECTOR, new DropkickReferenceProvider(symbolRegistry)),
    vscode.languages.registerCodeLensProvider(
      DROPKICK_SELECTOR,
      new DropkickCodeLensProvider(),
    ),
  );

  // Integrated VICE debugger (`type: "dropkick-vice"`)
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(
      "dropkick-vice",
      new DropkickDebugConfigurationProvider(),
    ),
    vscode.debug.registerDebugAdapterDescriptorFactory(
      "dropkick-vice",
      new DropkickViceDebugAdapterFactory(
        wasmHost, symbolRegistry, output, items => liveChecks.setBuildDiagnostics(items), registerCpuDisplay(context, memory),
      ),
    ),
  );

  // Status bar buttons
  const statuses=["namedTarget","health","preset","dashboard"].map((command,index)=>{
    const item=vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left,108-index);
    item.command="dropkick."+command;
    context.subscriptions.push(item);
    return item;
  });
  const profileStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 104);
  profileStatus.command = "dropkick.selectProfile";
  context.subscriptions.push(profileStatus, vscode.commands.registerCommand("dropkick.selectProfile", async () => {
    const uri = vscode.window.activeTextEditor?.document.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    const cfg = getDropkickConfig(uri);
    const selected = await vscode.window.showQuickPick([
      { label: "Project default", value: "" },
      ...(cfg.profiles ?? []).map((value) => ({ label: value, value })),
    ], { title: cfg.profileError || "Dropkick build profile" });
    if (selected) await vscode.workspace.getConfiguration("dropkick", uri).update("profile", selected.value,
      vscode.workspace.workspaceFolders?.length === 1 ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.WorkspaceFolder);
  }));
  const buildStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 103);
  buildStatus.text = "$(tools) Dropkick";
  buildStatus.command = "dropkick.build";

  const viceStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 102);
  viceStatus.text = "$(play) VICE";
  viceStatus.tooltip = "Dropkick: Build & Quick-Start in VICE (hot-reloads if already open)";
  viceStatus.command = "dropkick.runVice";

  const debugStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
  debugStatus.text = "$(debug-alt) Debug";
  debugStatus.tooltip = "Dropkick: Build & Debug in VICE (breakpoints, registers, memory, disassembly)";
  debugStatus.command = "dropkick.debugVice";

  const u64Status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  u64Status.text = "$(rocket) U64";
  u64Status.command = "dropkick.deployU64";

  context.subscriptions.push(buildStatus, viceStatus, debugStatus, u64Status);

  const updateStatusBar = (): void => {
    const activeDoc = vscode.window.activeTextEditor?.document;
    const config = getDropkickConfig(activeDoc?.uri);
    const hasDropkickContext =
      activeDoc?.languageId === "dropkick" ||
      Boolean(config.entryFile) ||
      vscode.workspace.textDocuments.some((d) => d.languageId === "dropkick");

    if (!config.statusBarEnabled || !hasDropkickContext) {
      statuses.forEach(item=>item.hide());
      profileStatus.hide();
      buildStatus.hide();
      viceStatus.hide();
      debugStatus.hide();
      u64Status.hide();
      return;
    }

    const entryPath = resolveEntryFile(config);
    const entryName = entryPath ? path.basename(entryPath) : "active file";
    const state=entryPath?project(entryPath,config.profile,config.buildTarget):undefined;
    const tests=state?.tests;
    const latest=state?.builds(history)[0];
    const labels=[
      [config.buildTarget||entryName,"Select build target"],
      [latest?.backend??backend,"Last build backend or active analysis engine"],
      [geometry(ntscArgs(config.viceArgs)).name,"Select Studio video preset"],
      [tests?tests.passed+" passed · "+tests.failed+" failed":"Tests","Open project dashboard"],
    ];
    statuses.forEach((s,n)=>{[s.text,s.tooltip]=labels[n];s.show()});
    buildStatus.tooltip = `Dropkick: Build ${entryName}`;
    u64Status.tooltip = config.u64Host
      ? `Dropkick: Build & Run on Ultimate 64 (${config.u64Host})`
      : "Dropkick: Build & Run on Ultimate 64 (click to set host)";

    if (config.profiles?.length || config.profileError || config.profile) {
      profileStatus.text = config.profileError ? "$(warning) dropkick.json" : "$(settings-gear) " + (config.profile || "Default");
      profileStatus.tooltip = config.profileError ?? "Select Dropkick build profile";
      profileStatus.show();
    } else profileStatus.hide();
    buildStatus.show();
    viceStatus.show();
    debugStatus.show();
    u64Status.show();
  };

  context.subscriptions.push(
    testsChanged.event(updateStatusBar),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      updateStatusBar();
      liveChecks.onDidOpen(doc);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => liveChecks.onDidChange(event)),
    vscode.workspace.onDidSaveTextDocument((doc) => liveChecks.schedule(doc)),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      liveChecks.onDidClose(doc);
      const file = normalizePosixPath(doc.uri.fsPath);
      symbolRegistry.close(file);
      forgetDocument(file);
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      updateStatusBar();
      if (editor) {
        liveChecks.schedule(editor.document);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("dropkick")) {
        updateStatusBar();
        liveChecks.restart();
      }
    }),
  );

  /**
   * The explorer's context menu also passes the list of selected files. Only that is a choice of
   * what to build; editor buttons just pass the file they belong to.
   */
  const resolveCommandEntry = (
    config: DropkickConfig,
    uri?: vscode.Uri,
    selection?: unknown,
  ): string | undefined =>
    Array.isArray(selection) && uri?.scheme === "file"
      ? uri.fsPath
      : resolveEntryFile(config, uri);

  const performBuild = async (
    uri?: vscode.Uri,
    selection?: unknown,
  ): Promise<BuildResult | undefined> => {
    const config = getDropkickConfig(uri);
    const entryPath = resolveCommandEntry(config, uri, selection);
    if (!entryPath) {
      void vscode.window.showWarningMessage(
        "No Dropkick `.asm` file is open. Open an `.asm` file or set `dropkick.entryFile`.",
      );
      return undefined;
    }

    const wsRoot = getWorkspaceRoot(vscode.Uri.file(entryPath));
    output.show(true);

    const started=Date.now();
    const build=(signal?:AbortSignal)=>buildDropkickProject(entryPath,config,wasmHost,output,wsRoot,signal);
 const result=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:"Building "+path.basename(entryPath),cancellable:true},async(_,token)=>{
 const job=cancellation(token);
 try{const b=await build(job.signal);job.signal.throwIfAborted();return b}
 catch(e){if(!job.signal.aborted)throw e;output.appendLine("Build cancelled");return undefined}
 finally{job.dispose()}
 });
 if(!result)return;
    history.unshift(buildRecord(result,config,Date.now()-started));
    record(result.ok?result.assembly:undefined,config,wsRoot??path.dirname(entryPath));
 if(result.assembly?.reused)output.appendLine("Reused unchanged assembly");
    history.splice(20);
 // Keep at most two complete listings per configuration, six in total.
 const kept=new Map<string,number>();let retained=0;
 for(const b of history)if(b.session){const id=JSON.stringify([b.entry,b.profile,b.target]);const n=kept.get(id)??0;if(n===2||retained===6)b.session=undefined;else{kept.set(id,n+1);retained++;}}
 refreshStudio();refreshDashboard();updateStatusBar();
    const assembly = result.assembly;
    if(result.ok){
      const size=result.prgBytes?.length;
      const used=assembly?.snapshot?layout(assembly.snapshot.blocks).used:size!==undefined?Math.max(0,size-2):undefined;
      output.appendLine([path.basename(entryPath),config.profile||"default",result.backend,(Date.now()-started)+" ms",size!==undefined?size+" B PRG":"named outputs",used!==undefined?used+(assembly?.snapshot?" B allocated":" B load span"):""].filter(Boolean).join(" · "));
    }
    if (assembly?.snapshot && assembly.lineTable) {
      symbolRegistry.update({
        session:assembly.session, entryPath: assembly.entryPath,
        files: assembly.loadedFiles,
        symbols: assembly.parsedSym.flat,
        snapshot: { ...assembly.snapshot, lines: assembly.lineTable() },
      });
    }
    await liveChecks.setBuildDiagnostics(result.diagnostics);
    if (!result.ok) {
      void vscode.window.showErrorMessage(
        `Dropkick build failed (${result.diagnostics.length} error(s)). See Problems or Dropkick output.`,
      );
    }
    return result;
  };

  const ensureU64Host = async (configHost: string): Promise<string | undefined> => {
    if (configHost) {
      return configHost;
    }
    const entered = await vscode.window.showInputBox({
      title: "Ultimate 64 Host",
      prompt: "Enter your Ultimate 64 / 1541U-II+ hostname or IP (e.g. 192.168.1.64)",
      placeHolder: "192.168.1.64",
      ignoreFocusOut: true,
    });
    const host = entered?.trim();
    if (!host) {
      return undefined;
    }

    const saveChoice = await vscode.window.showQuickPick(
      [
        { label: "Save to Workspace Settings", target: vscode.ConfigurationTarget.Workspace },
        { label: "Save to User Settings", target: vscode.ConfigurationTarget.Global },
        { label: "Use Once (Do Not Save)", target: undefined },
      ],
      { placeHolder: `Save Ultimate 64 host "${host}"?` },
    );
    if (saveChoice?.target !== undefined) {
      await vscode.workspace
        .getConfiguration("dropkick")
        .update("u64.host", host, saveChoice.target);
    }
    return host;
  };

  const runU64Deploy = async (
    mode: U64DeployMode,
    uri?: vscode.Uri,
    selection?: unknown,
  ): Promise<void> => {
    const config = getDropkickConfig(uri);
    const host = await ensureU64Host(config.u64Host);
    if (!host) {
      return;
    }

    const buildRes = await performBuild(uri, selection);
    if (!buildRes?.ok) {
      return;
    }

    const prg = buildRes.prgBytes;
    if (!prg) {
      void vscode.window.showErrorMessage(NO_PRG_MESSAGE);
      return;
    }

    try {
      const password = await getU64Password(context.secrets, host, uri);
      const resp = await ultimate64.deploy({
        host,
        prg,
        mode,
        password,
        timeoutMs: config.u64TimeoutMs,
      });
      output.appendLine(`[u64] ${resp.message}`);
      void vscode.window.setStatusBarMessage(`$(rocket) ${resp.message}`, 4000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      output.appendLine(`[u64] Error: ${msg}`);
      void vscode.window.showErrorMessage(msg);
    }
  };

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.build", async (uri?: vscode.Uri, selection?: unknown) => {
      const res = await performBuild(uri, selection);
      if (res?.ok) {
        void vscode.window.setStatusBarMessage(
          `$(check) Dropkick built ${path.basename(res.prgPath ?? res.entryPath)} (${res.backend})`,
          4000,
        );
      }
    }),

    vscode.commands.registerCommand("dropkick.runVice", async (uri?: vscode.Uri, selection?: unknown) => {
      const res = await performBuild(uri, selection);
      if (!res?.ok) {
        return;
      }
      if (!res.prgPath) {
        void vscode.window.showErrorMessage(NO_PRG_MESSAGE);
        return;
      }
      const config = getDropkickConfig(uri);
      try {
        const { hotReloaded } = await launchVice(res.prgPath, res.vsPath, config, output);
        const verb = hotReloaded ? "Hot-reloaded in VICE" : "Launched VICE for";
        void vscode.window.setStatusBarMessage(
          `$(play) ${verb} ${path.basename(res.prgPath)}`,
          4000,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        output.appendLine(`[vice] Error: ${msg}`);
        void vscode.window.showErrorMessage(msg);
      }
    }),

    vscode.commands.registerCommand("dropkick.debugVice", async (uri?: vscode.Uri, selection?: unknown) => {
      const config = getDropkickConfig(uri);
      const entryPath = resolveCommandEntry(config, uri, selection);
      if (!entryPath) {
        void vscode.window.showWarningMessage(
          "No Dropkick `.asm` file is open. Open an `.asm` file or set `dropkick.entryFile`.",
        );
        return;
      }

      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(entryPath));
      await vscode.debug.startDebugging(folder, {
        name: `Debug ${path.basename(entryPath)} in VICE`,
        type: "dropkick-vice",
        request: "launch",
        program: entryPath,
        stopOnEntry: getDropkickConfig(vscode.Uri.file(entryPath)).studio?.stopOnEntry??true,
      });
    }),

    vscode.commands.registerCommand("dropkick.runPrgInVice", async (uri?: vscode.Uri) => {
      let targetPath = uri?.scheme === "file" ? uri.fsPath : undefined;
      if (!targetPath) {
        const prgFiles = await vscode.workspace.findFiles("**/*.prg", "**/node_modules/**", 200);
        if (prgFiles.length === 0) {
          void vscode.window.showInformationMessage("No `.prg` files found in workspace.");
          return;
        }
        const wsRoot = getWorkspaceRoot();
        const picked = await vscode.window.showQuickPick(
          prgFiles
            .map((fileUri) => ({
              label: wsRoot ? path.relative(wsRoot, fileUri.fsPath) : fileUri.fsPath,
              fsPath: fileUri.fsPath,
            }))
            .sort((a, b) => a.label.localeCompare(b.label)),
          { placeHolder: "Select a `.prg` file to quick-start in VICE" },
        );
        if (!picked) {
          return;
        }
        targetPath = picked.fsPath;
      }

      const vsCandidate = targetPath.replace(/\.prg$/i, ".vs");
      const config = getDropkickConfig(vscode.Uri.file(targetPath));
      try {
        const { hotReloaded } = await launchVice(targetPath, vsCandidate, config, output);
        const verb = hotReloaded ? "Hot-reloaded in VICE" : "Launched VICE for";
        void vscode.window.setStatusBarMessage(
          `$(play) ${verb} ${path.basename(targetPath)}`,
          4000,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        output.appendLine(`[vice] Error: ${msg}`);
        void vscode.window.showErrorMessage(msg);
      }
    }),

    vscode.commands.registerCommand("dropkick.stopVice", async () => {
      await stopManagedVice(output);
      void vscode.window.setStatusBarMessage("$(debug-stop) Stopped managed VICE instance", 3000);
    }),

    vscode.commands.registerCommand("dropkick.deployU64", async (uri?: vscode.Uri, selection?: unknown) => {
      await runU64Deploy("run", uri, selection);
    }),

    vscode.commands.registerCommand("dropkick.loadU64", async (uri?: vscode.Uri, selection?: unknown) => {
      await runU64Deploy("load", uri, selection);
    }),

    vscode.commands.registerCommand("dropkick.resetU64", async () => {
      const config = getDropkickConfig();
      const host = await ensureU64Host(config.u64Host);
      if (!host) {
        return;
      }
      try {
        const password = await getU64Password(context.secrets, host);
        const resp = await ultimate64.reset({ host, password, timeoutMs: config.u64TimeoutMs });
        output.appendLine(`[u64] ${resp.message}`);
        void vscode.window.setStatusBarMessage(`$(debug-restart) ${resp.message}`, 4000);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        output.appendLine(`[u64] Error: ${msg}`);
        void vscode.window.showErrorMessage(msg);
      }
    }),

    vscode.commands.registerCommand("dropkick.setU64Password", async () => {
      const host = await ensureU64Host(getDropkickConfig().u64Host);
      if (!host) {
        return;
      }
      let address: string;
      try {
        address = normalizeU64BaseUrl(host);
      } catch (err) {
        void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        return;
      }
      const password = await vscode.window.showInputBox({
        title: `Password of the Ultimate 64 at ${address}`,
        prompt: `Only sent to ${address}, and stored securely in VS Code SecretStorage. Leave empty to remove it.`,
        password: true,
        ignoreFocusOut: true,
      });
      if (password === undefined) {
        return;
      }
      await setU64Password(context.secrets, address, password);
      void vscode.window.showInformationMessage(
        password.length === 0
          ? `Cleared the password for ${address}.`
          : `Saved the password for ${address} securely.`,
      );
    }),

    vscode.commands.registerCommand("dropkick.clearU64Password", async () => {
      await clearU64Passwords(context.secrets);
      void vscode.window.showInformationMessage("Cleared all Ultimate 64 passwords.");
    }),

    vscode.commands.registerCommand("dropkick.newProject", newProject),
    ...["clean","rebuild"].map(action=>vscode.commands.registerCommand("dropkick."+action,async()=>{
      const config=getDropkickConfig();
      const entry=resolveCommandEntry(config);
      if(!entry)return vscode.window.showWarningMessage("Select a build target first.");
      const count=await clean(entry,getOutputPaths(entry,config).outDir);
      output.appendLine("Removed "+count+" unchanged outputs for "+entry);
      if(action==="rebuild"){wasmHost.invalidate();return performBuild();}
      void vscode.window.showInformationMessage("Removed "+count+" unchanged Dropkick outputs from this session.");
    })),
    vscode.commands.registerCommand("dropkick.selectEntryFile", async () => {
      const wsRoot = getWorkspaceRoot();
      const files = await vscode.workspace.findFiles("**/*.asm", "**/node_modules/**", 200);
      const items: Array<vscode.QuickPickItem & { value: string }> = [
        {label:"Project / profile default",value:""},
        {
          label: "$(file-code) Use Active Editor File",
          description: "Override the configured entry",
          value: "@active",
        },
        ...files.filter(f=>!wsRoot||getWorkspaceRoot(f)===wsRoot)
          .map((uri) => {
            const rel = wsRoot ? path.relative(wsRoot, uri.fsPath) : uri.fsPath;
            return { label: rel, value: rel };
          })
          .sort((a, b) => a.label.localeCompare(b.label)),
      ];

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: "Select Dropkick entry `.asm` file",
      });
      if (!picked) {
        return;
      }
      const target = wsRoot ? (vscode.workspace.workspaceFolders?.length===1?vscode.ConfigurationTarget.Workspace:vscode.ConfigurationTarget.WorkspaceFolder):vscode.ConfigurationTarget.Global;
      await vscode.workspace.getConfiguration("dropkick",wsRoot?vscode.Uri.file(wsRoot):undefined).update("target",picked.value,target);
      updateStatusBar();
      liveChecks.restart();
    }),

    vscode.commands.registerCommand("dropkick.showOutput", () => {
      output.show(true);
    }),
  );

  updateStatusBar();
  if (vscode.window.activeTextEditor?.document.languageId === "dropkick") {
    void liveChecks.run(vscode.window.activeTextEditor.document.uri);
  }
  return { backend: () => backend, tests };
}

export async function deactivate(): Promise<void> {
  await stopManagedVice();
}
