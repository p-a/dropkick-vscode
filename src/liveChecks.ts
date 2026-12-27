import * as fs from "node:fs/promises";
import { Dependencies } from "./dependencies";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  DropkickConfig,
  getDropkickConfig,
  getWorkspaceRoot,
  resolveEntryFile,
  resolveLibDirs,
} from "./config";
import { normalizePosixPath, ParsedDiagnostic, softenExecPluginErrors } from "./diagnosticsParser";
import { findImportingProgram } from "./importers";
import { DropkickSymbolRegistry } from "./languageFeatures";
import { DropkickWasmHost, WasmAssembleResult } from "./wasmHost";

const MAX_WORKSPACE_SOURCES = 2000;
/** How long to rely on a search through the whole workspace */
const SEARCH_LIFETIME_MS = 30_000;

/** The check of one file: a program, or a file that belongs to one. */
interface Check {
  /** What to check again if the settings change */
  uri?: vscode.Uri;
  timer?: ReturnType<typeof setTimeout>;
  running?: AbortController;
  diagnostics: ParsedDiagnostic[];
  /** The files that the program uses */
  files: Set<string>;
  assets?: Map<string, vscode.FileSystemWatcher>;
}

function toSeverity(severity: ParsedDiagnostic["severity"]): vscode.DiagnosticSeverity {
  switch (severity) {
    case "warning":
      return vscode.DiagnosticSeverity.Warning;
    case "info":
      return vscode.DiagnosticSeverity.Information;
    case "error":
    default:
      return vscode.DiagnosticSeverity.Error;
  }
}

export function toDiagnostic({
  file,
  line,
  col,
  message,
  severity,
  code,
}: ParsedDiagnostic, diskLine?:string): vscode.Diagnostic {
  const zeroLine = Math.max(0, line - 1);
  const doc = vscode.workspace.textDocuments.find(
    (d) => normalizePosixPath(d.uri.fsPath) === normalizePosixPath(file),
  );
  const chars = doc && zeroLine < doc.lineCount ? Array.from(doc.lineAt(zeroLine).text) : diskLine===undefined?undefined:Array.from(diskLine);
  const offset = Math.max(0, col - 1);
  const zeroCol = chars ? chars.slice(0, offset).join("").length : offset;
  const range = new vscode.Range(zeroLine, zeroCol, zeroLine, zeroCol + (chars?.[offset]?.length ?? 1));
  const diagnostic = new vscode.Diagnostic(range, message, toSeverity(severity));
  diagnostic.source = "dropkick";
  if (code) diagnostic.code = code;
  return diagnostic;
}

const isDropkickFile = (doc: vscode.TextDocument): boolean =>
  doc.languageId === "dropkick" && doc.uri.scheme === "file";

/**
 * Assembles while the user types, and keeps the Problems panel. Every file has results of its own,
 * so that a check of one doesn't hide the errors of another.
 */
export class LiveChecks implements vscode.Disposable {
  private readonly dependencies = new Dependencies<Check>();
  private readonly checks = new Map<string, Check>();
  private buildDiagnostics: ParsedDiagnostic[] = [];
  private readonly searches = new Map<string, { until: number; program?: string }>();
  private sources: { until: number; root: string | undefined; files: string[] } | undefined;

  constructor(
    private readonly wasmHost: DropkickWasmHost,
    private readonly registry: DropkickSymbolRegistry,
    private readonly collection: vscode.DiagnosticCollection,
    private readonly output: vscode.OutputChannel,
  ) {}

  /** Show what a build reported, until the source changes or something is built again. */
  setBuildDiagnostics(items: ParsedDiagnostic[]): Promise<void> {
    this.buildDiagnostics = items;
    return this.publish();
  }

  onDidOpen(doc: vscode.TextDocument): void {
    this.schedule(doc);
  }

  onDidChange({ document, contentChanges }: vscode.TextDocumentChangeEvent): void {
    if (contentChanges.length && isDropkickFile(document)) {
      this.registry.invalidate(normalizePosixPath(document.uri.fsPath));
    }
    // Saving a file is also reported as a change
    if (isDropkickFile(document) && contentChanges.length > 0 && this.buildDiagnostics.length > 0) {
      this.setBuildDiagnostics([]);
    }
    this.schedule(document);
  }

  onDidClose(doc: vscode.TextDocument): void {
    const key = normalizePosixPath(doc.uri.fsPath);
    const check = this.checks.get(key);
    if (check && !getDropkickConfig(doc.uri).entryFile) {
      this.cancel(check);
      this.dependencies.remove(check);
      check.assets?.forEach((w) => w.dispose());
      this.checks.delete(key);
      void this.publish();
    }
  }

  /** Check `doc` soon, and the other open programs that use it. */
  schedule(doc: vscode.TextDocument): void {
    if (!isDropkickFile(doc)) {
      return;
    }
    const config = getDropkickConfig(doc.uri);
    const file = normalizePosixPath(doc.uri.fsPath);
    const own = this.getCheck(doc.uri, config);
    const related = this.dependencies.affected(file).filter((check) => check !== own);
    [...(own ? [own] : []), ...related].forEach((check) => {
      check.running?.abort();
      clearTimeout(check.timer);
      check.timer = setTimeout(() => void this.run(check.uri), config.diagnosticsDebounceMs);
    });
  }

  // Asset imports may have arbitrary suffixes. Watch only directories with
  // actual dependencies, including missing files which may be created later.
  private watchAssets(check: Check, files: string[]) {
    if (!vscode.workspace.createFileSystemWatcher || !vscode.RelativePattern) return;
    const dirs = new Set(files.filter((f) => !/[.](asm|inc|s|lib|sym)$/.test(f)).map((f) => path.dirname(f)));
    const assets = (check.assets ??= new Map());
    assets.forEach((watcher, dir) => {
      if (!dirs.has(dir)) {
        watcher.dispose();
        assets.delete(dir);
      }
    });
    dirs.forEach((dir) => {
      if (assets.has(dir)) return;
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, "*"));
      const change = (uri: vscode.Uri) => {
        const file = normalizePosixPath(uri.fsPath);
        if (!/[.](asm|inc|s|lib|sym)$/.test(file) && this.dependencies.affected(file).includes(check))
          this.diskChange(uri);
      };
      watcher.onDidChange(change);
      watcher.onDidCreate(change);
      watcher.onDidDelete(change);
      assets.set(dir, watcher);
    });
  }

  diskChange(uri: vscode.Uri): void {
    const file = normalizePosixPath(uri.fsPath);
    this.registry.diskChanged(file);
    this.sources = undefined;
    this.searches.delete(file);
    const affected = this.dependencies.affected(file);
    if (!affected.length) return;
    this.registry.invalidate(file);
    affected.forEach((check) => {
      this.cancel(check);
      check.timer = setTimeout(
        () => void this.run(check.uri),
        getDropkickConfig(check.uri).diagnosticsDebounceMs,
      );
    });
  }

  /** Forget all results and check again, because the settings changed. */
  restart(): void {
    this.registry.invalidate();
    const uris = new Map(Array.from(this.checks.values(), ({ uri }) => [uri?.fsPath, uri] as const));
    this.reset();
    const active = vscode.window.activeTextEditor?.document;
    if (active && isDropkickFile(active)) {
      uris.set(active.uri.fsPath, active.uri);
    }
    if (uris.size === 0) {
      uris.set(undefined, undefined); // `dropkick.entryFile` also works without an editor
    }
    uris.forEach((uri) => void this.run(uri));
  }

  dispose(): void {
    this.publication++;
    this.diskLines.clear();
    this.checks.forEach((check) => {
      this.cancel(check);
      check.assets?.forEach((w) => w.dispose());
      this.dependencies.remove(check);
    });
    this.checks.clear();
  }

  private reset(): void {
    this.dispose();
    this.searches.clear();
    void this.publish();
  }

  private cancel(check: Check): void {
    clearTimeout(check.timer);
    check.running?.abort();
  }

  private getCheck(uri: vscode.Uri | undefined, config: DropkickConfig): Check | undefined {
    const entryPath = resolveEntryFile(config, uri);
    if (!entryPath) {
      return undefined;
    }
    const key = normalizePosixPath(entryPath);
    const check = this.checks.get(key) ?? { diagnostics: [], files: new Set<string>() };
    check.uri = uri;
    this.checks.set(key, check);
    return check;
  }

  async run(uri?: vscode.Uri): Promise<void> {
    const config = getDropkickConfig(uri);
    if (!config.diagnosticsEnabled) {
      this.reset();
      return;
    }
    const entryPath = resolveEntryFile(config, uri);
    const check = this.getCheck(uri, config);
    if (!entryPath || !check) {
      return;
    }

    this.cancel(check);
    const running = new AbortController();
    check.running = running;
    try {
      const result = await this.assemble(entryPath, config, running.signal);
      if (running.signal.aborted) {
        return;
      }
      check.diagnostics = softenExecPluginErrors(result.diagnostics, result.execPlugins);
      check.files = new Set([normalizePosixPath(entryPath), ...result.loadedFiles]);
      const inputs = [...check.files, ...(result.missingFiles ?? [])];
      this.dependencies.replace(check, inputs);
      this.watchAssets(check, inputs);
      this.registry.update({
        session: result.session,
        entryPath: result.entryPath,
        files: result.loadedFiles,
        snapshot:
          result.snapshot && result.lineTable ? { ...result.snapshot, lines: result.lineTable() } : undefined,
        symbols: result.ok ? result.parsedSym.flat : undefined,
      });
      await this.publish();
    } catch (err) {
      if (!running.signal.aborted) {
        const reason = err instanceof Error ? err.message : String(err);
        this.output.appendLine(`[dropkick wasm] Live diagnostics error: ${reason}`);
      }
    }
  }

  /** Assemble a file, or the program that it belongs to if it doesn't work on its own. */
  private async assemble(
    entryPath: string,
    config: DropkickConfig,
    signal: AbortSignal,
  ): Promise<WasmAssembleResult> {
    const root = getWorkspaceRoot(vscode.Uri.file(entryPath));
    const result = await this.wasmHost.assemble(entryPath, config, root, signal);
    if (result.ok || config.entryFile) {
      return result;
    }

    const file = normalizePosixPath(entryPath);
    const assembleWhole = async (program: string | undefined): Promise<WasmAssembleResult | undefined> => {
      const whole = program && (await this.wasmHost.assemble(program, config, root, signal));
      // An import can also be switched off, by `#if` for example
      return whole && whole.loadedFiles.includes(file) ? whole : undefined;
    };

    const libDirs = resolveLibDirs(config, root);
    const near = await assembleWhole(await findImportingProgram(entryPath, root, libDirs));
    if (near) {
      return near;
    }
    let search = this.searches.get(file);
    if (!search || search.until < Date.now()) {
      const sources = await this.findSources(root);
      const program = await findImportingProgram(entryPath, root, libDirs, sources);
      search = { until: Date.now() + SEARCH_LIFETIME_MS, program };
      this.searches.set(file, search);
    }
    return (await assembleWhole(search.program)) ?? result;
  }

  private async findSources(root: string | undefined): Promise<string[]> {
    if (!this.sources || this.sources.until < Date.now() || this.sources.root !== root) {
      const uris = root
        ? await vscode.workspace.findFiles(
            new vscode.RelativePattern(root, "**/*.{asm,s,lib,inc}"),
            "**/node_modules/**",
            MAX_WORKSPACE_SOURCES,
          )
        : [];
      const files = uris.map(({ fsPath }) => path.normalize(fsPath));
      this.sources = { until: Date.now() + SEARCH_LIFETIME_MS, root, files };
    }
    return this.sources.files;
  }

  private diskLines = new Map<string, { stamp: string; text: string[] }>();
  private publication = 0;
  private async publish(): Promise<void> {
    const generation=++this.publication;
    const all = [
      ...this.buildDiagnostics,
      ...Array.from(this.checks.values()).flatMap(({ diagnostics }) => diagnostics),
    ];
    const open = new Set(vscode.workspace.textDocuments.map(doc => normalizePosixPath(doc.uri.fsPath)));
    const closed = [...new Set(all.filter(d => d.col > 0 && path.isAbsolute(d.file) &&
      !open.has(normalizePosixPath(d.file))).map(d => d.file))];
    const lines = new Map<string, { stamp: string; text: string[] }>();
    // Keep diagnostic enrichment bounded even for a large import graph.
    let budget = 16 * 1024 * 1024;
    for (const file of closed) {
      if (generation !== this.publication) return;
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > Math.min(budget, 4 * 1024 * 1024)) continue;
        budget -= stat.size;
        const stamp = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
        const cached = this.diskLines.get(file);
        lines.set(file, cached?.stamp === stamp ? cached : {
          stamp, text: (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "").split(/\r?\n/),
        });
      } catch { /* Missing inputs still get a diagnostic. */ }
    }
    if (generation !== this.publication) return;
    this.diskLines = lines;
    this.render(all);
  }
  private render(all: ParsedDiagnostic[]) {
    const byFile = new Map<string, Map<string, vscode.Diagnostic>>();
    all.forEach((item) => {
      const inFile = byFile.get(item.file) ?? new Map<string, vscode.Diagnostic>();
      // A build and several checks can find the same problem
      inFile.set(`${item.line}:${item.col}:${item.message}`, toDiagnostic(item, this.diskLines.get(item.file)?.text[item.line - 1]));
      byFile.set(item.file, inFile);
    });
    this.collection.clear();
    byFile.forEach((inFile, file) => {
      this.collection.set(vscode.Uri.file(file), Array.from(inFile.values()));
    });
  }
}
