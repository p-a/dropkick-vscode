import { affected, summarize, Summary } from "./feedback";
import { replay } from "./fixtures";
import { needsExecution } from "./executionTest";
import { project, TestReport, executionKey } from "./projectSession";
import { changed } from "./dashboard";
import { cancellation } from "./jobs";
import * as vscode from "vscode";
import * as path from "node:path";
import { getDropkickConfig, testVicePath } from "./config";
import type { DropkickWasmHost } from "./wasmHost";
import { discover as projectSuites, Suite } from "./projectModel";
import { collect } from "./assemblyTests";

export function registerTests(context: vscode.ExtensionContext, host: DropkickWasmHost) {
  if (!("tests" in vscode)) return;
  const controller = vscode.tests.createTestController("dropkick", "Dropkick");
  const covered = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: "rgba(78,180,136,0.12)",
  });
  context.subscriptions.push(controller, covered);
  const deps = new Map<string, Set<string>>();
  const notes = vscode.window.createTextEditorDecorationType({
    after: { margin: "0 0 0 2em", color: "rgba(126,161,188,0.95)" },
  });
  type RecordRun = { key: string; time: number; rows: Summary[] };
  const history = context.workspaceState?.get<RecordRun[]>("dropkick.results", []) ?? [];
  context.subscriptions.push(
    notes,
    vscode.commands.registerCommand("dropkick.testHistory", async () => {
      const pick = await vscode.window.showQuickPick(
        history.flatMap((run) =>
          run.rows.map((row) => ({
            row,
            label: row.name + " · " + row.label,
            description:
              new Date(run.time).toLocaleString() + " · " + JSON.parse(run.key).slice(0, 3).join(" "),
          })),
        ),
        { placeHolder: "Recent test results · select to open source" },
      );
      if (pick)
        await vscode.window.showTextDocument(vscode.Uri.file(pick.row.file), {
          selection: new vscode.Range(pick.row.line, 0, pick.row.line, 0),
        });
    }),
  );
  const suites = new Map<string, Suite>();
  async function discover() {
    const next = new Map<string, Suite>();
    const items: vscode.TestItem[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const root = folder.uri.fsPath;
      const config = getDropkickConfig(folder.uri);
      for (const model of await projectSuites(root, config)) {
        const file = model.entry;
        const suite =
          controller.items.get(file) ??
          controller.createTestItem(
            file,
            folder.name + " / " + path.relative(root, file),
            vscode.Uri.file(file),
          );
        suite.canResolveChildren = true;
        next.set(file, model);
        items.push(suite);
      }
    }
    for (const entry of deps.keys()) if (!next.has(entry)) deps.delete(entry);
    suites.clear();
    next.forEach((v, k) => suites.set(k, v));
    controller.items.replace(items);
  }
  async function load(parent: vscode.TestItem, signal?: AbortSignal) {
    const suite = suites.get(parent.id);
    if (!suite) return;
    parent.busy = true;
    try {
      const result = await collect(host, { ...suite, config: getDropkickConfig(parent.uri) }, signal);
      if (signal?.aborted) return;
      deps.set(
        parent.id,
        new Set(
          [...result.assembly.loadedFiles, ...(result.assembly.missingFiles ?? [])].map((f) =>
            path.normalize(f),
          ),
        ),
      );
      const children = result.cases.map((item) => {
        const child = controller.createTestItem(item.id, item.name, vscode.Uri.file(item.file));
        child.range = new vscode.Range(item.line, item.column ?? 0, item.line, item.column ?? 0);
        return child;
      });
      parent.children.replace(children);
      parent.error = undefined;
      return { result, children };
    } catch (e) {
      if (!signal?.aborted) parent.error = String(e);
      return;
    } finally {
      parent.busy = false;
    }
  }
  controller.resolveHandler = async (item) => {
    if (item) await load(item);
    else await discover();
  };
  controller.refreshHandler = async () => {
    await discover();
  };
  const details = new WeakMap<vscode.FileCoverage, vscode.StatementCoverage[]>();
  let auto: vscode.CancellationTokenSource | undefined;
  let delay: NodeJS.Timeout | undefined;
  const saves = new Set<string>();
  function stop() {
    clearTimeout(delay);
    auto?.cancel();
    auto?.dispose();
    auto = undefined;
  }
  const execute = async (
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    continuous = false,
  ) => {
    if (!continuous) {
      stop();
      saves.clear();
    }
    const annotations: Summary[] = [];
    const statements = new Map<string, Map<number, number>>();
    const job = cancellation(token);
    const hits = new Map<string, Set<number>>();
    const pending: TestReport[] = [];
    const run = controller.createTestRun(request);
    try {
      if (!suites.size) await discover();
      for (const key of [...suites.keys()]) {
        const parent = controller.items.get(key);
        if (!parent || token.isCancellationRequested || request.exclude?.includes(parent)) continue;
        const all = !request.include || request.include.some((i) => i.id === parent.id);
        const subset = request.include?.filter((i) => i.parent?.id === parent.id) ?? [];
        const excluded = new Set(request.exclude?.filter((i) => i.parent === parent).map((i) => i.id));
        if (!all && !subset.length) continue;
        const cfg = getDropkickConfig(parent.uri);
        const current = project(key, cfg.profile, cfg.buildTarget);
        const debugging = !!request.profile && request.profile.kind === vscode.TestRunProfileKind.Debug;
        const previousReport = current.tests;
        const previousFailures = current.failures;
        const stats = beginReport(current, debugging);
        if (!debugging) {
          pending.push(stats);
          changed.fire();
        }
        const loaded = await load(parent, job.signal);
        if (job.signal.aborted) return;
        if (!loaded) {
          stats.state = "Error";
          stats.failed++;
          run.errored(parent, new vscode.TestMessage(String(parent.error)));
          continue;
        }
        const { children, result } = loaded;
        if (debugging) {
          const candidates = children.filter(
            (c) =>
              (all || subset.some((item) => item.id === c.id)) &&
              !excluded.has(c.id) &&
              result.execution.has(c.id),
          );
          const pick =
            candidates.length === 1
              ? candidates[0]
              : (
                  await vscode.window.showQuickPick(
                    candidates.map((child) => ({ label: child.label, child })),
                    { title: "Debug one execution test" },
                  )
                )?.child;
          stats.state = "Selected";
          if (!pick || !result.assembly.prg) {
            run.skipped(parent);
            continue;
          }
          if (!vscode.workspace.isTrusted) throw Error("Trust the project to start VICE");
          const state = replay(
            result.execution.get(pick.id)!,
            result.assembly.parsedSym.flat,
            result.assembly.prg,
          );
          if (!job.signal.aborted)
            await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(parent.uri!), {
              type: "dropkick-vice",
              name: "Debug " + pick.label,
              request: "launch",
              program: key,
              dropkickTest: state,
            });
          run.skipped(pick);
          return;
        }
        const failure = result.cases.some((x) => x.name === "Assembly" && !x.passed);
        if (!children.length) {
          stats.state = "Selected";
          run.skipped(parent);
          continue;
        }
        const rows: Summary[] = [];
        const env = executionKey({ ...cfg, vicePath: testVicePath(parent.uri) ?? "" });
        const keyHistory = JSON.stringify([parent.id, cfg.profile, cfg.buildTarget, env]);
        const previous = new Map(
          history
            .filter((h) => h.key === keyHistory)
            .reverse()
            .flatMap((h) => h.rows.map((r) => [r.id, r] as const)),
        );
        let skipped = false;
        stats.revision = result.assembly.session?.id;
        for (const [index, child] of children.entries()) {
          if (token.isCancellationRequested) return;
          if ((!all && !failure && !subset.some((i) => i.id === child.id)) || excluded.has(child.id))
            continue;
          const vice = testVicePath(parent.uri);
          const test = result.execution.get(child.id);
          if (
            continuous &&
            test &&
            test.backend !== "headless" &&
            needsExecution(test) &&
            !vscode.workspace.getConfiguration("dropkick", parent.uri).get("tests.viceOnSave", false)
          ) {
            run.skipped(child);
            skipped = true;
            continue;
          }
          if (test && test.backend !== "headless" && needsExecution(test))
            stats.execution = executionKey({ ...cfg, vicePath: vice ?? "" });
          run.started(child);
          const outcome = await result.run(
            result.cases[index],
            vice,
            job.signal,
            false,
            request.profile?.kind === vscode.TestRunProfileKind.Coverage,
          );
          if (job.signal.aborted) {
            run.skipped(child);
            return;
          }
          for (const st of outcome.statements ?? []) {
            const file = statements.get(st.file) ?? new Map<number, number>();
            file.set(st.line, (file.get(st.line) ?? 0) + st.hits);
            statements.set(st.file, file);
          }
          rows.push(summarize(outcome, previous.get(outcome.id)));
          if (outcome.passed) stats.passed++;
          else {
            stats.failed++;
            if (current.tests === stats)
              current.failures.push({
                file: outcome.file,
                line: outcome.line,
                message: outcome.name + " · " + outcome.message,
              });
          }
          if (/regression|exceeds/.test(outcome.message))
            stats.regressions.push(outcome.name + " · " + outcome.message);
          for (const h of outcome.coverage ?? []) stats.lines.add(h.file + ":" + h.line);
          changed.fire();
          for (const hit of outcome.coverage ?? []) {
            const lines = hits.get(hit.file) ?? new Set<number>();
            lines.add(hit.line);
            hits.set(hit.file, lines);
          }
          if (outcome.passed) run.passed(child);
          else {
            const message = new vscode.TestMessage(outcome.message);
            message.location = new vscode.Location(child.uri!, child.range!);
            run.failed(child, message);
          }
        }
        if (rows.length && current.tests === stats) {
          annotations.push(...rows);
          history.unshift({ key: keyHistory, time: Date.now(), rows: rows.slice(0, 500) });
          history.splice(10);
          await context.workspaceState?.update("dropkick.results", history);
        }
        if (skipped && !rows.length && current.tests === stats) {
          current.tests = previousReport;
          current.failures = previousFailures;
        }
        stats.state = all && !skipped && !excluded.size ? "Full" : "Selected";
      }
    } finally {
      for (const stats of pending)
        if (stats.state === "Running") stats.state = job.signal.aborted ? "Cancelled" : "Error";
      if (run.addCoverage && !job.signal.aborted)
        for (const [file, counts] of statements) {
          const rows = Array.from(
            counts,
            ([line, hits]) => new vscode.StatementCoverage(hits, new vscode.Position(line, 0)),
          );
          const summary = vscode.FileCoverage.fromDetails(vscode.Uri.file(file), rows);
          details.set(summary, rows);
          run.addCoverage(summary);
        }
      job.dispose();
      run.end();
      changed.fire();
      for (const editor of vscode.window.visibleTextEditors ?? []) {
        if (!editor.document.isDirty && !job.signal.aborted)
          editor.setDecorations(
            notes,
            annotations
              .filter(
                (r) =>
                  r.file === editor.document.uri.fsPath && r.line >= 0 && r.line < editor.document.lineCount,
              )
              .map((r) => ({
                range: editor.document.lineAt(r.line).range,
                renderOptions: { after: { contentText: r.name + " · " + r.label } },
              })),
          );
        const lines = hits.get(editor.document.uri.fsPath) ?? [];
        editor.setDecorations(
          covered,
          [...lines]
            .filter((line) => line >= 0 && line < editor.document.lineCount)
            .map((line) => editor.document.lineAt(line).range),
        );
      }
    }
  };
  for (const kind of [
    vscode.TestRunProfileKind.Run,
    vscode.TestRunProfileKind.Coverage,
    vscode.TestRunProfileKind.Debug,
  ]) {
    if (kind === undefined) continue;
    const profile = controller.createRunProfile(
      kind === vscode.TestRunProfileKind.Run
        ? "Run Dropkick"
        : kind === vscode.TestRunProfileKind.Debug
          ? "Debug in VICE"
          : "Dropkick Coverage",
      kind,
      execute,
      true,
    );
    if (profile) profile.loadDetailedCoverage = async (_, file) => details.get(file) ?? [];
  }
  context.subscriptions.push(
    { dispose: stop },
    vscode.workspace.onDidChangeTextDocument(({ document }) => {
      for (const editor of vscode.window.visibleTextEditors ?? []) {
        if (editor.document === document) {
          editor.setDecorations(notes, []);
          editor.setDecorations(covered, []);
        }
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (
        !vscode.workspace.isTrusted ||
        doc.uri.scheme !== "file" ||
        !vscode.workspace.getConfiguration("dropkick", doc.uri).get("tests.onSave", false)
      )
        return;
      stop();
      saves.add(doc.uri.fsPath);
      delay = setTimeout(async () => {
        const active = (auto = new vscode.CancellationTokenSource());
        try {
          await discover();
          if (active.token.isCancellationRequested) return;
          const files = [...saves];
          const items = [...suites]
            .filter(
              ([entry, s]) =>
                affected(entry, s.root, deps.get(entry), files) &&
                vscode.workspace
                  .getConfiguration("dropkick", vscode.Uri.file(entry))
                  .get("tests.onSave", false),
            )
            .map(([key]) => controller.items.get(key)!);
          if (items.length) await execute(new vscode.TestRunRequest(items), active.token, true);
          if (auto === active) saves.clear();
        } catch (e) {
          if (auto === active) void vscode.window.showErrorMessage(String(e));
        }
      }, 450);
    }),
  );
  const watcher = vscode.workspace.createFileSystemWatcher(
    "**/{dropkick.json,dropkick.studio.json,dropkick.tests.json,dropkick.baselines.json,*.asm,*.inc}",
  );
  let timer: NodeJS.Timeout | undefined;
  const refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void discover(), 300);
  };
  if (vscode.workspace.onDidChangeWorkspaceFolders)
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(refresh));
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(refresh),
    watcher.onDidChange((uri) => {
      if (uri && /dropkick\.(tests|baselines|studio)\.json$/.test(uri.fsPath)) {
        for (const [key, model] of suites)
          if (model.root === path.dirname(uri.fsPath)) {
            const cfg = getDropkickConfig(vscode.Uri.file(key));
            const stats = project(key, cfg.profile, cfg.buildTarget).tests;
            if (stats) stats.revision = undefined;
          }
        changed.fire();
      }
      refresh();
    }),
    watcher.onDidDelete(refresh),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dropkick")) {
        deps.clear();
        refresh();
      }
    }),
    { dispose: () => clearTimeout(timer) },
  );
  return controller;
}

/** Debug launches don't run assertions. Keep the last published report intact. */
function beginReport(current: ReturnType<typeof project>, debugging: boolean): TestReport {
  const stats: TestReport = { state: "Running", passed: 0, failed: 0, lines: new Set(), regressions: [] };
  if (!debugging) {
    current.tests = stats;
    current.failures = [];
  }
  return stats;
}
