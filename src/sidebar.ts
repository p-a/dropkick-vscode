import {project} from "./projectSession";
import {changed} from "./dashboard";
import {makeKit,preset} from "./kit";
import * as vscode from "vscode";
import * as path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { getDropkickConfig, getWorkspaceRoot, resolveEntryFile } from "./config";
import { findDropkickCli } from "./builder";
import { findViceExecutable } from "./vice";
import { layout } from "./memoryMap";
import { analysis } from "./symbolIndex";
import { panel } from "./panels";
import { hex } from "./hardware";
import { history, changes } from "./projectModel";
import { normalizePosixPath } from "./diagnosticsParser";
import type { DropkickSymbolRegistry } from "./languageFeatures";
interface Item {
  label: string;
  action?: string;
  children?: Item[];
}
export function contextualActions(entry:boolean,debug:boolean,errors:number,failures:number,built:boolean):Item[]{
 const action=(label:string,id:string)=>({label,action:"dropkick."+id});
 if(debug)return [action("Hardware registers","liveHardware"),action("Profile instructions","profile"),action("Trace history","history")];
 if(!entry)return [action("Create starter","newProject"),action("Import existing code","onboard")];
 if(errors)return [{label:"Open problems",action:"workbench.actions.view.problems"},action("Explain diagnostic","explain"),action("Rebuild","build")];
 if(failures)return [{label:"Debug a failing test",action:"workbench.view.testing"},action("Inspect failures","dashboard"),action("Recent results","testHistory"),action("Compare builds","impact")];
 return built?[action("Run in VICE","runVice"),action("Debug","debugVice"),action("Inspect memory","memoryMap"),action("Compare timings","impact")]:
 [action("Build","build"),action("Inspect assembled bytes","assembledBytes")];
}
export function registerSidebar(
  context: vscode.ExtensionContext,
  registry: DropkickSymbolRegistry,
  backend: () => string,
) {
  if (!vscode.window.registerTreeDataProvider) return () => {};
  const emitter = new vscode.EventEmitter<void>();
  const refresh = () => emitter.fire();
  const command = (label: string, action: string): Item => ({ label, action: "dropkick." + action });
  const provider: vscode.TreeDataProvider<Item> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(item) {
      const node = new vscode.TreeItem(
        item.label,
        item.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
      );
      if (item.action) node.command = { command: item.action, title: item.label };
      return node;
    },
    getChildren(parent) {
      if (parent) return parent.children;
      const cfg = getDropkickConfig();
      const entry = resolveEntryFile(cfg);
      const program = entry && registry.program(normalizePosixPath(entry));
      const snapshot = program ? program.snapshot : undefined;
      const map = snapshot && layout(snapshot.blocks);
      const errors = vscode.languages
        .getDiagnostics()
        .reduce(
          (n, [uri, ds]) => {
            const source=normalizePosixPath(uri.fsPath);
            if(entry&&source!==normalizePosixPath(entry)&&(!program||registry.program(source)!==program))return n;
            return n+ds.filter(d=>d.source?.toLowerCase()==="dropkick" && d.severity===vscode.DiagnosticSeverity.Error).length;
          },
          0,
        );
      const state=entry?project(entry,cfg.profile,cfg.buildTarget):undefined;
      const last=state?.builds(history)[0];
      return [
        {label:"Next actions",children:contextualActions(!!entry,vscode.debug.activeDebugSession?.type==="dropkick-vice",errors||Number(last?.ok===false),state?.failures.length??0,!!last?.ok)},
        {
          label: "Project",
          children: [
            command("Open dashboard","dashboard"),
            command("Target · " + (entry ? path.basename(entry) : "Choose entry"), "selectEntryFile"),
            command("Studio preset","preset"),command("Export project kit and CI","kit"),
            command("Build target · "+(cfg.buildTarget||"Default"),"namedTarget"),
            command("Profile · " + (cfg.profile || "Default"), "selectProfile"),
            command((snapshot?.emissions[0]?.cpu ?? "CPU pending") + " · " + backend(), "health"),
            command("Discover existing project","onboard"),
            command("New project", "newProject"),
          ],
        },
        {
          label: "Build",
          children: [
            command("Build", "build"),
            command("Compare Asset Previews","compareAssets"),
            command("Create Asset Conversion Recipe","convertAsset"),
            command("Create Disk Image Recipe","createDisk"),
            command("Compare Disk Contents","diskDiff"),
            command("Browse Build Outputs","artifacts"),
            command("Build Size History","sizes"),
            command("Inspect Offline Artifact","openArtifact"),
            command("Export Build Artifact","exportArtifact"),
            command("Verify Reproducible Build","verifyBuild"),
            command("Show Dependency Graph","dependencyGraph"),
            command("Compare recent builds", "buildHistory"),
            command("Run in VICE", "runVice"),
            command("Debug", "debugVice"),
            command("Deploy to Ultimate 64", "deployU64"),
            ...history
              .slice(0, 3)
              .map((b) =>
                command(
                  [
                    b.ok ? "✓" : "×",
                    path.basename(b.entry),
                    b.profile || "default",
                    b.elapsed + " ms",
                    b.size === undefined ? "" : b.size + " B",
                  ].join(" · "),
                  "showOutput",
                ),
              ),
          ],
        },
        {
          label: "Memory and assets",
          children: [
            command(map ? map.used + " B used · " + map.free + " B free" : "Memory map", "visualMemory"),
            command("Preview assembled memory", "previewMemory"),
            command("Open asset or disk", "previewAsset"),
            command("Live hardware", "liveHardware"),
            command("Compare RAM", "compare"),
          ],
        },
        {
          label: "Performance",
          children: [
            command("Review optimizations", "review"),
            command("Explain addressing", "addressing"),
            command("Extract selection", "extract"),
            command("Selection timing", "timing"),
            command("Time travel and bookmarks","rewind"),
            command("Profile instructions", "profile"),
            command("Trace history", "history"),
            command("Record step", "record"),
            command("Reverse step", "back"),
          ],
        },
        {
          label: "Checks",
          children: [
            { label: "Tests", action: "workbench.view.testing" },
            { label: "Problems · " + errors, action: "workbench.actions.view.problems" },
            command("Environment check", "health"),
            command("Install matching tools","installTools"),
            command("Restore previous tools","rollbackTools"),
          ],
        },
      ];
    },
  };
  context.subscriptions.push(
    emitter,
    vscode.window.registerTreeDataProvider("dropkick.studio", provider),
    registry.onListing(refresh),changed.event(refresh),vscode.debug.onDidChangeActiveDebugSession(refresh),
    vscode.window.onDidChangeActiveTextEditor(refresh),
    vscode.workspace.onDidChangeConfiguration(refresh),
    vscode.languages.onDidChangeDiagnostics(refresh),
    vscode.commands.registerCommand("dropkick.kit",async()=>{
 const root=getWorkspaceRoot();if(!root||!vscode.workspace.isTrusted)throw Error("Open a trusted workspace");
 if(await vscode.window.showWarningMessage("Create dropkick.studio.json, portable tools under .dropkick and a GitHub Actions workflow? Existing files are preserved.",{modal:true},"Create")!=="Create")return;
 const cfg=getDropkickConfig();
 const skipped=await makeKit(root,context.extensionPath,{video:"PAL",stopOnEntry:true,...cfg.studio,profile:cfg.profile,target:cfg.buildTarget});
 return vscode.window.showInformationMessage(skipped.length?"Preserved "+skipped.join(", "):"Created portable project kit. Review the workflow before committing.");
 }),
 vscode.commands.registerCommand("dropkick.updateKit",async()=>{
 const root=getWorkspaceRoot();if(!root||!vscode.workspace.isTrusted)throw Error("Open a trusted workspace");
 if(await vscode.window.showWarningMessage("Replace generated .dropkick tools and update the required version? Presets and workflow will be preserved.",{modal:true},"Update")!=="Update")return;
 await makeKit(root,context.extensionPath,{},true);
 return vscode.window.showInformationMessage("Updated project kit.");
 }),
 vscode.commands.registerCommand("dropkick.preset",async()=>{
 const root=getWorkspaceRoot();if(!root)return;
 const data=preset(root,undefined,()=>{});if(!data)return vscode.window.showInformationMessage("Export the project kit to create dropkick.studio.json");
 const key=await vscode.window.showQuickPick(data.names,{title:"Studio preset · clears build target and profile overrides"});if(!key)return;
 const conf=vscode.workspace.getConfiguration("dropkick",vscode.Uri.file(root));
 const scope=(vscode.workspace.workspaceFolders?.length??0)>1?vscode.ConfigurationTarget.WorkspaceFolder:vscode.ConfigurationTarget.Workspace;
 for(const k of ["profile","buildTarget"])await conf.update(k,undefined,scope);
 await conf.update("preset",key,scope);
 }),
    vscode.commands.registerCommand("dropkick.buildHistory", async () => {
      const options = history
        .filter((b) => b.prg)
        .map((b) => ({
          label: path.basename(b.entry) + " · " + (b.profile || "default") + " · " + b.backend,
          description: new Date(b.created).toLocaleTimeString() + " · " + b.digest?.slice(0, 10),
          b,
        }));
      if (options.length < 2)
        return vscode.window.showInformationMessage("Build two PRGs in this session first.");
      const before = await vscode.window.showQuickPick(options, { title: "Compare from" });
      if (!before) return;
      const after = await vscode.window.showQuickPick(
        options.filter((o) => o !== before),
        { title: "Compare to" },
      );
      if (!after) return;
      const delta = changes(before.b.prg!, after.b.prg!);
      const info = [
        ...[before, after].flatMap((o) => [
          o.label + " · " + o.description,
          o.b.entry,
          ...o.b.artifacts,
          "Dependencies: " + (o.b.dependencies?.length ?? "unavailable"),
        ]),
        "First 2048 changed addresses",
        ...delta
          .slice(0, 2048)
          .map((d) => hex(d.address) + "   " + (d.before ?? "—") + " → " + (d.after ?? "—")),
      ];
      panel(context, "Dropkick · Build comparison", {
        title: "PRG changes",
        summary: delta.length + " addresses changed",
        info: info.join("\n"),
      });
    }),
    vscode.commands.registerCommand("dropkick.health", async () => {
      const cfg = getDropkickConfig(),
        root = getWorkspaceRoot();
      const version = analysis().analysis({ op: "version" });
      const cli = await findDropkickCli(cfg, root),
        vice = await findViceExecutable(cfg);
      const server = vscode.workspace.getConfiguration("dropkick").get("languageServer.path", "");
      const check = async (file: string | undefined, missing: string) => {
        if (!file) return missing;
        if (!vscode.workspace.isTrusted) return "Untrusted workspace · executable check disabled";
        try {
          const { stdout } = await promisify(execFile)(file, ["--version"], {
            timeout: 2500,
            maxBuffer: 16384,
          });
          return stdout.trim() === version
            ? "Matches " + version
            : "Unknown or mismatched version · rebuild from the same checkout";
        } catch {
          return "Cannot verify · check the configured executable and rebuild";
        }
      };
      const items = [
        { label: "Bundled WASM", description: String(version), key: "preferWasmBuild" },
        {
          label: "CLI",
          description: await check(cli, "Optional · bundled assembler available"),
          key: "executablePath",
        },
        {
          label: "Editor · " + backend(),
          description: await check(server, "Using bundled analysis"),
          key: "languageServer.path",
        },
        { label: "VICE", description: vice || "Install x64sc or set the executable path", key: "vice.path" },
        {
          label: "Project",
          description: cfg.profileError || resolveEntryFile(cfg) || "Select an entry",
          key: "target",
        },
      ];
      const selected = await vscode.window.showQuickPick(items, {
        title: "Dropkick environment · select a row to configure",
      });
      if (selected)
        await vscode.commands.executeCommand("workbench.action.openSettings", "dropkick." + selected.key);
    }),
  );
  return refresh;
}
