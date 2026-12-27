export type ModifierFn = (
  bytes: Uint8Array,
  args: string[],
  startAddr: number,
) => Uint8Array;

/** Which source lines emitted which bytes of an output. */
export interface DropkickLineTable {
  files: string[];
  /** Three numbers per macro call: index in `files`, line, and 1 + the call around it (0: none). */
  calls: Uint32Array;
  /**
   * Five numbers per entry: address, length, index in `files`, 1-based line, and 1 + the index in
   * `calls` of the call that the line is in (0: none).
   */
  data: Uint32Array;
}

export interface DropkickDiagnostic {
  severity: "error" | "warning";
  line: number;
  column: number;
  code: string;
  message: string;
  file: string;
}

export interface AnalysisImport {
  path: string;
  source: boolean;
  line: number;
  startCol: number;
  endCol: number;
}

interface AnalysisSymbol {
  path: string[];
  name: string;
  kind: string;
  parent: number | null;
  line: number;
  endLine: number;
  startCol: number;
  endCol: number;
  isCodeLabel: boolean;
  detail?: string;
}

interface AnalysisTarget { file: string; index: number }
interface AnalysisQuery { file: string; files: string[]; line: number }

export class DropkickWasm {
  static prepareAnalysis(bytes: Uint8Array): Promise<DropkickWasm>;
  static forAnalysis(bytes: Uint8Array): DropkickWasm;
  analysis(req: { op: "imports"; text: string }): AnalysisImport[];
  analysis(req: { op: "update"; file: string; text: string }): AnalysisDocument;
  analysis(req: { op: "remove"; file: string }): void;
  analysis(req: AnalysisQuery & ({ op: "resolve"; name: string } | { op: "at"; column: number })): AnalysisTarget | null;
  analysis(req: AnalysisTarget & { op: "references"; files: string[]; include: boolean }): {
    file: string; line: number; startCol: number; endCol: number;
  }[];
  static instantiate(wasmBytes: Uint8Array | ArrayBuffer): Promise<DropkickWasm>;
  registerModifier(name: string, fn: ModifierFn): void;
  registerWasmPlugin(wasmBytes: Uint8Array | ArrayBuffer, explicitName?: string | null): string;
  clearFiles(): void;
  analysis(req: object): unknown;
  clearOptions(): void;
  setSeed(seed: number | bigint): void;
  collectTests(enabled?: boolean): void;
  setStrictKickass(enabled?: boolean): void;
  addCmdLineVar(key: string, value: string): void;
  enableListing(enabled?: boolean): void;
  lastSnapshot(): AssemblySnapshot | null;
  lastListing(): Instruction[];
  lastDiagnostics(): DropkickDiagnostic[];
  lastWarnings(): string;
  addDefine(name: string): void;
  addLibDir(dir: string): void;
  addFile(path: string, content: string | Uint8Array | ArrayBuffer): void;
  lastSymbols(): string;
  /** Named outputs, including disk images and script files; empty if the last `assemble()` failed. */
  lastFiles(): Array<{ name: string; bytes: Uint8Array }>;
  /** The lines of the default output, or of `lastFiles()[fileIndex]`. */
  lastLines(fileIndex?: number): DropkickLineTable;
  /** The files that the last `assemble()` looked for, also if it failed. */
  lastLookups(): { found: string[]; missing: string[] };
  /** `.print` output, also if the last `assemble()` failed. */
  lastLog(): string;
  assemble(entryPath: string): Uint8Array;
}

export interface AnalysisDocument {
    file: string;
    symbols: AnalysisSymbol[];
    imports: AnalysisImport[];
    lineScopes: string[][];
    issues: { line: number; character: number; message: string }[];
  }

export interface Origin { file: string; line: number }
export interface AssemblySnapshot {
  emitsDefault?: boolean;
  logLineCounts?: number[];
  checks: Array<Origin & {name:string;passed:boolean;message:string}>;
  definitions: Record<string, Origin & { column: number }>;
  listing: Instruction[];
  emissions: Array<Instruction & { call: number }>;
  blocks: Array<Origin & { bytes: string; segment: string; name: string; start: number; size: number; virtual: boolean }>;
  source: Array<Origin & { text: string }>;
  truncated: boolean;
}
export interface Instruction {
  cpu: string;
  file: string;
  line: number;
  address: string;
  bytes: string;
  mnemonic: string;
  mode: string | null;
  cycles: string | null;
  count: number;
}
