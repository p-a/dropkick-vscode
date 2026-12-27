import {listen} from "./panelMessages";
import * as vscode from "vscode";
import * as path from "node:path";
import { getDropkickConfig, resolveEntryFile, testVicePath } from "./config";
import type { DropkickSymbolRegistry } from "./languageFeatures";
import { normalizePosixPath } from "./diagnosticsParser";
import { panel } from "./panels";
import { history } from "./projectModel";
import { hex } from "./hardware";
import { planMemory, placements, Reservation } from "./planner";
import { impact, banks, Layout, relocation } from "./studioAnalysis";
import { project, executionKey } from "./projectSession";
export const changed = new vscode.EventEmitter<void>();
export function registerDashboard(context: vscode.ExtensionContext, registry: DropkickSymbolRegistry) {
  let view: vscode.WebviewPanel | undefined;
  // Capture an attach session's entry once, before the dashboard selection changes.
  const owners=new WeakMap<vscode.DebugSession,string>();
  const bind=(session:vscode.DebugSession)=>{
    if(session.type!=="dropkick-vice")return;
    const uri=session.workspaceFolder?.uri;
    const entry=resolveEntryFile(getDropkickConfig(uri),uri);
    const doc=vscode.window.activeTextEditor?.document;
    const active=doc?.languageId==="dropkick" ? doc.uri : undefined;
    const source=entry===uri?.fsPath ? active?.fsPath : entry;
    if(source && (!uri || vscode.workspace.getWorkspaceFolder(vscode.Uri.file(source))?.uri.fsPath===uri.fsPath)) owners.set(session,source);
  };
  if(vscode.debug.activeDebugSession)bind(vscode.debug.activeDebugSession);
  if(vscode.debug.onDidStartDebugSession)context.subscriptions.push(vscode.debug.onDidStartDebugSession(bind));
  let pinned: vscode.Uri | undefined;
  const recent = new Set<string>(context.workspaceState?.get<string[]>("dropkick.recent", []) ?? []);
  function remember(entry: string) {
    recent.delete(entry);
    recent.add(entry);
    if (recent.size > 12) recent.delete(recent.values().next().value!);
    void context.workspaceState?.update("dropkick.recent", [...recent]);
  }
  const data = () => {
    const entry = pinned?.fsPath ?? resolveEntryFile(getDropkickConfig(pinned), pinned);
    const scope = entry ? vscode.Uri.file(entry) : undefined;
    const cfg=getDropkickConfig(scope);
    const key = entry ? normalizePosixPath(entry) : "";
    const program = registry.entry(key),
      state = project(key, cfg.profile, cfg.buildTarget),
      current = state.current(program?.session,executionKey({...cfg,vicePath:testVicePath(scope)??""})),
      incomplete = !!program?.snapshot?.truncated,
      s = current.build && !incomplete ? program?.snapshot : undefined;
    const settings = vscode.workspace.getConfiguration(
      "dropkick",
      entry ? vscode.Uri.file(entry) : undefined,
    );
    const builds = state.builds(history);
    const [last, prior] = builds,
      stats = state.tests;
    const mem =
      s &&
      planMemory(
        s,
        settings.get<Reservation[]>("memory.reserved", []),
        settings.get<Record<string, number>>("memory.budgets", {}),
        builds.find((b) => b.sessionId !== program?.session?.id && b.segments)?.segments,
        settings.get<Partial<Layout>>("memory.layout", {}),
      );
    const pair = builds.filter((b) => b.ok && b.session && !b.session.truncated).map((b) => b.session!);
    if (current.build && !incomplete && pair[0]?.id !== current.build.id) pair.unshift(current.build);
    const layout = banks(settings.get<Partial<Layout>>("memory.layout", {}));
    const debug = vscode.debug.activeDebugSession;
    // A session attached before an entry was open can acquire one owner later.
    if(debug?.type==="dropkick-vice" && !owners.has(debug) && entry && scope &&
       (!debug.workspaceFolder || vscode.workspace.getWorkspaceFolder(scope)?.uri.fsPath===debug.workspaceFolder.uri.fsPath))
      owners.set(debug,entry);
    const connected = debug?.type === "dropkick-vice" && state.debugMatches(debug.configuration?.program,owners.get(debug));
    const cards = [
      [
        "Build",
        last ? (last.ok ? "Passed" : "Failed") + " · " + last.elapsed + " ms" : "No build",
        last?.size === undefined
          ? ""
          : last.size + " B PRG" + (prior?.size ? " · Δ " + (last.size - prior.size) + " B" : ""),
      ],
      [
        "Memory",
        mem ? mem.free + " B free" : "No listing",
        mem ? mem.fragmentation + "% fragmented · largest gap " + mem.largest + " B" : "",
      ],
      [
        stats ? stats.state + " tests" + (current.stale ? " · outdated" : "") : "Latest tests",
        stats ? stats.passed + " passed · " + stats.failed + " failed" : "No run",
        stats ? stats.lines.size + " lines executed" : "",
      ],
      ["Debugger", connected ? debug.name : "Idle", connected ? "VICE session" : "Start with F5"],
    ];
    const actions: Record<string, string> = {
      preset: "Preset",
      kit: "CI kit",
      switchProject: "Project",
      problems: "Problems",
      testView: "Tests",
      selectEntryFile: "Entry",
      namedTarget: "Target",
      selectProfile: "Profile",
      build: "Build",
      health: "Environment",
      onboard: "Import project",
      migrate: "Migration",
    };
    if (s)
      Object.assign(actions, {
        placement: "Plan relocation",
        zeroPage: "Zero page",
        review: "Review",
        memoryMap: "Memory map",
      });
    if (state.failures.length) actions.failures = "Inspect failures (" + state.failures.length + ")";
    if (mem?.warnings.length) actions.memoryMap = "Memory warnings (" + mem.warnings.length + ")";
    if (current.timing.length) actions.timing = "Routine budgets";
    if (pair.length >= 2) actions.impact = "Change impact";
    if (connected)
      Object.assign(actions, {
        captureTest: "Create test",
        screenDiff: "Screen diff",
        liveHardware: "Hardware",
        profile: "Profile CPU",
        rewind: "Time travel",
      });
    else if (last?.ok) actions.runVice = "Run VICE";
    return {
      state,
      pair,
      mem,
      s,
      actions,
      title: entry ? path.basename(entry) : "Dropkick Studio",
      summary: [
        cfg.buildTarget || "Default target",
        cfg.profile || "Default profile",
        s?.emissions[0]?.cpu ?? "CPU pending",
        current.build?.id.slice(0, 10),
        last?.sessionId && last.sessionId !== current.build?.id ? "Build outdated" : "",
      ]
        .filter(Boolean)
        .join(" · "),
      cards,
      info: [
        cfg.profileError ?? "",
        ...layout.info,
        ...(mem?.warnings ?? []),
        ...(stats?.regressions ?? []),
        incomplete ? "Incomplete listing · memory planning disabled" : "",
        ...current.timing,
        ...(mem?.rows.map(
          (r) =>
            r.name +
            " · " +
            r.size +
            " B" +
            (r.limit !== undefined ? " / " + r.limit + " B" : "") +
            " · Δ " +
            r.delta +
            " B",
        ) ?? []),
        mem ? "Zero-page references  " + mem.zp.join(" ") : "",
        "Recent builds",
        ...builds
          .slice(0, 6)
          .map(
            (b) =>
              new Date(b.created).toLocaleTimeString() +
              "  " +
              b.backend +
              " · " +
              (b.ok ? "OK" : "Failed") +
              " · " +
              (b.size ?? "—") +
              " B · " +
              b.elapsed +
              " ms",
          ),
      ]
        .filter(Boolean)
        .join("\n"),
    };
  };
  const presentation = () => {
    const { title, summary, actions, cards, info } = data();
    return { title, summary, actions, cards, info };
  };
  let scheduled = false;
  const refresh = () => {
    if (!view || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (view) void view.webview.postMessage(presentation());
    });
  };
  async function inspect() {
    const [after, before] = data().pair;
    if (!before || !after) throw Error("Build with WASM and edit the source or build again for comparison");
    const changes = impact(before, after);
    const delta = after.bytes - before.bytes;
    if (!changes.length)
      return vscode.window.showInformationMessage(
        "Instruction listings unchanged · PRG size change " + delta + " B",
      );
    const selected = await vscode.window.showQuickPick(
      changes.map((c) => ({
        label: path.basename(c.file) + ":" + (c.line + 1),
        description: c.changes.join(" · "),
        c,
      })),
      {
        title: "Listing comparison · " + delta + " B PRG · " + changes.length + " source changes",
        matchOnDescription: true,
      },
    );
    if (selected) {
      const { file, line } = selected.c;
      await vscode.window.showTextDocument(vscode.Uri.file(file), {
        selection: new vscode.Range(line, 0, line, 0),
      });
    }
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("dropkick.impact", () => {
      if (!view) pinned = undefined;
      return inspect();
    }),
    changed.event(refresh),
    registry.onListing(refresh),
    vscode.workspace.onDidChangeConfiguration(refresh),
    vscode.window.onDidChangeActiveTextEditor(refresh),
    vscode.commands.registerCommand("dropkick.dashboard", () => {
      const active = vscode.window.activeTextEditor?.document.uri;
      if (!view || active?.scheme === "file") {
        const entry = resolveEntryFile(
          getDropkickConfig(active),
          active && vscode.window.activeTextEditor?.document.languageId === "dropkick" ? active : undefined,
        );
        pinned = entry ? vscode.Uri.file(entry) : undefined;
        if (entry) remember(entry);
      }
      if (view) {
        view.reveal();
        refresh();
        return;
      }
      view = panel(context, "Dropkick Studio", presentation());
      view.onDidDispose(() => {
        view = undefined;
      });
      listen(view.webview,async (m) => {
        const state = data();
        if (typeof m.action !== "string" || !Object.hasOwn(state.actions, m.action)) return;
        if (m.action === "switchProject") {
          const choices = Array.from(
            new Set([
              ...recent,
              ...history.map((b) => b.entry),
              ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
            ]),
          );
          const file = await vscode.window.showQuickPick(choices, {
            title: "Recent entries and workspace folders",
          });
          if (file) {
            const uri = vscode.Uri.file(file);
            const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === file);
            const selected = folder ? getDropkickConfig(uri).entryFile : file;
            if (!selected)
              return vscode.window.showWarningMessage("Configure an entry for this folder first");
            pinned = vscode.Uri.file(path.resolve(file, selected));
            remember(pinned.fsPath);
            refresh();
          }
          return;
        }
        if (m.action === "timing") {
          const options = state.state.timing?.locations ?? [];
          const pick = await vscode.window.showQuickPick(options, {
            title: "Routine timing · select to open source",
          });
          if (!pick) return;
          return vscode.window.showTextDocument(vscode.Uri.file(pick.file), {
            selection: new vscode.Range(pick.line, 0, pick.line, 0),
          });
        }
        if (m.action === "failures") {
          const pick = await vscode.window.showQuickPick(
            state.state.failures.map((f) => ({ label: f.message, ...f })),
            { title: "Jump to failed check" },
          );
          if (!pick) return;
          return vscode.window.showTextDocument(vscode.Uri.file(pick.file), {
            selection: new vscode.Range(pick.line, 0, pick.line, 0),
          });
        }
        if (m.action === "impact") return inspect();
        if (m.action === "problems") return vscode.commands.executeCommand("workbench.actions.view.problems");
        if (m.action === "testView") return vscode.commands.executeCommand("workbench.view.testing.focus");
        const entry = pinned?.fsPath;
        if (!entry && ["build", "runVice", "placement", "review", "zeroPage", "memoryMap"].includes(m.action))
          return vscode.window.showWarningMessage("Select a project entry first.");
        if (entry)
          await vscode.window.showTextDocument(vscode.Uri.file(entry), { viewColumn: vscode.ViewColumn.One });
        if (entry && ["build", "runVice"].includes(m.action))
          return vscode.commands.executeCommand("dropkick." + m.action, pinned, [pinned]);
        await vscode.commands.executeCommand("dropkick." + m.action);
        if (["namedTarget", "selectEntryFile", "selectProfile", "preset"].includes(m.action)) {
          const next = resolveEntryFile(getDropkickConfig(pinned), pinned);
          if (next) pinned = vscode.Uri.file(next);
          refresh();
        }
        return;
      });
    }),
    vscode.commands.registerCommand("dropkick.placement", async () => {
      if (!view) pinned = undefined;
      const { mem, s } = data();
      if (!mem || !s) throw Error("Assemble the project first");
      const segment = await vscode.window.showQuickPick(
        mem.rows.map((r) => ({ label: r.name, description: r.size + " B" })),
        { title: "Preview moving a segment" },
      );
      if (!segment) return;
      const blocks = s.blocks.filter((b) => b.segment === segment.label),
        old = Math.min(...blocks.map((b) => b.start)),
        span = Math.max(...blocks.map((b) => b.start + b.size)) - old;
      const input = await vscode.window.showInputBox({
        title: "Destination alignment in bytes",
        value: "256",
      });
      if (!input) return;
      const choices = placements(mem.gaps, span, Number(input));
      if (!choices.length) throw Error("No suitable free range");
      const selected = await vscode.window.showQuickPick(
        choices.map((c) => ({
          label: hex(c.start) + "–" + hex(c.end),
          description: c.padding + " B alignment gap · " + c.remaining + " B left",
          c,
        })),
        { title: "Available ranges including banked RAM" },
      );
      if (!selected) return;
      const delta = selected.c.start - old;
      panel(context, "Relocation preview", {
        title: segment.label,
        summary: "Address preview only · verify banking, pointers and branches before editing source",
        info: blocks
          .map((b) => hex(b.start) + " → " + hex(b.start + delta) + "  " + b.size + " B " + b.name)
          .concat(relocation(s.emissions, old, span, delta))
          .join("\n"),
      });
    }),
  );
  if (vscode.debug.onDidChangeActiveDebugSession)
    context.subscriptions.push(vscode.debug.onDidChangeActiveDebugSession(refresh));
  return refresh;
}
