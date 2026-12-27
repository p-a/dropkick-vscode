import { layout } from "./memoryMap";
import type { AssemblySnapshot, DropkickLineTable, Instruction, AnalysisDocument } from "../vendor/dropkick.mjs";
import type { EditorRequest } from "./languageClient";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getDropkickConfig, getWorkspaceRoot, resolveLibDirs } from "./config";
import { normalizePosixPath } from "./diagnosticsParser";
import {
  attachResolvedAddresses,
  DocumentIndex,
  formatSymbolDetail,
  documentIndex,
  SymbolDeclaration,
  SymbolDeclKind,
} from "./symbolIndex";

function toVscodeSymbolKind(kind: SymbolDeclKind): vscode.SymbolKind {
  switch (kind) {
    case "namespace":
      return vscode.SymbolKind.Namespace;
    case "macro":
    case "pseudocommand":
      return vscode.SymbolKind.Method;
    case "function":
      return vscode.SymbolKind.Function;
    case "struct":
      return vscode.SymbolKind.Struct;
    case "enum":
      return vscode.SymbolKind.EnumMember;
    case "const":
      return vscode.SymbolKind.Constant;
    case "var":
      return vscode.SymbolKind.Variable;
    case "segment":
      return vscode.SymbolKind.Module;
    case "multilabel":
    case "label":
    default:
      return vscode.SymbolKind.Key;
  }
}

function toDocumentSymbol(
  decl: SymbolDeclaration,
  doc: vscode.TextDocument,
): vscode.DocumentSymbol {
  const startLine = Math.min(decl.line, Math.max(0, doc.lineCount - 1));
  const endLine = Math.min(Math.max(decl.endLine, startLine), Math.max(0, doc.lineCount - 1));
  const lineLen = doc.lineAt(startLine).text.length;
  const startCol = Math.min(decl.startCol, lineLen);
  const endCol = Math.min(Math.max(decl.endCol, startCol), lineLen);
  const endLineLen = doc.lineAt(endLine).text.length;

  const selectionRange = new vscode.Range(startLine, startCol, startLine, endCol);
  const fullRange = new vscode.Range(startLine, startCol, endLine, endLineLen);

  const sym = new vscode.DocumentSymbol(
    decl.name,
    formatSymbolDetail(decl),
    toVscodeSymbolKind(decl.kind),
    fullRange,
    selectionRange,
  );
  sym.children = decl.children.map((child) => toDocumentSymbol(child, doc));
  return sym;
}

const SOURCE_EXTENSIONS = new Set([".asm", ".s", ".lib", ".sym", ".inc"]);

/** What is known about the program that the user works on. */
export interface AssembledProgram {
  session?:import("./buildSession").BuildSession;
  entryPath: string;
  /** The files that it uses */
  files: string[];
  /** Addresses by full name. Unset if it could not be assembled. */
  symbols?: Map<string, number>;
  previousUsed?: number;
  previousBlocks?: AssemblySnapshot["blocks"];
  snapshot?: AssemblySnapshot & { lines: DropkickLineTable };
}

export class DropkickSymbolRegistry {
  private buffers = new Map<string, { text: string; doc: Promise<DocumentIndex> }>();
  constructor(readonly request: EditorRequest) {}

  private index(file: string, text: string): Promise<DocumentIndex> {
    const old = this.buffers.get(file);
    if (old?.text === text) return old.doc;
    const doc = this.request<AnalysisDocument>({ op: "update", file, text }).then(documentIndex);
    this.buffers.set(file, { text, doc });
    void doc.catch(()=>{if(this.buffers.get(file)?.doc===doc)this.buffers.delete(file);});
    return doc;
  }

  async query<T>(document: vscode.TextDocument, method: string, params: object): Promise<T> {
    const docs = await this.indexProjectDocuments(document);
    const files = docs.map((doc) => doc.file);
    const config = getDropkickConfig(document.uri);
    const program = this.program(files[0]);
    const entry = program?.entryPath ?? docs.find((doc) => doc.references.some((ref) =>
      ref.source && normalizePosixPath(path.resolve(path.dirname(doc.file), ref.path)) === files[0]))?.file;
    const labels = method === "completion" && program?.snapshot ? Array.from(program.symbols?.keys() ?? []) : undefined;
    params = { ...params, entry, labels, libDirs: resolveLibDirs(config, getWorkspaceRoot(document.uri)) };
    if (method === "hover" && "position" in params) {
      const { line, character } = params.position as vscode.Position;
      const match = await this.request<{ file: string; index: number } | null>({
        op: "at", file: files[0], files, line, column: character,
      });
      const address = match && docs.find((doc) => doc.file === match.file)?.flat[match.index]?.address;
      const word = document.getWordRangeAtPosition(new vscode.Position(line, character), SYMBOL_WORD_RE);
      const assembled = word && program?.snapshot && program.symbols?.get(document.getText(word));
      params = { ...params, address: match ? address : assembled };
    }
    return this.request<T>({ op: "query", method: "textDocument/" + method, file: files[0], files,
      params: { ...params, defines: config.defines, strict: config.strictKickass },
    });
  }

  private readonly changes = new vscode.EventEmitter<void>();
  readonly onListing = this.changes.event;

  instructions(doc: vscode.TextDocument): Instruction[] {
    const file = normalizePosixPath(doc.uri.fsPath);
    return this.program(file)?.snapshot?.listing.filter((row) => row.file === file) ?? [];
  }

  invalidate(file?: string): void {
    this.programs.forEach((program) => {
      if (!file || program.files.includes(file)) {
        this.programs.set(program.entryPath,{...program,snapshot:undefined,session:undefined,symbols:file?program.symbols:undefined});
      }
    });
    this.changes.fire();
  }

  dispose(): void { this.changes.dispose(); }

  private usage = new Map<string, AssemblySnapshot["blocks"]>();
  private programs = new Map<string, AssembledProgram>();
  diskChanged(file: string): void {
    this.disk.delete(file);
  }

  private disk = new Map<string, { stamp: string; doc: DocumentIndex }>();

  update(program: AssembledProgram): void {
    const symbols = program.symbols ?? this.programs.get(program.entryPath)?.symbols;
    const previousBlocks = this.usage.get(program.entryPath);
    const previousUsed = previousBlocks && layout(previousBlocks).used;
    if (program.snapshot) this.usage.set(program.entryPath,program.snapshot.blocks);
    this.programs.set(program.entryPath, { ...program, symbols, previousUsed, previousBlocks });
    this.changes.fire();
  }

  close(file: string): void {
    this.usage.delete(file);
    this.programs.delete(file);
    this.disk.delete(file);
    if (this.buffers.delete(file)) void this.request({ op: "remove", file }).catch(() => {});
  }

  entry(file:string){return this.programs.get(file)}
  program(file: string): AssembledProgram | undefined {
    return Array.from(this.programs.values()).find((p) => p.entryPath !== file && p.files.includes(file)) ?? this.programs.get(file);
  }

  async indexOpenDocument(doc: vscode.TextDocument): Promise<DocumentIndex> {
    const file = normalizePosixPath(doc.uri.fsPath);
    const indexed = await this.index(file, doc.getText());
    attachResolvedAddresses(indexed, this.program(file)?.symbols ?? new Map());
    return indexed;
  }

  private async fromDisk(file: string): Promise<DocumentIndex | undefined> {
    // Workspace changes evict individual entries. Outside roots keep checking stamps.
    const cached = this.disk.get(file);
    if (cached && typeof vscode.workspace.createFileSystemWatcher === "function" && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))) {
      return cached.doc;
    }
    const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
    if (!stat?.isFile()) return undefined;
    const stamp = [stat.mtimeNs, stat.ctimeNs, stat.size].join("/");
    if (cached?.stamp === stamp) return cached.doc;
    const text = await fs.readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    const doc = await this.index(file, text);
    this.disk.set(file, { stamp, doc });
    return doc;
  }

  /**
   * Index the files that `activeDoc` can use names from, the most relevant ones first: itself, what
   * it imports, then the rest of its program.
   */
  async indexProjectDocuments(activeDoc: vscode.TextDocument): Promise<DocumentIndex[]> {
    const openDocs = new Map(
      vscode.workspace.textDocuments
        .filter((doc) => doc.uri.scheme === "file" && doc.languageId === "dropkick")
        .map((doc) => [normalizePosixPath(doc.uri.fsPath), doc] as const),
    );
    const activeFile = normalizePosixPath(activeDoc.uri.fsPath);
    const found = new Map([[activeFile, await this.indexOpenDocument(activeDoc)]]);

    const program = this.program(activeFile);
    const add = async (file: string): Promise<DocumentIndex | undefined> => {
      const isSource = SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase());
      if (found.has(file) || !isSource) {
        return undefined;
      }
      const open = openDocs.get(file);
      const indexed = open ? await this.index(file, open.getText()) : await this.fromDisk(file);
      if (indexed) {
        attachResolvedAddresses(indexed, program?.symbols ?? new Map());
        found.set(file, indexed);
      }
      return indexed;
    };

    // Include open importers when navigating from a library before the first live build.
    for (const [file, doc] of openDocs) {
      if (file === activeFile) continue;
      const refs = (await this.index(file, doc.getText())).references;
      if (refs.some((ref) => ref.source && getSearchDirs(file, activeDoc.uri).some((dir) =>
        normalizePosixPath(path.resolve(dir, ref.path)) === activeFile))) await add(file);
    }
    const queue = Array.from(found.values());
    for (let i = 0; i < queue.length; i++) {
      const { file, references } = queue[i];
      const dirs = getSearchDirs(file, activeDoc.uri);
      for (const ref of references) {
        if (!ref.source) continue;
        const resolved = await resolveExistingPath(ref.path, dirs);
        const indexed = resolved && (await add(normalizePosixPath(resolved)));
        if (indexed) {
          queue.push(indexed);
        }
      }
    }
    const others = program?.files ?? [];
    for (const file of others) {
      await add(file);
    }
    return Array.from(found.values());
  }
}

/** The folders in which `file` looks for the files that it refers to. */
export function getSearchDirs(file: string, scope: vscode.Uri): string[] {
  const wsRoot = getWorkspaceRoot(scope);
  return [
    path.dirname(file),
    ...(wsRoot ? [wsRoot] : []),
    ...resolveLibDirs(getDropkickConfig(scope), wsRoot),
  ];
}

async function resolveExistingPath(
  rawRef: string,
  searchDirs: string[],
): Promise<string | undefined> {
  if (path.isAbsolute(rawRef)) {
    try {
      await fs.access(rawRef);
      return rawRef;
    } catch {
      return undefined;
    }
  }
  for (const dir of searchDirs) {
    const candidate = path.resolve(dir, rawRef);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        return candidate;
      }
    } catch {
      // Next dir
    }
  }
  return undefined;
}

/** `!loop-`, `!+` or `!loop:`, or else a name such as `irq`, `@irq` or `Raster.irq` */
const SYMBOL_WORD_RE =
  /![A-Za-z0-9_]*[+-]+|![A-Za-z0-9_]*(?=:)|@?[A-Za-z0-9_]+(?:\.[A-Za-z_][A-Za-z0-9_]*)*/;

export class DropkickDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  constructor(private readonly registry: DropkickSymbolRegistry) {}

  async provideDocumentSymbols(document: vscode.TextDocument): Promise<vscode.DocumentSymbol[]> {
    const indexed = await this.registry.indexOpenDocument(document);
    return indexed.roots.map((root) => toDocumentSymbol(root, document));
  }
}

export class DropkickDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly registry: DropkickSymbolRegistry) {}

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Location | undefined> {
    const activeIndex = await this.registry.indexOpenDocument(document);

    // 1. Check if cursor is inside a quoted `#import` / `.import` / `.plugin` / `Load*` path
    const refAtPos = activeIndex.references.find(
      (ref) =>
        ref.line === position.line &&
        position.character >= ref.startCol &&
        position.character <= ref.endCol,
    );
    if (refAtPos) {
      const dirs = getSearchDirs(document.uri.fsPath, document.uri);
      const resolved = await resolveExistingPath(refAtPos.path, dirs);
      if (resolved) {
        return new vscode.Location(vscode.Uri.file(resolved), new vscode.Position(0, 0));
      }
      return undefined;
    }

    // 2. Otherwise resolve identifier / dotted scope / multi-label
    const wordRange = document.getWordRangeAtPosition(position, SYMBOL_WORD_RE);
    if (!wordRange) {
      return undefined;
    }
    const target = await this.registry.query<{ uri: string; range: vscode.Range } | null>(document,
      "definition", { position: { line: position.line, character: position.character } });
    if (target) {
      const { start, end } = target.range;
      return new vscode.Location(vscode.Uri.file(target.uri),
        new vscode.Range(start.line, start.character, end.line, end.character));
    }
    // Generated labels may have no declaration in the original text.
    const program = this.registry.program(normalizePosixPath(document.uri.fsPath));
    const name = document.getText(wordRange).replace(/^@/, "");
    const origin = program?.snapshot?.definitions?.[name];
    if (origin && typeof origin.file === "string") {
      return new vscode.Location(vscode.Uri.file(origin.file), new vscode.Position(origin.line, origin.column));
    }
    const address = program?.symbols?.get(name);
    const emitted = address === undefined ? undefined : program?.snapshot?.emissions.find(
      (row) => parseInt(row.address.slice(1),16) === address);
    return emitted && new vscode.Location(vscode.Uri.file(emitted.file), new vscode.Position(emitted.line, 0));
  }
}

export class DropkickReferenceProvider implements vscode.ReferenceProvider {
  constructor(private readonly registry: DropkickSymbolRegistry) {}

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
  ): Promise<vscode.Location[]> {
    const refs = await this.registry.query<{ uri: string; range: vscode.Range }[] | null>(
      document, "references", { position: { line: position.line, character: position.character }, context },
    );
    return (refs ?? []).map(({ uri, range: { start, end } }) =>
      new vscode.Location(vscode.Uri.file(uri), new vscode.Range(start.line, start.character, end.line, end.character)));
  }
}

export class DropkickHoverProvider implements vscode.HoverProvider {
  constructor(private readonly registry: DropkickSymbolRegistry) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Hover | undefined> {
    const wordRange = document.getWordRangeAtPosition(position, SYMBOL_WORD_RE);
    if (!wordRange) {
      return undefined;
    }
    const response = await this.registry.query<{ contents: { value: string } } | null>(
      document, "hover", {
        position: { line: position.line, character: position.character },
        instruction: this.registry.instructions(document).find((row) => row.line === position.line) ?? null,
      },
    );
    if (!response) return undefined;
    const md = new vscode.MarkdownString();
    md.appendText(response.contents.value);
    return new vscode.Hover(md, wordRange);
  }
}

const ENTRY_CODELENS_RE = /^\s*(?:BasicUpstart2?\s*\(|\*\s*=|\.pc\s*=)/;

/**
 * Adds one-click `Run in VICE | Debug in VICE | Run on U64` CodeLens actions
 * above the primary entry directive (`BasicUpstart2`, `BasicUpstart`, or first `* = $xxxx`).
 */
export class DropkickCodeLensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const config = getDropkickConfig(document.uri);
    if (!config.codeLensEnabled || document.uri.scheme !== "file") {
      return [];
    }
    const ext = path.extname(document.uri.fsPath).toLowerCase();
    if (ext === ".sym" || ext === ".lib") {
      return [];
    }

    const lineCount = Math.min(document.lineCount, 200);
    let anchorLine = -1;
    for (let i = 0; i < lineCount; i += 1) {
      const text = document.lineAt(i).text;
      if (ENTRY_CODELENS_RE.test(text)) {
        anchorLine = i;
        break;
      }
    }
    if (anchorLine < 0) {
      return [];
    }

    const range = new vscode.Range(anchorLine, 0, anchorLine, 0);
    return [
      new vscode.CodeLens(range, {
        title: "$(play) Run in VICE",
        tooltip: "Build and quick-start in VICE (hot-reloads if already open)",
        command: "dropkick.runVice",
        arguments: [document.uri],
      }),
      new vscode.CodeLens(range, {
        title: "$(debug-alt) Debug in VICE",
        tooltip: "Build and start an integrated VICE debugging session",
        command: "dropkick.debugVice",
        arguments: [document.uri],
      }),
      new vscode.CodeLens(range, {
        title: "$(rocket) Run on U64",
        tooltip: "Build and deploy to Ultimate 64",
        command: "dropkick.deployU64",
        arguments: [document.uri],
      }),
    ];
  }
}
