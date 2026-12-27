// Zero-dependency ESM host wrapper for `dropkick_wasm.wasm`.
// Works in both browsers and Node.js (v18+).
// Supports registering both JS callback modifiers and `.wasm` cruncher plugins!

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeArgs(bytes, framed) {
  if (!framed) return bytes.length ? decoder.decode(bytes).split("\n") : [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const args = [];
  let offset = 0;
  while (offset < bytes.length) {
    const length = view.getUint32(offset, true);
    offset += 4;
    args.push(decoder.decode(bytes.subarray(offset, offset + length)));
    offset += length;
  }
  return args;
}

export class DropkickWasm {
  constructor(instance) {
    this._instance = instance;
    this._exports = instance.exports;
    this._modifiers = new Map();
    this._sourceModifiers = new Map();
    this._exports.dk_use_framed_args?.();
  }

  /** A synchronous editor instance. No external plugin execution is available. */
  static async prepareAnalysis(bytes) {
    return DropkickWasm.forAnalysis(await WebAssembly.compile(bytes));
  }

  static forAnalysis(wasmBytes) {
    const module = wasmBytes instanceof WebAssembly.Module ? wasmBytes : new WebAssembly.Module(wasmBytes);
    const create = () => new DropkickWasm(new WebAssembly.Instance(module, {
      dropkick_host: { dk_host_modify: () => 1, dk_host_register_wasm_plugin: () => 1 },
    }));
    return DropkickWasm._recoverable(create(),create);
  }

  static _recoverable(editor, create) {
    const files = new Map();
    const inputs = new Map(), options = new Map();
    const restore = (original) => {
      try {
        Object.assign(editor, create());
        for (const [file, bytes] of inputs) DropkickWasm.prototype.addFile.call(editor, file, bytes);
        for (const [method, args] of options.values()) DropkickWasm.prototype[method].apply(editor,args);
        for (const update of files.values()) query(update);
      } catch (recoveryError) {
        // Preserve the trap even if reconstructing the instance failed.
        if (Object.isExtensible(original)) original.recoveryError = recoveryError;
      }
    };
    const query = DropkickWasm.prototype.analysis.bind(editor);
    for (const method of ["addFile","clearFiles","clearOptions","addCmdLineVar","addDefine","addLibDir","setSeed","setStrictKickass","collectTests","enableListing","assemble"]) {
      editor[method] = (...args) => {
        if (editor._assembling) throw Error("Cannot change files or reenter during assembly");
        let result;
        try {
          result = DropkickWasm.prototype[method].apply(editor, args);
        } catch (error) {
          if (error instanceof WebAssembly.RuntimeError && method === "assemble") restore(error);
          throw error;
        }
        if (method === "addFile") {
          const [name, data] = args;
          inputs.set(name, typeof data === "string" ? data : new Uint8Array(data).slice());
        } else if (method === "clearFiles") inputs.clear();
        else if (method === "clearOptions") {
          const listing = options.get("enableListing");
          options.clear();
          if (listing) options.set("enableListing", listing);
        } else if (method !== "assemble") {
          const key = method === "addLibDir" ? Symbol(method) : method.startsWith("add") ? method + ":" + args[0] : method;
          options.set(key, [method,args]);
        }
        return result;
      };
    }
    editor.analysis = (request) => {
      try {
        const result = query(request);
        if (request.op === "update") files.set(request.file, { ...request });
        if (request.op === "remove") files.delete(request.file);
        return result;
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
          restore(error);
        }
        throw error;
      }
    };
    return editor;
  }

  /** Update a buffer or query the scope-aware project index. */
  analysis(request) {
    const bytes = encoder.encode(JSON.stringify(request));
    const ptr = this._writeGuest(bytes);
    try {
      const result = this._exports.dk_analysis(ptr, bytes.length);
      const len = this._exports.dk_analysis_len();
      if (!len) throw new TypeError("Invalid Dropkick analysis request");
      return JSON.parse(decoder.decode(this._readGuest(result, len)));
    } finally {
      this._freeGuest(ptr, bytes.length);
    }
  }

  static async instantiate(wasmBytes) {
    let selfRef = null;

    const imports = {
      dropkick_host: {
        dk_host_modify(namePtr, nameLen, dataPtr, dataLen, argsPtr, argsLen, startAddr) {
          return selfRef._onHostModify(
            namePtr,
            nameLen,
            dataPtr,
            dataLen,
            argsPtr,
            argsLen,
            startAddr,
          );
        },
        dk_host_register_wasm_plugin(namePtr, nameLen, wasmPtr, wasmLen) {
          return selfRef._onRegisterWasmPlugin(namePtr, nameLen, wasmPtr, wasmLen);
        },
      },
    };

    const { instance, module } = await WebAssembly.instantiate(wasmBytes, imports);
    selfRef = new DropkickWasm(instance);
    return DropkickWasm._recoverable(selfRef, () => {
      const replacement = new DropkickWasm(new WebAssembly.Instance(module, imports));
      replacement._modifiers = selfRef._modifiers;
      return replacement;
    });
  }

  /**
   * Register a JS function as a `.modify Name(args...) { ... }` plugin.
   * `fn(bytes: Uint8Array, args: string[], startAddr: number) => Uint8Array`
   */
  registerModifier(name, fn) {
    this._modifiers.set(name, fn);
  }

  /**
   * Instantiate a `.wasm` plugin implementing the Dropkick WASM Plugin ABI v1
   * and register it under `explicitName` (or its exported `dk_plugin_name`).
   */
  registerWasmPlugin(wasmBytes, explicitName = null) {
    return this._registerWasmPlugin(this._modifiers, wasmBytes, explicitName);
  }

  _registerWasmPlugin(registry, wasmBytes, explicitName) {
    const module = new Uint8Array(wasmBytes).slice();
    const invoke = (name, args, data = new Uint8Array(), start = 0) => {
      const params = encoder.encode(JSON.stringify([name, args]));
      const buffers = [module, data, params];
      const ptrs = [];
      try {
        for (const buffer of buffers) ptrs.push(this._writeGuest(buffer));
        const ex = this._exports;
        const rc = ex.dk_sandbox(ptrs[0], module.length, ptrs[1], data.length, ptrs[2], params.length, start);
        const result = this._readGuest(ex.dk_sandbox_ptr(), ex.dk_sandbox_len());
        if (rc) throw Error(decoder.decode(result));
        return result;
      } finally {
        ptrs.forEach((ptr, i) => this._freeGuest(ptr, buffers[i].length));
      }
    };
    const name = decoder.decode(invoke(explicitName || null, null));
    registry.set(name, (bytes, args, start) => invoke(name, args, bytes, start));
    return name;
  }

  clearFiles() {
    if (this._assembling) throw Error("Cannot change files or reenter during assembly");
    this._exports.dk_vfs_clear();
  }

  clearOptions() {
    this._exports.dk_opt_clear();
  }

  setSeed(seed) {
    if (typeof seed !== "bigint" && !Number.isSafeInteger(seed)) {
      throw new TypeError("Expected an integer or BigInt seed");
    }
    const value = BigInt(seed);
    if (BigInt.asIntN(64, value) !== value) throw new RangeError("Seed exceeds signed 64-bit range");
    this._exports.dk_opt_seed(value);
  }

  collectTests(enabled = true) {
    this._exports.dk_opt_collect_tests(Boolean(enabled));
  }

  setStrictKickass(enabled = true) {
    this._exports.dk_opt_strict_kickass(Boolean(enabled));
  }

  addCmdLineVar(key, value) {
    if (!key || key.includes("=")) throw new Error("Invalid variable name");
    const bytes = encoder.encode(key + "=" + value);
    const ptr = this._writeGuest(bytes);
    this._exports.dk_opt_var(ptr, bytes.length);
    this._freeGuest(ptr, bytes.length);
  }

  addDefine(name) {
    const bytes = encoder.encode(name);
    const ptr = this._writeGuest(bytes);
    this._exports.dk_opt_define(ptr, bytes.length);
    this._freeGuest(ptr, bytes.length);
  }

  addLibDir(dir) {
    const bytes = encoder.encode(dir);
    const ptr = this._writeGuest(bytes);
    this._exports.dk_opt_libdir(ptr, bytes.length);
    this._freeGuest(ptr, bytes.length);
  }

  addFile(path, content) {
    if (this._assembling) throw Error("Cannot change files or reenter during assembly");
    const pathBytes = encoder.encode(path);
    const dataBytes = typeof content === "string" ? encoder.encode(content) : new Uint8Array(content);
    const pPtr = this._writeGuest(pathBytes);
    const dPtr = this._writeGuest(dataBytes);
    this._exports.dk_vfs_add_file(pPtr, pathBytes.length, dPtr, dataBytes.length);
    this._freeGuest(pPtr, pathBytes.length);
    this._freeGuest(dPtr, dataBytes.length);
  }

  lastSymbols() {
    const ptr = this._exports.dk_sym_ptr();
    const len = this._exports.dk_sym_len();
    return len > 0 ? decoder.decode(new Uint8Array(this._exports.memory.buffer, ptr, len)) : "";
  }

  /**
   * Files that the last successful `assemble()` wrote with `.file [...]` or
   * `.segmentdef [outPrg/outBin]`, as `{ name, bytes }`.
   */
  lastFiles() {
    const ex = this._exports;
    return Array.from({ length: ex.dk_file_count() }, (_, i) => ({
      name: decoder.decode(this._readGuest(ex.dk_file_name_ptr(i), ex.dk_file_name_len(i))),
      bytes: this._readGuest(ex.dk_file_ptr(i), ex.dk_file_len(i)),
    }));
  }

  /**
   * Which source lines emitted which bytes in the last successful `assemble()`: of its default
   * output, or of `lastFiles()[fileIndex]`.
   * `data` holds five numbers per entry: address, length, index in `files`, 1-based line, and
   * 1 + the index of the macro or pseudocommand call that the line is in (0: none).
   * `calls` holds three numbers per call: index in `files`, line, and 1 + the index of the call
   * that it is in itself (0: none).
   */
  lastLines(fileIndex = -1) {
    const ex = this._exports;
    const output = fileIndex + 1;
    const numbers = (ptr, count) => new Uint32Array(this._readGuest(ptr, count * 4).buffer);
    return {
      files: Array.from({ length: ex.dk_line_file_count() }, (_, i) =>
        decoder.decode(this._readGuest(ex.dk_line_file_name_ptr(i), ex.dk_line_file_name_len(i))),
      ),
      calls: numbers(ex.dk_line_calls_ptr(), ex.dk_line_call_count() * 3),
      data: numbers(ex.dk_lines_ptr(output), ex.dk_line_count(output) * 5),
    };
  }

  /**
   * The files that the last `assemble()` looked for, also when it failed. Dropkick tries several
   * folders, so a missing file only matters if you have one with that path: add it and assemble
   * again.
   */
  lastLookups() {
    const ex = this._exports;
    const lookups = Array.from({ length: ex.dk_lookup_count() }, (_, i) => ({
      name: decoder.decode(this._readGuest(ex.dk_lookup_name_ptr(i), ex.dk_lookup_name_len(i))),
      isFound: ex.dk_lookup_found(i) === 1,
    }));
    const names = (isFound) => lookups.filter((l) => l.isFound === isFound).map((l) => l.name);
    return { found: names(true), missing: names(false) };
  }

  /** `.print` output of the last `assemble()`, also when it failed. */
  lastLog() {
    return decoder.decode(this._readGuest(this._exports.dk_log_ptr(), this._exports.dk_log_len()));
  }

  enableListing(enabled = true) {
    this._exports.dk_enable_listing(enabled);
  }

  lastListing() { return this.lastSnapshot()?.listing ?? []; }

  lastSnapshot() {
    const ex = this._exports;
    const len = ex.dk_listing_len();
    return len ? JSON.parse(decoder.decode(this._readGuest(ex.dk_listing_ptr(), len))) : null;
  }

  lastDiagnostics() {
    const ex = this._exports;
    if (!ex.dk_diagnostics_len) return [];
    const bytes = this._readGuest(ex.dk_diagnostics_ptr(), ex.dk_diagnostics_len());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    const readUint = () => {
      const value = view.getUint32(offset, true);
      offset += 4;
      return value;
    };
    const readString = () => {
      const length = readUint();
      const start = offset;
      offset += length;
      return decoder.decode(bytes.subarray(start, offset));
    };
    const diagnostics = [];
    while (offset < bytes.length) {
      diagnostics.push({
        severity: readUint() ? "warning" : "error",
        line: readUint(),
        column: readUint(),
        code: readString(),
        message: readString(),
        file: readString(),
      });
    }
    return diagnostics;
  }

  lastWarnings() {
    const ex = this._exports;
    if (!ex.dk_warnings_len) return "";
    return decoder.decode(this._readGuest(ex.dk_warnings_ptr(), ex.dk_warnings_len()));
  }

  assemble(entryPath) {
    if (this._assembling) throw Error("Cannot change files or reenter during assembly");
    const pathBytes = encoder.encode(entryPath);
    const pPtr = this._writeGuest(pathBytes);
    let rc, trapped = false;
    try {
      this._assembling = true;
      rc = this._exports.dk_assemble(pPtr, pathBytes.length);
    } catch (error) {
      trapped = error instanceof WebAssembly.RuntimeError;
      throw error;
    } finally {
      this._assembling = false;
      this._sourceModifiers.clear();
      if (!trapped) this._freeGuest(pPtr, pathBytes.length);
    }

    if (rc !== 0) {
      const errPtr = this._exports.dk_error_ptr();
      const errLen = this._exports.dk_error_len();
      const msg = decoder.decode(new Uint8Array(this._exports.memory.buffer, errPtr, errLen));
      const error = new Error(msg);
      const ex = this._exports;
      if (ex.dk_error_code_len) {
        error.code = decoder.decode(this._readGuest(ex.dk_error_code_ptr(), ex.dk_error_code_len()));
      }
      throw error;
    }

    const outPtr = this._exports.dk_output_ptr();
    const outLen = this._exports.dk_output_len();
    return new Uint8Array(this._exports.memory.buffer, outPtr, outLen).slice();
  }

  _writeGuest(bytes) {
    if (bytes.length === 0) return 0;
    const ptr = this._exports.dk_alloc(bytes.length);
    new Uint8Array(this._exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  _readGuest(ptr, len) {
    return new Uint8Array(this._exports.memory.buffer, ptr, len).slice();
  }

  _freeGuest(ptr, len) {
    if (ptr !== 0 && len > 0) {
      this._exports.dk_free(ptr, len);
    }
  }

  _setModError(msg) {
    const bytes = encoder.encode(msg);
    const ptr = this._writeGuest(bytes);
    this._exports.dk_set_modifier_error(ptr, bytes.length);
    this._freeGuest(ptr, bytes.length);
  }

  _onRegisterWasmPlugin(namePtr, nameLen, wasmPtr, wasmLen) {
    try {
      const mem = this._exports.memory.buffer;
      const explicitName =
        nameLen > 0 ? decoder.decode(new Uint8Array(mem, namePtr, nameLen)) : null;
      const wasmBytes = new Uint8Array(mem, wasmPtr, wasmLen).slice();
      this._registerWasmPlugin(this._sourceModifiers, wasmBytes, explicitName);
      return 0;
    } catch (e) {
      this._setModError(String(e?.message || e));
      return 1;
    }
  }

  _onHostModify(namePtr, nameLen, dataPtr, dataLen, argsPtr, argsLen, startAddr) {
    try {
      const mem = this._exports.memory.buffer;
      const name = decoder.decode(new Uint8Array(mem, namePtr, nameLen));
      const data = new Uint8Array(mem, dataPtr, dataLen).slice();
      const args = decodeArgs(new Uint8Array(mem, argsPtr, argsLen), !!this._exports.dk_use_framed_args);
      const fn = this._sourceModifiers.get(name) ?? this._modifiers.get(name);
      if (!fn) {
        this._setModError(`Unknown modifier plugin '${name}'`);
        return 1;
      }

      const out = new Uint8Array(fn(data, args, startAddr));
      const outPtr = this._writeGuest(out);
      this._exports.dk_set_modifier_result(outPtr, out.length);
      this._freeGuest(outPtr, out.length);
      return 0;
    } catch (e) {
      this._setModError(String(e?.message || e));
      return 1;
    }
  }
}
