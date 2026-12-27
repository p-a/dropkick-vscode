import { readFileSync } from "node:fs";
import * as path from "node:path";
import { AnalysisDocument, AnalysisImport, DropkickWasm } from "../vendor/dropkick.mjs";
import { normalizePosixPath } from "./diagnosticsParser";

export type SymbolDeclKind =
  | "label"
  | "const"
  | "var"
  | "macro"
  | "function"
  | "pseudocommand"
  | "struct"
  | "enum"
  | "namespace"
  | "segment"
  | "multilabel";

export interface SymbolDeclaration {
  name: string;
  /** With the names of the scopes around it. Scopes without a name are left out. */
  fullName: string;
  /** The scopes around it and its own name. Scopes without a name have an id instead. */
  path: string[];
  /** In a scope without a name, such as `{ }`, a loop or a macro. Nothing outside can see it. */
  isLocal: boolean;
  kind: SymbolDeclKind;
  file: string;
  /** 0-based line number */
  line: number;
  /** 0-based inclusive start column */
  startCol: number;
  /** 0-based exclusive end column */
  endCol: number;
  /** 0-based inclusive end line of enclosing block (if scoped) */
  endLine: number;
  /** `name:` at the start of a line, so not an operand label or a `.label` constant */
  isCodeLabel?: boolean;
  detail?: string;
  address?: number;
  children: SymbolDeclaration[];
}

export interface FileReference {
  path: string;
  source: boolean;
  line: number;
  startCol: number;
  endCol: number;
}

export interface DocumentIndex {
  file: string;
  roots: SymbolDeclaration[];
  flat: SymbolDeclaration[];
  references: FileReference[];
  /** Scope path active at each 0-based line, as in the `path` of a declaration */
  lineScopes: string[][];
}

let engine: DropkickWasm | undefined;
export async function prepareAnalysis(root:string){
  const bytes=await import("node:fs/promises").then(fs=>fs.readFile(path.join(root,"vendor/dropkick_wasm.wasm")));
  engine??=await DropkickWasm.prepareAnalysis(bytes);
}
export function analysis(): DropkickWasm {
  // The extension runs from dist/. The ESM test bundles run from the project root.
  const root = typeof __dirname === "string" ? path.dirname(__dirname) : process.cwd();
  return engine ??= DropkickWasm.forAnalysis(readFileSync(path.join(root, "vendor/dropkick_wasm.wasm")));
}

function imports(text: string): AnalysisImport[] {
  return analysis().analysis({ op: "imports", text });
}

export function extractImportedFiles(text: string): string[] {
  return [...new Set(imports(text).map((ref) => ref.path))];
}

export function extractSourceImports(text: string): string[] {
  return [...new Set(findSourceImports(text).map((ref) => ref.path))];
}

export function findSourceImports(text: string): FileReference[] {
  return imports(text).filter((ref) => ref.source);
}

// Debugger snapshots can differ from unsaved editor buffers. Restore the right
// version before a query if another consumer has changed the guest's snapshot.
const indexed = new Map<string, DocumentIndex>();
const sources = new WeakMap<DocumentIndex, string>();

export function forgetDocument(file: string): void {
  if (indexed.delete(file)) engine?.analysis({ op: "remove", file });
}

export function indexSourceDocument(filePath: string, text: string): DocumentIndex {
  const file = normalizePosixPath(filePath);
  const known = indexed.get(file);
  if (known && sources.get(known) === text) return known;
  const data = analysis().analysis({ op: "update", file, text });
  const doc = documentIndex(data);
  sources.set(doc, text);
  indexed.set(file, doc);
  return doc;
}

export function documentIndex(data: AnalysisDocument): DocumentIndex {
  const { file } = data;
  const flat: SymbolDeclaration[] = data.symbols.map((s) => ({
    ...s,
    file,
    kind: s.kind as SymbolDeclKind,
    fullName: s.path.filter((part) => !part.startsWith("{")).join("."),
    isLocal: s.path.some((part) => part.startsWith("{")),
    children: [],
  }));
  const roots: SymbolDeclaration[] = [];
  data.symbols.forEach(({ parent }, i) => {
    (parent === null ? roots : flat[parent].children).push(flat[i]);
  });
  return { file, roots, flat, references: data.imports, lineScopes: data.lineScopes };
}

function prepare(docs: DocumentIndex[]): string[] {
  return docs.map((doc) => {
    if (indexed.get(doc.file) !== doc) {
      analysis().analysis({ op: "update", file: doc.file, text: sources.get(doc)! });
      indexed.set(doc.file, doc);
    }
    return doc.file;
  });
}

export function resolveSymbolDefinition(
  name: string, currentFile: string, line: number, docs: DocumentIndex[], column?: number,
): SymbolDeclaration | undefined {
  const file = normalizePosixPath(currentFile);
  const files = prepare(docs);
  const target = column === undefined
    ? analysis().analysis({ op: "resolve", file, files, name, line })
    : analysis().analysis({ op: "at", file, files, line, column });
  return target ? docs.find((doc) => doc.file === target.file)?.flat[target.index] : undefined;
}

export function resolveVisibleSymbol(name: string, doc: DocumentIndex, line: number) {
  return resolveSymbolDefinition(name, doc.file, line, [doc]);
}

export function referencesAt(
  docs: DocumentIndex[], file: string, line: number, column: number, include: boolean,
) {
  const files = prepare(docs);
  const target = analysis().analysis({ op: "at", file, files, line, column });
  return target ? analysis().analysis({ op: "references", files, ...target, include }) : [];
}

function formatAddress(addr: number): string {
  if (addr >= 0 && addr <= 0xffff) {
    return `$${addr.toString(16).padStart(4, "0")}`;
  }
  return String(addr);
}

/**
 * Attach resolved numeric addresses from Dropkick `.sym` output onto source symbol declarations.
 */
export function attachResolvedAddresses(
  doc: DocumentIndex,
  symFlat: Map<string, number>,
): void {
  // The `.sym` file has no local labels: they can have many addresses, or none
  doc.flat
    .filter((decl) => !decl.isLocal)
    .forEach((decl) => {
      decl.address = symFlat.get(decl.fullName);
    });
}

export function formatSymbolDetail(decl: SymbolDeclaration): string {
  const parts: string[] = [];
  if (decl.address !== undefined) {
    parts.push(formatAddress(decl.address));
  }
  if (decl.detail) {
    parts.push(decl.detail);
  }
  return parts.join(" · ");
}
