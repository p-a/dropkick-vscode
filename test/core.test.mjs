import assert from "node:assert/strict";
import test from "node:test";
import { parseDiagnostics } from "../dist/test-lib/diagnosticsParser.mjs";
import {
  disassemble6502,
  disassembleWindow,
  extractBasicUpstartTarget,
} from "../dist/test-lib/disasm6502.mjs";
import { LineMap, MAX_ADDRESSES_PER_LINE } from "../dist/test-lib/lineMap.mjs";
import {
  attachResolvedAddresses,
  extractImportedFiles,
  indexSourceDocument,
  resolveSymbolDefinition,
} from "../dist/test-lib/symbolIndex.mjs";
import { formatViceSymbolsFromSym, parseSymFile } from "../dist/test-lib/viceSymbols.mjs";

test("parseDiagnostics handles errors, warnings, <input>, and WASM exec plugin notices", () => {
  const raw = [
    "Error (/proj/main.asm:12:5): Unknown symbol 'foo'",
    "Warning (<input>:3:1): Deprecated directive",
    "Error (C:/proj/demo.asm:42:9): External exec plugin 'Exo' is not available in WebAssembly (use a .wasm plugin or JS callback)",
  ].join("\n");

  const parsed = parseDiagnostics(raw, "/proj/fallback.asm");
  assert.equal(parsed.length, 3);

  assert.deepEqual(parsed[0], {
    severity: "error",
    file: "/proj/main.asm",
    line: 12,
    col: 5,
    message: "Unknown symbol 'foo'",
    isExecPluginNotice: false,
  });

  assert.equal(parsed[1].severity, "warning");
  assert.equal(parsed[1].file, "/proj/fallback.asm");
  assert.equal(parsed[1].line, 3);

  assert.equal(parsed[2].severity, "info");
  assert.equal(parsed[2].file, "C:/proj/demo.asm");
  assert.equal(parsed[2].isExecPluginNotice, true);
  assert.match(parsed[2].message, /native Dropkick CLI build/);
});

test("parseDiagnostics takes the first position of a line, not one in its message", () => {
  const [item] = parseDiagnostics("Error (/p/main.asm:7:1): see (a.asm:3:4): bad", "/p/main.asm");
  assert.deepEqual(
    [item.file, item.line, item.col, item.message],
    ["/p/main.asm", 7, 1, "see (a.asm:3:4): bad"],
  );
});

test("parseSymFile and formatViceSymbolsFromSym disambiguate colliding scoped labels", () => {
  const sym = [
    ".label start=$1000 {",
    "  .label loop=$1004",
    "}",
    ".namespace Raster {",
    "  .label irq=$1100",
    "  .label loop=$1108",
    "}",
  ].join("\n");

  const parsed = parseSymFile(sym);
  assert.equal(parsed.flat.get("start"), 0x1000);
  assert.equal(parsed.flat.get("start.loop"), 0x1004);
  assert.equal(parsed.flat.get("Raster.irq"), 0x1100);
  assert.equal(parsed.flat.get("Raster.loop"), 0x1108);

  const vs = formatViceSymbolsFromSym(sym);
  assert.equal(
    vs,
    [
      "al C:1000 .start",
      "al C:1004 .loop__0",
      "al C:1100 .irq",
      "al C:1108 .loop__1",
      "",
    ].join("\n"),
  );
});

test("indexSourceDocument resolves namespaces, macros, SMC labels, multi-labels, and imports", () => {
  const src = [
    '#import "libs/vic.lib"',
    '.plugin "rle_cruncher.wasm"',
    ".const BORDER = $d020",
    ".var music = LoadSid(\"tune.sid\")",
    ".macro SetBorder(col) {",
    "  lda #col",
    "  sta BORDER",
    "}",
    ".namespace Raster {",
    "irq: {",
    "  lda color: #$00",
    "  sta $d020",
    "!wait:",
    "  dex",
    "  bne !wait-",
    "  rts",
    "}",
    "}",
  ].join("\n");

  const idx = indexSourceDocument("/proj/main.asm", src);
  const refs = extractImportedFiles(src);
  assert.deepEqual(refs.sort(), ["libs/vic.lib", "rle_cruncher.wasm", "tune.sid"]);

  const symMap = new Map([
    ["Raster.irq", 0x1000],
    ["Raster.irq.color", 0x1001],
  ]);
  attachResolvedAddresses(idx, symMap);

  const irq = resolveSymbolDefinition("Raster.irq", "/proj/main.asm", 0, [idx]);
  assert.equal(irq?.line, 9);
  assert.equal(irq?.address, 0x1000);

  const smc = resolveSymbolDefinition("color", "/proj/main.asm", 11, [idx]);
  assert.equal(smc?.fullName, "Raster.irq.color");
  assert.equal(smc?.address, 0x1001);

  const waitTarget = resolveSymbolDefinition("!wait-", "/proj/main.asm", 14, [idx]);
  assert.equal(waitTarget?.line, 12);

  const macro = resolveSymbolDefinition("SetBorder", "/proj/main.asm", 10, [idx]);
  assert.equal(macro?.kind, "macro");
  assert.equal(macro?.line, 4);
});

test("only a block that belongs to a name is a scope with that name", () => {
  // The names and what Dropkick exports them as. Undefined if it doesn't, because they are local.
  const cases = [
    ["a:\n{\nx: nop\n}", "a.x"],
    ["a: {\nx: nop\n}", "a.x"],
    [".namespace a\n{\nx: nop\n}", "a.x"],
    [".label a=5 {\nx: nop\n}", "a.x"],
    [".pseudopc $2000 {\nx: nop\n}", "x"],
    [".pseudopc $2000\n{\nx: nop\n}", "x"],
    ["{\n@x: nop\n}", "x"],
    ["a: nop\n{\nx: nop\n}", undefined],
    ["a: .if (true) {\nx: nop\n}", undefined],
    [".label a=5\n{\nx: nop\n}", undefined],
    [".macro a() {\nx: nop\n}", undefined],
  ];
  cases.forEach(([source, exported]) => {
    const x = indexSourceDocument("/p/main.asm", source).flat.find(({ name }) => name === "x");
    assert.equal(x.isLocal ? undefined : x.fullName, exported, source);
  });
});

test("disassemble6502 decodes official, illegal, relative, and symbolized instructions", () => {
  // $1000: lda #$01 | sta $d020 | lax $fb | bne $1000 | rts
  const code = new Uint8Array([0xa9, 0x01, 0x8d, 0x20, 0xd0, 0xa7, 0xfb, 0xd0, 0xf7, 0x60]);
  const syms = new Map([
    [0x1000, "start"],
    [0xd020, "BORDER"],
  ]);
  const lines = disassemble6502(code, 0x1000, 10, syms);
  assert.equal(lines.length, 5);
  assert.equal(lines[0].text, "lda #$01");
  assert.equal(lines[0].symbol, "start");
  assert.equal(lines[1].text, "sta BORDER ($d020)");
  assert.equal(lines[2].text, "lax $fb");
  assert.equal(lines[3].text, "bne start ($1000)");
  assert.equal(lines[4].text, "rts");
});

test("extractBasicUpstartTarget decodes C64 10 SYS stub", () => {
  // $0801 load header + next pointer + line 10 + $9e (SYS) + "4096" + $00 + $00 $00
  const prg = new Uint8Array([
    0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x34, 0x30, 0x39, 0x36, 0x00, 0x00, 0x00,
  ]);
  assert.equal(extractBasicUpstartTarget(prg), 4096);
});

test("disassemble6502 knows every opcode, with the length that the CPU uses", () => {
  const listing = Array.from({ length: 256 }, (_, op) => disassemble6502([op, 0x12, 0x34], 0, 1)[0]);
  assert.deepEqual(listing.filter((ins) => ins.text.startsWith(".byte")), []);
  const summary = (ops) => ops.map((op) => `${listing[op].text}/${listing[op].bytes.length}`);
  assert.deepEqual(summary([0x1a, 0x82, 0x89, 0xc2, 0xe2, 0x12, 0xf2]), [
    "nop/1",
    "nop #$12/2",
    "nop #$12/2",
    "nop #$12/2",
    "nop #$12/2",
    "kil/1",
    "kil/1",
  ]);
});

test("disassembleWindow gives the same instructions for every window", () => {
  const memory = new Uint8Array(0x10000);
  // lda #$a9 / bit $a9a9 / nop / jmp $1000: the operands look like opcodes
  memory.set([0xa9, 0xa9, 0x2c, 0xa9, 0xa9, 0xea, 0x4c, 0x00, 0x10], 0x1000);
  const starts = new Set([0x1000, 0x1002, 0x1005, 0x1006]);
  const window = (offset, count) =>
    disassembleWindow(memory, 0x1009, offset, count, undefined, (at) => starts.has(at));
  assert.deepEqual(window(-4, 4).map((ins) => ins.address), [0x1000, 0x1002, 0x1005, 0x1006]);
  assert.deepEqual(window(-60, 60).slice(-4), window(-4, 4));
  assert.deepEqual(window(-60, 30), window(-60, 60).slice(0, 30));
  assert.deepEqual(window(2, 3), window(0, 5).slice(2));
});

test("LineMap finds lines and addresses, also for built-in macros and repeated code", () => {
  const files = ["/p/main.asm", "<autoinclude>", "/p/lib.asm"];
  const loop = Array.from({ length: 300 }, (_, i) => [
    [0x3000 + i * 2, 1, 0, 20, 0],
    [0x3001 + i * 2, 1, 0, 21, 0],
  ]);
  const map = new LineMap({
    files,
    calls: new Uint32Array(
      [
        [0, 1, 0], // 1: the call to BasicUpstart2
        [1, 9, 1], // 2: a call that BasicUpstart2 makes itself
        [0, 7, 0], // 3: a call to a macro in another file
        [0, 9, 0], // 4: a call to a macro without code
        [0, 30, 0], // 5: a call with a statement after it on its line
      ].flat(),
    ),
    data: new Uint32Array(
      [
        [0x0801, 4, 1, 5, 1],
        [0x0805, 8, 1, 6, 2],
        [0xc000, 2, 2, 3, 3], // the macro starts with code that runs somewhere else
        [0x1000, 2, 2, 4, 3],
        [0x4000, 1, 2, 3, 5],
        [0x4001, 1, 0, 30, 0],
        [0x12000, 4, 0, 8, 0], // a cartridge bank, outside the CPU's memory
        ...loop.flat(),
      ].flat(),
    ),
  });
  assert.deepEqual(map.locate(0x0802), { file: "/p/main.asm", line: 1 });
  assert.deepEqual(map.locate(0x0805), { file: "/p/main.asm", line: 1 });
  assert.deepEqual(map.locate(0x1001), { file: "/p/lib.asm", line: 4 });
  assert.equal(map.locate(0x1002), undefined);
  assert.equal(map.locate(0x2000), undefined);

  const found = (line, last) => map.addressesFor("/p/main.asm", line, last);
  assert.deepEqual(found(1), { line: 1, addresses: [0x0801], truncated: false });
  assert.deepEqual(found(5), { line: 7, addresses: [0xc000], truncated: false });
  assert.equal(found(5, 6), undefined);
  assert.equal(found(8).line, 20);
  assert.deepEqual(found(22), { line: 30, addresses: [0x4000, 0x4001], truncated: false });
  assert.equal(found(31), undefined);
  assert.equal(map.addressesFor("/p/other.asm", 1), undefined);
  assert.equal(found(20).addresses.length, MAX_ADDRESSES_PER_LINE);
  assert.equal(found(20).truncated, true);
});

test("macro call sites stay attached to the CLI diagnostic", () => {
  const raw = "Error (lib.asm:8:2): Unknown symbol\ncalled at main.asm:5:1";
  const parsed = parseDiagnostics(raw, "main.asm");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].message, "Unknown symbol\ncalled at main.asm:5:1");
});

test("inline segment definitions are indexed once across switches", () => {
  const source = ".segment Code [start=$1000]\nrts\n.segment Code\nnop";
  const index = indexSourceDocument("/main.asm", source);
  assert.deepEqual(index.flat.filter(s => s.kind === "segment").map(s => s.name), ["Code"]);
});
