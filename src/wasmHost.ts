import {sessionFor,BuildSession} from "./buildSession";
import {createHash} from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { DropkickLineTable, Instruction, AssemblySnapshot } from "../vendor/dropkick.mjs";
import { AssemblerPool } from "./assemblerPool";
import type { AssembleReply, AssembleRequest } from "./assemblerWorker";
import { assemblyOptionsError, DropkickConfig, resolveLibDirs } from "./config";
import { normalizePosixPath, ParsedDiagnostic, parseDiagnostics, fromWasmDiagnostic } from "./diagnosticsParser";
import { locateMissingImports } from "./missingImports";
import { extractImportedFiles } from "./symbolIndex";
import { ParsedSymFile, parseSymFile } from "./viceSymbols";

const MAX_VFS_FILES = 512;
const MAX_VFS_BYTES = 32 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([".asm", ".s", ".lib", ".sym", ".inc", ".txt"]);
/** Each round can reveal more files with a computed name, such as those used by an import. */
const MAX_MISSING_FILE_ROUNDS = 20;
const EXEC_PLUGIN_RE = /^\s*\.plugin\s+exec\s+([A-Za-z_][A-Za-z0-9_]*)/gm;

export interface WasmAssembleResult {
  inputHashes?:Record<string,string>;dependencies?:[string,string][];reused?:boolean;
  session?:BuildSession;
  ok: boolean;
  entryPath: string;
  /** The default output, if the program has one. Programs can also write only named files. */
  prg?: Uint8Array;
  snapshot?: AssemblySnapshot;
  listing?: Instruction[];
  /** Named outputs, including segment files, disks and script-generated files */
  files: Array<{ name: string; bytes: Uint8Array }>;
  symText: string;
  parsedSym: ParsedSymFile;
  /** Source lines of the default output, or of `files[fileIndex]`. Unset if it failed. */
  lineTable?: (fileIndex?: number) => DropkickLineTable;
  /** `.print` output */
  log: string;
  diagnostics: ParsedDiagnostic[];
  /** The files that the program really uses, as far as Dropkick got */
  loadedFiles: string[];
  missingFiles?: string[];
  /** Plugins that run an external program, which the bundled assembler can't do */
  execPlugins: string[];
}

type WasmPlugin = { name: string | null; bytes: Uint8Array; file: string };

// Cache syntax only. Search paths and unsaved buffers are resolved on every build.
export class ImportCache{
 private entries=new Map<string,string[]>();
 constructor(private limit=512){}
 read(hash:string,text:string){
   const cached=this.entries.get(hash);
   if(cached){this.entries.delete(hash);this.entries.set(hash,cached);return cached;}
   const refs=extractImportedFiles(text);
   if(refs.length<=512&&text.length<=262144){
     if(this.entries.size>=this.limit)this.entries.delete(this.entries.keys().next().value!);
     this.entries.set(hash,refs);
   }
   return refs;
 }
}
export class DropkickWasmHost {
  private readonly imports=new ImportCache();
  private wasmBytes: Promise<Buffer> | undefined;
  private readonly wasmPath: string;
  private recent?:{key:string;reply:AssembleReply;hash:string};
  invalidate(){this.recent=undefined}
  private readonly pool: AssemblerPool;

  constructor(
    extensionPath: string,
    workerPath = path.join(extensionPath, "dist", "assemblerWorker.js"),
  ) {
    this.wasmPath = path.join(extensionPath, "vendor", "dropkick_wasm.wasm");
    this.pool = new AssemblerPool(workerPath);
  }

  dispose(): void {
    this.pool.dispose();
  }

  private async readWasm(): Promise<Buffer> {
    this.wasmBytes ??= fs.readFile(this.wasmPath);
    try {
      return await this.wasmBytes;
    } catch (err) {
      this.wasmBytes = undefined;
      throw err;
    }
  }

  /**
   * Assemble `entryFsPath` with the bundled `dropkick_wasm.wasm`, feeding it open unsaved VS Code
   * buffers and any referenced files (imports, binaries, SIDs, images, `.wasm` plugins).
   * If `signal` aborts, it stops at once and rejects.
   */
  async assemble(
    entryFsPath: string,
    config: DropkickConfig,
    workspaceRoot?: string,
    signal?: AbortSignal,
    collectTests=false,
    preview?:{file:string;text:string;extra?:{file:string;text:string}},
  ): Promise<WasmAssembleResult> {
    const problem = assemblyOptionsError(config);
    if (problem) {
      return {
        ok: false, entryPath: entryFsPath, files: [], symText: "", parsedSym: parseSymFile(""),
        log: "", diagnostics: parseDiagnostics(problem, entryFsPath), loadedFiles: [], execPlugins: [],
      };
    }
    // Clean text documents have already been decoded by VS Code. Binary
    // imports need the original bytes, including any BOM and legacy encoding.
    const openBuffers = new Map(
      vscode.workspace.textDocuments
        .filter((doc) => doc.uri.scheme === "file" && doc.isDirty)
        .map((doc) => [normalizePosixPath(doc.uri.fsPath), doc.getText()] as const),
    );

    if(preview?.extra)openBuffers.set(normalizePosixPath(preview.extra.file),preview.extra.text);
    if(preview)openBuffers.set(normalizePosixPath(preview.file),preview.text);
    // The native CLI also looks in its working directory, which is the workspace root
    const searchDirs = [
      ...(workspaceRoot ? [workspaceRoot] : []),
      ...resolveLibDirs(config, workspaceRoot),
    ];
    const plugins = await this.readWasmPlugins(config, [path.dirname(entryFsPath), ...searchDirs]);
    const execPlugins = config.plugins
      .filter((spec) => /^[^=]+=/.test(spec) && !/\.wasm\s*$/i.test(spec))
      .map((spec) => spec.split("=")[0].trim());

    const entryPosix = normalizePosixPath(entryFsPath);
    const entryDir = path.dirname(entryFsPath);
    /** What Dropkick can read. It can be more than the program uses. */
    const inputs:Record<string,string>=Object.create(null),edges:[string,string][]=[];
    const loadedFiles = new Set<string>();
    const absentFiles = new Set<string>();
    let totalBytes = 0;
    /** What the worker doesn't have yet */
    let newFiles: AssembleRequest["files"] = [];

    const addToVfs = (posixPath: string, data: string | Uint8Array): boolean => {
      const size = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
      if (loadedFiles.size >= MAX_VFS_FILES || totalBytes + size > MAX_VFS_BYTES) {
        return false;
      }
      inputs[posixPath]=createHash("sha256").update(data).digest("hex");
      newFiles.push([posixPath, data]);
      loadedFiles.add(posixPath);
      totalBytes += size;
      return true;
    };

    /** Add files and everything they refer to by a literal name. Returns whether any was new. */
    const load = async (fsPaths: string[]): Promise<boolean> => {
      const queue = [...fsPaths];
      let added = false;
      while (queue.length > 0) {
        signal?.throwIfAborted();
        const fsPath = queue.shift()!;
        const posixPath = normalizePosixPath(fsPath);
        if (loadedFiles.has(posixPath) || absentFiles.has(posixPath)) {
          continue;
        }
        const data = openBuffers.get(posixPath) ?? (await fs.readFile(fsPath).catch(() => undefined));
        if (data === undefined || !addToVfs(posixPath, data)) {
          absentFiles.add(posixPath);
          continue; // Dropkick reports missing files itself
        }
        added = true;

        const isText =
          typeof data === "string" || TEXT_EXTENSIONS.has(path.extname(fsPath).toLowerCase());
        const text = isText ? data.toString() : "";
        execPlugins.push(...Array.from(text.matchAll(EXEC_PLUGIN_RE), ([, name]) => name));
        const refs = isText?this.imports.read(inputs[posixPath],text):[];
        const dirs = [path.dirname(fsPath), entryDir, ...searchDirs];
        const found = await Promise.all(
          refs.map((ref) => this.resolveExistingFile(ref, dirs, openBuffers)),
        );
        for(const f of found)if(f)edges.push([posixPath,f]);
        queue.push(...found.filter((file) => file !== undefined));
      }
      return added;
    };

    const wasm = await this.readWasm();
    await load([entryFsPath]);
    const enabled=config.incremental&&config.seed!=null&&!config.plugins.length&&!preview&&!collectTests;
 const key=JSON.stringify([entryPosix,config,searchDirs]);
 const hash=()=>JSON.stringify(Object.entries(inputs).sort(([a],[b])=>a.localeCompare(b)));
 const cached=enabled&&this.recent?.key===key?this.recent:undefined;
 // Compare the files discovered by this build, never feed obsolete cached inputs into a new build.

 const reused=!!cached&&cached.hash===hash()&&!absentFiles.size;
 signal?.throwIfAborted();
    const reply = reused?structuredClone(cached!.reply):await this.pool
      .use(async (run) => {
        const assemble = (program?: AssembleRequest["program"]): Promise<AssembleReply> => {
          const files = newFiles;
          newFiles = [];
          return run({ program, files });
        };
        let last = await assemble({
          wasm,
          entryPath: entryPosix,
          collectTests,
          strictKickass: config.strictKickass,
          seed: config.seed,
          cmdLineVars: { ...config.cmdLineVars },
          defines: config.defines,
          libDirs: searchDirs.map(normalizePosixPath),
          plugins,
        });
        // Dropkick can have looked in vain for a file that exists, if the program computes its
        // name. Also when it worked: it may have found one with the same name in a later folder.
        for (let round = 0; round < MAX_MISSING_FILE_ROUNDS; round += 1) {
          if (!(await load(last.lookups.missing.filter((file) => path.isAbsolute(file))))) {
            break;
          }
          last = await assemble();
        }
        return last;
      }, signal)
      .catch((err: Error): AssembleReply => {
        signal?.throwIfAborted();
        const lookups = { found: [], missing: [] };
        return { error: err.message, crashed: true, log: "", lookups };
      });

    if(enabled&&!reused&&reply.output&&!reply.lookups.missing.length&&!absentFiles.size&&!execPlugins.length)
 this.recent={key,reply:structuredClone(reply),hash:hash()};
    // Keep speculative inputs for cache invalidation only. Inactive conditional
    // imports are not dependencies of the selected build.
    const used=new Set([entryPosix,...reply.lookups.found]);
    const inputHashes=Object.fromEntries(Object.entries(inputs).filter(([file])=>used.has(file)));
    for(const plugin of plugins)inputHashes[plugin.file]=createHash("sha256").update(plugin.bytes).digest("hex");
    const base = {
      reused,inputHashes,dependencies:edges,
      entryPath: entryPosix,
      missingFiles: reply.lookups.missing.filter((file) => path.isAbsolute(file)),
      loadedFiles: Array.from(
        new Set([entryPosix, ...plugins.map(({ file }) => file), ...reply.lookups.found]),
      ),
      execPlugins,
      log: reply.log,
    };
    const structured = reply.diagnostics?.map((d) => fromWasmDiagnostic(d, entryPosix)) ?? [];
    const { output } = reply;
    if (output) {
      const hasDefaultOutput = output.snapshot.emitsDefault;
      return {
        ...base,
        ok: true,session:sessionFor(entryPosix,config,inputHashes,output.prg,output.files,output.snapshot),
        prg: hasDefaultOutput ? output.prg : undefined,
        files: output.files,
        snapshot: output.snapshot,
        listing: output.snapshot?.listing,
        symText: output.symText,
        parsedSym: parseSymFile(output.symText),
        lineTable: (fileIndex = -1) => output.lineTables[fileIndex + 1],
        diagnostics: structured,
      };
    }

    const message = reply.error ?? "";
    const diagnostics = structured.length ? structured : parseDiagnostics(
      reply.crashed ? `The bundled assembler crashed: ${message}` : message,
      entryPosix,
    );
    return {
      ...base,
      ok: false,
      files: [],
      symText: "",
      parsedSym: parseSymFile(""),
      diagnostics: await locateMissingImports(
        diagnostics,
        entryPosix,
        searchDirs,
        async (file) => openBuffers.get(file) ?? fs.readFile(file, "utf8").catch(() => undefined),
      ),
    };
  }

  private async resolveExistingFile(
    rawRef: string,
    searchDirs: string[],
    openBuffers?: Map<string, string>,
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
      if (openBuffers?.has(normalizePosixPath(candidate))) {
        return candidate;
      }
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) {
          return candidate;
        }
      } catch {
        // Keep searching next directory
      }
    }
    return undefined;
  }

  private async readWasmPlugins(
    config: DropkickConfig,
    searchDirs: string[],
  ): Promise<WasmPlugin[]> {
    const plugins = await Promise.all(
      config.plugins.map(async (spec) => {
        const eqIdx = spec.indexOf("=");
        const target = spec.slice(eqIdx + 1).trim();
        const file = target.toLowerCase().endsWith(".wasm")
          ? await this.resolveExistingFile(target, searchDirs)
          : undefined;
        const bytes = file && (await fs.readFile(file).catch(() => undefined));
        return file && bytes
          ? {
              name: eqIdx > 0 ? spec.slice(0, eqIdx).trim() : null,
              bytes,
              file: normalizePosixPath(file),
            }
          : undefined;
      }),
    );
    return plugins.filter((plugin) => plugin !== undefined);
  }
}
