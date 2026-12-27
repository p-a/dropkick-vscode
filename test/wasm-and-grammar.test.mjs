import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DropkickWasm } from "../vendor/dropkick.mjs";
import { parseDiagnostics } from "../dist/test-lib/diagnosticsParser.mjs";
import { extractBasicUpstartTarget } from "../dist/test-lib/disasm6502.mjs";
import { formatViceSymbolsFromSym, parseSymFile } from "../dist/test-lib/viceSymbols.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("vendored dropkick_wasm.wasm assembles C64 source, emits symbols, and reports diagnostics", async () => {
  const wasmBytes = fs.readFileSync(path.join(ROOT, "vendor", "dropkick_wasm.wasm"));
  const dk = await DropkickWasm.instantiate(wasmBytes);

  dk.clearFiles();
  dk.clearOptions();
  dk.addFile(
    "/proj/main.asm",
    [
      "BasicUpstart2(start)",
      "* = $1000",
      "start:",
      "  lda #BLACK",
      "  sta $d020",
      "loop:",
      "  inc $d021",
      "  jmp loop",
    ].join("\n"),
  );

  const prg = dk.assemble("/proj/main.asm");
  assert.ok(prg.byteLength > 20);
  assert.equal(prg[0] | (prg[1] << 8), 0x0801);
  assert.equal(extractBasicUpstartTarget(prg), 0x1000);

  const symText = dk.lastSymbols();
  const parsedSym = parseSymFile(symText);
  assert.equal(parsedSym.flat.get("start"), 0x1000);
  assert.equal(parsedSym.flat.get("loop"), 0x1005);

  const vs = formatViceSymbolsFromSym(symText);
  assert.match(vs, /al C:1000 \.start/);
  assert.match(vs, /al C:1005 \.loop/);

  // Verify live error diagnostics round-trip
  dk.clearFiles();
  dk.addFile("/proj/bad.asm", "* = $1000\n  lda undefined_symbol\n");
  assert.throws(() => dk.assemble("/proj/bad.asm"), (err) => {
    const diags = parseDiagnostics(err.message, "/proj/bad.asm");
    assert.ok(diags.length >= 1);
    assert.equal(diags[0].file, "/proj/bad.asm");
    assert.equal(diags[0].line, 2);
    assert.equal(diags[0].severity, "error");
    return true;
  });
});

test("TextMate grammar, language config, and package manifest are valid JSON with valid regexes", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "dropkick-vscode");
  assert.equal(pkg.contributes.debuggers[0].type, "dropkick-vice");

  const langCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "language-configuration.json"), "utf8"));
  assert.equal(langCfg.comments.lineComment, "//");

  const grammar = JSON.parse(
    fs.readFileSync(path.join(ROOT, "syntaxes", "dropkick.tmLanguage.json"), "utf8"),
  );
  assert.equal(grammar.scopeName, "source.dropkick");

  // Validate every regex compiles (stripping PCRE inline `(?i)` flag for JS RegExp check)
  const checkNode = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj)) {
      if ((k === "match" || k === "begin" || k === "end") && typeof v === "string") {
        const cleaned = v.replace(/^\(\?i\)/, "");
        assert.doesNotThrow(() => new RegExp(cleaned), `Invalid regex for ${k}: ${v}`);
      } else {
        checkNode(v);
      }
    }
  };
  checkNode(grammar);
});

test("current directives, CPU extensions and built-ins have syntax scopes", () => {
  const { repository } = JSON.parse(
    fs.readFileSync(path.join(ROOT, "syntaxes", "dropkick.tmLanguage.json"), "utf8"),
  );
  for (const [scope, samples] of Object.entries({
    directives: [".filemodify", ".segmentout", ".disk", ".zp", ".memblock"],
    mnemonics: ["ldq", "sac", "stz", "bbr3"],
    "builtin-functions": ["random(", "asmCommandSize(", "createFile("],
  })) {
    const group = repository[scope];
    const patterns = (group.patterns ?? [group]).map(p => new RegExp(p.match.replace(/^\(\?i\)/, "")));
    samples.forEach(sample => assert.ok(patterns.some(pattern => pattern.test(sample)), sample));
  }
});
