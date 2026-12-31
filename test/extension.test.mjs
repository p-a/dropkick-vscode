import {fakeCli} from "./support/project.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import {
  activate,
  buildDropkickProject,
  DropkickWasmHost,
  fake,
  getDropkickConfig,
} from "../dist/test-lib/host.mjs";
import { createProject, extensionContext, ROOT, waitFor } from "./support/project.mjs";

const PROGRAM = "* = $1000\nstart:\n  rts\n";
const NAMED_FILES = [
  ".segmentdef Code [start=$1000]",
  ".segmentdef Data [start=$2000]",
  '.file [name="game.prg", segments="Code"]',
  '.file [name="parts/data.prg", segments="Data"]',
  ".segment Code",
  "  rts",
  ".segment Data",
  "  .byte 1",
  '.print "built"',
].join("\n");

const messages = (result) => result.diagnostics.map((d) => d.message);
const assemble = (project, name, host = new DropkickWasmHost(ROOT)) =>
  host.assemble(project.file(name), getDropkickConfig(), project.dir);
const build = (project, name) =>
  buildDropkickProject(
    project.file(name),
    getDropkickConfig(),
    new DropkickWasmHost(ROOT),
    { appendLine: (line) => fake.state.output.push(line) },
    project.dir,
  );

/** A `dropkick` CLI that runs `script` with the folder given to `-odir` in `$out`. */
/** Every file with a problem, and its first message */
const problems = () =>
  Array.from(fake.state.diagnostics, ([file, items]) => [file, items[0].message]);
const nextCheck = async (trigger) => {
  trigger();
  fake.state.diagnostics.set("pending", []);
  await waitFor("the check", () => !fake.state.diagnostics.has("pending"));
};
const editAndCheck = (file, text) => nextCheck(() => fake.editDocument(file, text));

// ---- WASM host

test("the bundled engine releases loop locals and preserves Hashtable order", async (t) => {
  const project = createProject(t, {
    "main.asm": `* = $1000
      .var sum=0
      .for (var i=0; i<500000; i++) {
        .var temp=i
        .const local=temp+1
        .if (true) { .eval sum += local }
      }
      .dword sum
      .var h=Hashtable()
      .eval h.put("Aa", 1, "BB", 2)
      .eval h.remove("Aa")
      .eval h.put("Aa", 3)
      .byte h.get(h.keys().get(0)), h.get(h.keys().get(1))`,
  });
  const result = await assemble(project, "main.asm");
  assert.equal(result.ok, true, messages(result).join("\n"));
  const bytes = Buffer.from(result.prg);
  assert.equal(bytes.readUInt32LE(2), (500000 * 500001 / 2) >>> 0);
  assert.deepEqual([...bytes.subarray(6)], [2, 3]);
});

test("overlapping assemblies do not mix up their files", async (t) => {
  const imports = Array.from({ length: 10 }, (_, i) => `part${i}.asm`);
  const project = createProject(t, {
    "main.asm": `* = $1000\n${imports.map((name) => `#import "${name}"`).join("\n")}\n`,
    "other.asm": PROGRAM,
    ...Object.fromEntries(imports.map((name, i) => [name, `part${i}: nop\n`])),
  });
  const host = new DropkickWasmHost(ROOT);
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) => assemble(project, i % 2 ? "main.asm" : "other.asm", host)),
  );
  assert.deepEqual(results.flatMap(messages), []);
  assert.deepEqual(
    results.map((result) => result.prg.length),
    results.map((_, i) => (i % 2 ? 12 : 3)),
  );
});

test("a crash of the assembler is reported and does not affect the next assembly", async (t) => {
  const project = createProject(t, { "main.asm": PROGRAM });
  const host = new DropkickWasmHost(ROOT);
  const wasm = await host.readWasm();
  host.wasmBytes = Promise.resolve(wasm.subarray(0, 100)); // not a program
  assert.match(messages(await assemble(project, "main.asm", host))[0], /assembler crashed/);
  host.wasmBytes = Promise.resolve(wasm);
  assert.equal((await assemble(project, "main.asm", host)).ok, true);
});

test("files with a computed name are found, and missing ones still reported", async (t) => {
  const project = createProject(
    t,
    {
      "src/main.asm": [
        '.var name = "logo"',
        "* = $1000",
        '.import binary "data/" + name + ".bin"',
        '.import binary "shared-" + name + ".bin"',
        '.import binary "root-" + name + ".bin"',
      ].join("\n"),
      "src/data/logo.bin": "ab",
      "lib/shared-logo.bin": "cd",
      "root-logo.bin": "ef",
    },
    { libDirs: ["lib"] },
  );
  const result = await assemble(project, "src/main.asm");
  assert.deepEqual(messages(result), []);
  assert.equal(Buffer.from(result.prg.subarray(2)).toString(), "abcdef");

  fs.rmSync(project.file("root-logo.bin"));
  assert.match(messages(await assemble(project, "src/main.asm"))[0], /^File not found: .*root-logo/);
});

test("an asset is taken from the same folder as Dropkick would", async (t) => {
  const project = createProject(t, {
    "main.asm": '* = $1000\n.import binary "a.bin"\n#import "sub/lib.asm"\n',
    "a.bin": "root",
    "sub/lib.asm": '.var name = "a"\n.import binary name + ".bin"\n',
    "sub/a.bin": "sub",
  });
  const result = await assemble(project, "main.asm");
  assert.equal(Buffer.from(result.prg.subarray(2)).toString(), "rootsub");
});

test("an import can be a file that is only open in an editor", async (t) => {
  const project = createProject(t, { "main.asm": '* = $1000\n#import "new.asm"\n' });
  fake.openDocument(project.file("new.asm"), "nop", true);
  const result = await assemble(project, "main.asm");
  assert.deepEqual(messages(result), []);
  assert.deepEqual(result.loadedFiles, [project.file("main.asm"), project.file("new.asm")]);
});

test("unsaved text is used for imported files", async (t) => {
  const project = createProject(t, { "main.asm": '* = $1000\n#import "part.asm"\n', "part.asm": "nop" });
  fake.openDocument(project.file("part.asm"), "nop; nop; nop", true);
  assert.equal((await assemble(project, "main.asm")).prg.length, 5);
});

// ---- Builds

test("a WASM build writes named files, and only those if there is no other output", async (t) => {
  const project = createProject(t, { "main.asm": NAMED_FILES }, { preferWasmBuild: true });
  const result = await build(project, "main.asm");
  assert.equal(result.ok, true);
  assert.equal(result.prgPath, project.file("build/game.prg"));
  assert.deepEqual(Array.from(result.prgBytes), [0, 0x10, 0x60]);
  assert.deepEqual(Array.from(fs.readFileSync(project.file("build/parts/data.prg"))), [0, 0x20, 1]);
  assert.equal(project.exists("build/main.prg"), false);
  assert.ok(fake.state.output.includes("built"), "shows .print output");
});

test("a WASM build does not write outside the output folder or one file twice", async (t) => {
  const file = (name) => `.file [name="${name}", segments="Default"]\n`;
  const project = createProject(
    t,
    {
      "outside.asm": `${file("../outside.prg")}* = $1000\nrts`,
      "twice.asm": `${file("twice.prg")}* = $1000\nrts`,
    },
    { preferWasmBuild: true },
  );
  assert.match(messages(await build(project, "outside.asm"))[0], /outside the output folder/);
  assert.equal(project.exists("outside.prg"), false);
  assert.match(messages(await build(project, "twice.asm"))[0], /same name/);
});

test("a WASM build never overwrites its sources or its other outputs", async (t) => {
  const output = (name) => `.file [name="${name}", segments="Code"]\n.segmentdef Code [start=$1000]\n.segment Code\nrts\n`;
  const sources = {
    "main.asm": output("main.asm"),
    "part.asm": `#import "lib.inc"\n${output("LIB.inc")}`,
    "lib.inc": "// shared\n",
    "symbols.asm": output("symbols.sym"),
    "linked.asm": output("link/out.prg"),
    "broken.asm": output("broken.prg"),
  };
  const project = createProject(t, sources, { preferWasmBuild: true, outputDir: "." });
  const other = createProject(t, {});
  fs.symlinkSync(other.dir, project.file("link"));
  fs.symlinkSync(other.file("nowhere.prg"), project.file("broken.prg"));
  fake.state.folder = project.dir;
  Object.assign(fake.state.settings, { preferWasmBuild: true, outputDir: "." });

  const error = async (name) => messages(await build(project, name))[0];
  assert.match(await error("main.asm"), /'main.asm' would overwrite a file that the build reads/);
  assert.match(await error("symbols.asm"), /same name: 'symbols.sym'/);
  assert.match(await error("linked.asm"), /outside the output folder/);
  assert.match(await error("broken.asm"), /outside the output folder/);
  if (project.exists("LIB.INC")) {
    // Only on a disk that ignores upper and lower case
    assert.match(await error("part.asm"), /would overwrite/);
  }
  Object.entries(sources).forEach(([name, text]) =>
    assert.equal(fs.readFileSync(project.file(name), "utf8"), text),
  );
  assert.deepEqual(fs.readdirSync(other.dir), []);
});

test("a CLI build runs what it wrote and not an old file", async (t) => {
  const project = createProject(t, { "main.asm": NAMED_FILES, "build/main.prg": "old" });
  fakeCli(project, {"game.prg":"new"});
  const result = await build(project, "main.asm");
  assert.equal(result.prgPath, project.file("build/game.prg"));
  assert.equal(Buffer.from(result.prgBytes).toString(), "new");

  project.write("main.asm", NAMED_FILES.replaceAll('.prg"', '.bin", type="bin"'));
  fakeCli(project, {"game.bin":"bin"});
  const withoutPrg = await build(project, "main.asm");
  assert.deepEqual([withoutPrg.ok, withoutPrg.prgPath], [true, undefined]);
});

test("the PRG to run is the default output, or else the first named one", async (t) => {
  const file = (name) => `.file [name="${name}", segments="Code"]\n`;
  const project = createProject(t, {
    "main.asm": `.segmentdef Code [start=$1000]\n${file("loader.prg")}${file("main.prg")}.segment Code\nrts\n`,
    "nested.asm": `.segmentdef Code [start=$1000]\n${file("parts/game.prg")}.segment Code\nrts\n`,
  });
  const cli = {
    "main.asm":{"main.prg":"111","loader.prg":"222"},
    "nested.asm":{"parts/game.prg":"333"},
  };
  for (const [name, expected] of [
    ["main.asm", "build/loader.prg"],
    ["nested.asm", "build/parts/game.prg"],
  ]) {
    delete fake.state.settings.executablePath;
    fake.state.settings.preferWasmBuild = true;
    assert.equal((await build(project, name)).prgPath, project.file(expected));
    fake.state.settings.preferWasmBuild = false;
    fakeCli(project, cli[name]);
    const result = await build(project, name);
    assert.deepEqual([result.backend, result.prgPath], ["cli", project.file(expected)]);
  }
});

test("a CLI build never runs a PRG that it did not write", async (t) => {
  const project = createProject(t, { "main.asm": PROGRAM, "build/main.prg": "old" });
  fakeCli(project, {"one.prg":"111","two.prg":"222"});
  assert.equal((await build(project, "main.asm")).prgPath, project.file("build/one.prg"));
  fakeCli(project);
  assert.equal((await build(project, "main.asm")).prgPath, undefined);

  // The clock of a disk can be too coarse to show that a file is new
  project.write("build/main.prg", (await assemble(project, "main.asm")).prg);
  assert.equal((await build(project, "main.asm")).prgPath, project.file("build/main.prg"));
});

test("a CLI build reports a missing import where it is imported", async (t) => {
  const project = createProject(t, { "main.asm": '  nop\n#import "nope.asm"\n' });
  const missing = project.file("nope.asm");
  const reason = `Could not read '${missing}': No such file or directory (os error 2)`;
  fakeCli(project, {}, "Error ("+missing+":1:1): "+reason, 1);
  const [{ file, line, message }] = (await build(project, "main.asm")).diagnostics;
  assert.deepEqual([path.normalize(file), line, message], [project.file("main.asm"), 2, reason]);
});

test("warnings of a successful build are shown, other output is not", async (t) => {
  const project = createProject(t, { "main.asm": PROGRAM });
  const main = project.file("main.asm");
  fakeCli(project, {"main.prg":"new"}, "Warning ("+main+":3:3): careful\nplugin note\n");
  activate(extensionContext());
  await fake.state.commands["dropkick.build"](fake.Uri.file(main));
  const [warning, ...others] = fake.state.diagnostics.get(main);
  assert.deepEqual([warning.message, warning.severity, others.length], ["careful", 1, 0]);
  assert.equal(warning.range.start.line, 2);
});

// ---- Commands and live checks

test("editor buttons build the entry file, the explorer builds the selected file", async (t) => {
  const project = createProject(
    t,
    { "main.asm": '* = $1000\n#import "util.asm"\n', "util.asm": "nop\n" },
    { preferWasmBuild: true, entryFile: "main.asm" },
  );
  activate(extensionContext());
  const util = fake.Uri.file(project.file("util.asm"));
  const document = fake.openDocument(util.fsPath, "* = $1000\n");
  fake.state.activeDocument = document;

  await fake.state.commands["dropkick.build"](util, { groupId: 0 }); // editor title button
  assert.deepEqual([project.exists("build/main.prg"), project.exists("build/util.prg")], [true, false]);
  await fake.state.commands["dropkick.build"](util, [util]); // explorer context menu
  assert.equal(project.exists("build/util.prg"), true);

  const [, debugLens] = fake.state.providers.codeLens.provideCodeLenses(document);
  await fake.state.commands[debugLens.command.command](...debugLens.command.arguments);
  const f5 = fake.state.providers.debugConfiguration.resolveDebugConfiguration(undefined, {});
  assert.deepEqual(
    [fake.state.debugStarts[0].program, f5.program],
    [project.file("main.asm"), project.file("main.asm")],
  );
});

test("running a program without a PRG gives an error instead of starting it", async (t) => {
  const project = createProject(
    t,
    { "main.asm": NAMED_FILES.replaceAll(".prg\"", ".bin\", type=\"bin\"") },
    { preferWasmBuild: true, "u64.host": "127.0.0.1:9" },
  );
  activate(extensionContext());
  const main = fake.Uri.file(project.file("main.asm"));
  await fake.state.commands["dropkick.runVice"](main);
  await fake.state.commands["dropkick.deployU64"](main);
  assert.equal(fake.state.errors.length, 2);
  fake.state.errors.forEach((message) => assert.match(message, /no `\.prg` file/));
});

test("an included file is checked as a part of the program that imports it", async (t) => {
  const include = "lda #SPEED\n";
  const project = createProject(
    t,
    {
      "main.asm": '.const SPEED = 2\n* = $1000\n#import "lib/index.asm"\n',
      "lib/index.asm": '#import "part.asm"\n',
      "lib/part.asm": include,
      "lib/alone.asm": include,
    },
    { "diagnostics.debounceMs": 0 },
  );
  activate(extensionContext());
  const check = async (name, text = include) => {
    await editAndCheck(project.file(name), text);
    return problems();
  };

  assert.deepEqual(await check("lib/part.asm"), []);
  const [[file, message]] = await check("lib/part.asm", "lda #SPED\n");
  assert.equal(file, project.file("lib/part.asm"));
  assert.match(message, /SPED/);
  assert.deepEqual(await check("lib/part.asm"), []);
  assert.match((await check("lib/alone.asm"))[0][1], /SPEED/);
});

test("a program that doesn't use a file does not hide its errors", async (t) => {
  const include = "lda #SPEED\n";
  const project = createProject(
    t,
    {
      // Uses the `part.asm` next to it, and `off.asm` not at all
      "main.asm": '* = $1000\n#import "part.asm"\n#if NEVER\n#import "off.asm"\n#endif\n',
      "data.asm": '* = $1000\n.import binary "lib/raw.asm"\n',
      "lib/raw.asm": include,
      "part.asm": "nop\n",
      "lib/part.asm": include,
      "lib/off.asm": include,
    },
    { "diagnostics.debounceMs": 0, libDirs: ["lib"] },
  );
  activate(extensionContext());
  for (const name of ["lib/part.asm", "lib/off.asm", "lib/raw.asm"]) {
    await editAndCheck(project.file(name), include);
    assert.match(fake.state.diagnostics.get(project.file(name))[0].message, /SPEED/);
  }
});

test("a wrong path to the CLI is reported on every build", async (t) => {
  const project = createProject(t, { "main.asm": PROGRAM }, { executablePath: "tools/dropkick" });
  assert.equal((await build(project, "main.asm")).backend, "wasm");
  assert.match(fake.state.output.join("\n"), /tools\/dropkick.*no such program/);
  assert.match(fake.state.errors.join("\n"), /tools\/dropkick/);
});

test("a build with the bundled assembler prints its memory map if that is on", async (t) => {
  const source = "* = $1000\n.fill 16, 0\n* = $2000\n.byte 1\n";
  const project = createProject(t, { "main.asm": source }, { preferWasmBuild: true });
  await build(project, "main.asm");
  const output = fake.state.output.join("\n");
  assert.match(output, /Memory Map\n-+\n {2}main\.prg\n {4}\$1000-\$100f\n {4}\$2000-\$2000/);
  fake.state.output = [];
  fake.state.settings.showMemoryMap = false;
  await build(project, "main.asm");
  assert.doesNotMatch(fake.state.output.join("\n"), /Memory Map/);
});

test("the password of an Ultimate 64 is only sent to that device", async (t) => {
  const passwords = [];
  const startDevice = async () => {
    const server = http.createServer((req, res) => {
      passwords.push(req.headers["x-password"]);
      res.end("{}");
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    t.after(() => server.close());
    return `127.0.0.1:${server.address().port}`;
  };
  const [mine, other] = [await startDevice(), await startDevice()];
  createProject(t, {}, { "u64.host": mine });
  // An older version stored one password for every device
  const secrets = { "dropkick.u64.password": "old" };
  activate(extensionContext(secrets));
  const reset = async () => {
    await fake.state.commands["dropkick.resetU64"]();
    return passwords.pop();
  };

  assert.equal(await reset(), undefined);
  fake.state.inputs = ["secret"];
  await fake.state.commands["dropkick.setU64Password"]();
  assert.ok(fake.state.prompts[0].includes(mine));
  assert.equal(secrets["dropkick.u64.password"], undefined);
  assert.equal(await reset(), "secret");

  fake.state.projectSettings["u64.host"] = other;
  assert.equal(await reset(), undefined);
  process.env.U64_PASSWORD = "from env";
  t.after(() => {
    delete process.env.U64_PASSWORD;
    delete process.env.U64_HOST;
  });
  assert.equal(await reset(), undefined, "the project chose this host");
  process.env.U64_HOST = other;
  assert.equal(await reset(), "from env");
  delete process.env.U64_HOST;

  fake.state.projectSettings = {};
  await fake.state.commands["dropkick.clearU64Password"]();
  assert.equal(await reset(), "from env", "the user chose this host");
});

test("a launch uses the entry file and paths from the workspace folder", async (t) => {
  const project = createProject(t, { "main.asm": PROGRAM }, { entryFile: "main.asm" });
  activate(extensionContext());
  fake.state.activeDocument = fake.openDocument(project.file("part.asm"), "nop\n");
  const provider = fake.state.providers.debugConfiguration;
  const folder = { uri: fake.Uri.file(project.dir) };
  const resolve = async (config) =>
    provider.resolveDebugConfigurationWithSubstitutedVariables(
      folder,
      await provider.resolveDebugConfiguration(folder, config),
    );

  const launch = { type: "dropkick-vice", request: "launch", name: "x" };
  const [generated] = provider.provideDebugConfigurations(folder);
  const main = project.file("main.asm");
  assert.equal((await resolve(generated)).program, main);
  assert.equal((await resolve({})).program, main);
  assert.equal((await resolve({ ...launch, program: "src/a.asm" })).program, project.file("src/a.asm"));
  const prebuilt = await resolve({ ...launch, prg: "build/a.prg" });
  assert.deepEqual([prebuilt.program, prebuilt.prg], [undefined, project.file("build/a.prg")]);
  const { contributes } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const { initialConfigurations } = contributes.debuggers[0];
  assert.equal(initialConfigurations.find(({ request }) => request === "launch").program, undefined);
});

const seededProgram = [
  "*=$1000",
  '.byte cmdLineVars.get("version").asNumber(),asmCommandSize(LDA_ABS)',
  ".fill 4,floor(random()*256)",
  '.segmentout [segments="Payload"]',
  ".segment Payload [start=$4000]",
  ".byte 5",
].join("\n");
const strictFiles = [
  '.file [name="empty.prg"]',
  '.file [name="game.prg",segments="Code"]',
  ".segment Code [start=$1000]",
  "rts",
].join("\n");
const disks = [
  '.disk [filename="demo.d64",tracks=40] {\n[name="START",segments="Code"]\n}',
  '.disk [filename="demo.g64",format="g64",tracks=40] {\n[name="START",segments="Code"]\n}',
  '.disk [filename="demo.d81",format="d81"] {\n[name="START",segments="Code"]\n}',
  ".segment Code [start=$1000]",
  "rts",
  '.var report=createFile("report.txt")',
  '.eval report.writeln("hello")',
].join("\n");

test("current Dropkick outputs and settings agree across build backends", async (t) => {
  const outputs = new Map();
  for (const backend of process.env.DROPKICK_TEST_CLI ? ["wasm", "cli"] : ["wasm"]) {
    const project = createProject(t, {
      "main.asm": seededProgram, "strict.asm": strictFiles, "disks.asm": disks,
    }, {
      preferWasmBuild: backend === "wasm", executablePath: process.env.DROPKICK_TEST_CLI,
      strictKickass: true, seed: 42, cmdLineVars: { version: "7" },
    });
    const check = async (name) => {
      const result = await build(project, name);
      assert.equal(result.ok, true, fake.state.output.join("\n"));
      assert.equal(result.backend, backend);
      return result;
    };
    assert.deepEqual([...(await check("main.asm")).prgBytes], [0, 16, 7, 3, 186, 174, 79, 70, 5]);
    assert.equal((await check("strict.asm")).prgPath, project.file("build/game.prg"));
    assert.equal(fs.statSync(project.file("build/empty.prg")).size, 2);
    fake.state.settings.strictKickass = false;
    await check("disks.asm");
    for (const name of ["demo.d64", "demo.g64", "demo.d81", "report.txt"]) {
      const bytes = fs.readFileSync(project.file("build/" + name));
      assert.ok(bytes.length > 0);
      if(name!=="report.txt"){
 const {assets}=await import("../dist/test-lib/host.mjs");
 const files=[];assert.match(assets.describe(name.slice(-3),bytes,files),/PRG +START/);
 assert.deepEqual([...assets.extract(name.slice(-3),bytes,files[0])],[0,16,96]);
 }
      if (backend === "cli") assert.ok(outputs.get(name).equals(bytes), name);
      else outputs.set(name, bytes);
    }
  }
});

test("structured diagnostics retain warnings and macro call sites", async (t) => {
  const project = createProject(t, {
    "warn.asm": "*=$1000\nlda ($1234),y",
    "bad.asm": "*=$1000\n.macro foo(){ lda missing }\nfoo()",
  }, { preferWasmBuild: true });
  const result = await build(project, "warn.asm");
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics.map((d) => [d.severity, d.code, d.line, d.col]),
    [["warning", "PointerTruncated", 2, 6]]);
  const bad = await assemble(project, "bad.asm");
  assert.equal(bad.diagnostics.length, 1);
  assert.equal(bad.diagnostics[0].code, "UnknownSymbol");
  assert.match(bad.diagnostics[0].message, /called at .*bad.asm:3:1/);
});

test("live checks validate seeds without rounding 64-bit values", async (t) => {
  const project = createProject(t, { "main.asm": "*=$1000\n.byte floor(random()*256)" },
    { seed: "-9223372036854775808" });
  assert.equal((await assemble(project, "main.asm")).ok, true);
  for (const seed of ["9223372036854775808", 2 ** 53, "invalid"]) {
    fake.state.settings.seed = seed;
    assert.match(messages(await assemble(project, "main.asm"))[0], /dropkick.seed/);
  }
});

test("CLI flags preserve signed seeds and command-line variables as individual arguments", async (t) => {
  const project = createProject(t, { "main.asm": PROGRAM }, {
    strictKickass: true,
    seed: "-9223372036854775808",
    cmdLineVars: { title: "space = value" },
  });
  fakeCli(project);
  assert.equal((await build(project, "main.asm")).ok, true);
  const args = fs.readFileSync(project.file("args.txt"), "utf8").trimEnd().split("\n");
  assert.ok(args.includes("--strict-kickass"));
  assert.equal(args[args.indexOf("--seed") + 1], "-9223372036854775808");
  assert.ok(args.includes(":title=space = value"));
  assert.doesNotMatch(fake.state.output.join("\n"), /space = value/);
});

test("live assembly copies proxy-backed VS Code settings before posting to the worker", async (t) => {
  const project = createProject(t, {
    "main.asm": '*=$1000\nlda #cmdLineVars.get("version").asNumber()',
  }, { cmdLineVars: new Proxy({ version: "7" }, {}) });
  const result = await assemble(project, "main.asm");
  assert.equal(result.ok, true, messages(result).join("\n"));
  assert.equal(result.listing[0].bytes, "A9 07");
});

test("CLI project and editor share profile defaults, paths and defines", async (t) => {
  const project = createProject(t, {
    "dropkick.json": JSON.stringify({ entry: "src/main.asm", output: "out", libDirs: ["lib"],
      defaultProfile: "debug", profiles: { debug: { defines: ["DEBUG"], seed: 42 }, release: { strictKickass: true } } }),
    "src/main.asm": '*=$1000\n#import "values.asm"\n#if DEBUG\n.byte value\n#endif\nrts',
    "lib/values.asm": ".const value=42",
  });
  const cfg = getDropkickConfig();
  assert.equal(cfg.profile, "debug");
  fake.state.settings.target="another.asm";
  assert.equal(getDropkickConfig().entryFile,"another.asm");
  fake.state.settings.target="@active";assert.equal(getDropkickConfig().entryFile,"");
  fake.state.settings.target="";assert.equal(getDropkickConfig().entryFile,cfg.entryFile);
  const result = await assemble(project, cfg.entryFile);
  assert.deepEqual([...result.prg], [0,16,42,96]);
  if (process.env.DROPKICK_TEST_CLI) {
    const { execFileSync } = await import("node:child_process");
    execFileSync(process.env.DROPKICK_TEST_CLI, ["--project", project.file("dropkick.json")]);
    assert.deepEqual([...fs.readFileSync(project.file("out/main.prg"))], [...result.prg]);
  }
  fake.state.settings.profile = "release";
  assert.equal(getDropkickConfig().strictKickass, true);
  assert.deepEqual([...(await assemble(project,cfg.entryFile)).prg], [0,16,96]);
  fake.state.settings.profile = "missing";
  assert.match(getDropkickConfig().profileError, /Unknown profile/);
});

test("a WASM build retains exactly the generated bytes for the debugger", async (t) => {
  const project = createProject(t, { "main.asm": "*=$1000\nlda #floor(random()*256)\nrts" }, { preferWasmBuild: true });
  const result = await build(project, "main.asm");
  assert.equal(result.ok, true);
  assert.deepEqual(result.prgBytes, result.assembly.prg);
  assert.equal(result.assembly.snapshot.emissions[0].bytes, "A9 " + result.prgBytes[3].toString(16).toUpperCase().padStart(2,"0"));
});

test("timing counts register loops and local calls and refuses to skip data",async t=>{
 const {analyze}=await import("../dist/test-lib/host.mjs");
 for (const [source,cycles] of [["ldx #3\nloop: dex\nbne loop\nrts",22],["jsr wait\nrts\nwait: nop\nrts",20],["lda #1\n.byte $ea\nrts",null]]){
   const project=createProject(t,{"main.asm":"*=$1000\n"+source});
   const {snapshot}=await assemble(project,"main.asm");
   const result=analyze(snapshot.emissions);
   if(cycles===null)assert.match(result.unknown,/embedded data/);
   else assert.deepEqual([result.min,result.max],[cycles,cycles]);
 }
});

test("C64 assets decode sprites, bitmaps, screen colors and SID headers",async()=>{
 const {raster,describe}=(await import("../dist/test-lib/host.mjs")).assets;
 const data=new Uint8Array(8000);data[0]=0x9c;
 assert.deepEqual(raster("Multicolor sprites",data).pixels.slice(0,8),[1,1,5,5,14,14,0,0]);
 assert.deepEqual(raster("Bitmap",data,new Uint8Array([0x42])).pixels.slice(0,3),[4,2,2]);
 assert.equal(raster("Screen",data,new Uint8Array([0]),new Uint8Array([6])).pixels[0],6);
 data.set(Buffer.from("PSID"));data[5]=2;data[8]=16;
 assert.match(describe("sid",data),/PSID v2.*Load .*1000/s);
});

test("live display sees VIC character ROM, sprite X MSB and CIA timers without side effects",async()=>{
 const {inspectMachine}=await import("../dist/test-lib/host.mjs");
 const state=await inspectMachine({banks:()=>new Map([["io",3],["ram",1],["rom",2]]),getMemory(start,end,space,bank,effects){
 assert.equal(effects,false);
 const bytes=new Uint8Array(end-start+1);
 if(bank===3&&start===0xd000){bytes[24]=0x14;bytes[16]=1;bytes[21]=1}
 if(start===0xdd00)bytes[0]=3;
 if(start===0xd800)bytes.fill(7);
 if(bank===2)bytes[0]=128;
 return bytes;
 }});
 assert.match(state.info,/Sprite 0 +on +x 256/);
 assert.match(state.info,/CIA 2 timer B/);assert.equal(state.frame.pixels[0],7);
});

test("all starters build and clean preserves edited outputs",async t=>{
 const {tools}=await import("../dist/test-lib/host.mjs");
 for(const name of Object.keys(tools.starters)){
 const p=createProject(t,{}, {preferWasmBuild:true});
 await tools.scaffold(p.file("starter"),name);
 await assert.rejects(tools.scaffold(p.file("starter"),name));
 const b=await build(p,"starter/main.asm");
 assert.ok(b.ok,fake.state.output.join("\n"));
 fs.writeFileSync(b.vsPath,"edited");
 assert.ok(await tools.clean(b.entryPath,b.outDir));
 assert.equal(fs.readFileSync(b.vsPath,"utf8"),"edited");
 assert.ok(!fs.existsSync(b.prgPath));
 }
});

test("assembly testing collects executed assertions with default and strict semantics",async t=>{
 const p=createProject(t,{"main.asm":'*=$1000\n.assert "one",1,1\n.assert "two",1,2\n.asserterror "missing",unknownSymbol\n.if(false){ .assert "ignored",0,1 }\nrts'});
 for(const strictKickass of [false,true]){
 const host=new DropkickWasmHost(process.cwd());
 try{
 const result=await host.assemble(p.file("main.asm"),{...getDropkickConfig(),strictKickass},undefined,undefined,true);
 assert.ok(result.ok,JSON.stringify(result.diagnostics));
 assert.deepEqual(result.snapshot.checks.map(x=>[x.name,x.line,x.passed]),[["one",1,true],["two",2,false],["missing",3,true]]);
 }finally{host.dispose()}
 }
});

test("CI JSON reports active assertions, timing failures and missing VICE",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"main.asm":'*=$1000\nlda #1\nsta $c000\nrts\n.assert "one",1,1'});
 const run=(test)=>{
 p.write("dropkick.tests.json",JSON.stringify({execution:[{name:"budget",start:"$1000",stop:"$1005",...test}]}));
 const r=spawnSync(process.execPath,[path.resolve("dist/testRunner.js")],{cwd:p.dir,encoding:"utf8",env:{...process.env,DROPKICK_VICE:""}});
 const result=JSON.parse(r.stdout);
 assert.equal(result.total,2,JSON.stringify(result));assert.equal(result.failed,r.status);
 return result.tests[1];
 };
 assert.ok(run({maxCycles:6}).passed);
 assert.match(run({maxCycles:5}).message,/6 cycles/);
 assert.match(run({memory:{"$c000":1}}).message,/VICE/);
});

test("the webview draws all memory, navigates addresses and paints decoded graphics",async()=>{
 const {runInNewContext}=await import("node:vm");
 const messages=[],nodes={};let draws=0,frame,update;
 const create=()=>({style:{},append(){},prepend(){},setAttribute(){}});
 const get=id=>nodes[id]??=create();
 get("canvas").getContext=()=>({fillRect(){draws++},createImageData(w,h){return {data:new Uint8Array(4*w*h)}},putImageData(img){frame=img.data}});
 const initial={mode:"map",title:"Test",summary:"",segments:[],blocks:[],labels:[[4096,"entry"]],owners:Array(65536).fill(-1),bytes:Array(65536).fill(0),overlay:[],changed:[]};
 runInNewContext(fs.readFileSync("media/panel.js","utf8"),{initial,clearInterval,setInterval,document:{querySelector:get,getElementById:get,createElement:create},acquireVsCodeApi:()=>({postMessage:m=>messages.push(m)}),window:{addEventListener(_,fn){update=fn}}});
 assert.ok(draws>=65536);assert.match(get("info").textContent,/entry/);
 get("canvas").ondblclick();assert.equal(messages[0].address,4096);
 update({data:{frame:{pixels:[0],width:1,height:1,palette:["#abcdef"]}}});
 assert.deepEqual([...frame],[171,205,239,255]);
});

test("Testing view runs one selected check and points at the failing assertion", async t => {
  const project = createProject(t, {
    "main.asm": '*=$1000\n.assert "first",1,1\n.assert "second",1,2\nrts',
  }, { entryFile: "main.asm" });
  const context = extensionContext();
  t.after(() => context.subscriptions.forEach(s => s.dispose()));
  const { tests } = activate(context);
  await tests.resolveHandler();
  const suite = tests.items.get(project.file("main.asm"));
  await tests.resolveHandler(suite);
  const items = [...suite.children.values()];
  assert.equal(items.length, 2);
  await tests.run({ include: [items[1]] }, { isCancellationRequested: false,onCancellationRequested:()=>({dispose(){}}) });
  assert.deepEqual(tests.results.map(r => r.status), ["started", "failed", "end"]);
  const { item, message } = tests.results[1];
  assert.equal(item.label, "second");
  assert.equal(message.location.range.start.line, 2);
  assert.match(message.message, /got 1, expected 2/);
});

test("runner rejects silent skips and shares discovery with Testing",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"one.asm":'*=$1000\n.assert "one",1,1\nnop\nrts',"two.asm":'*=$2000\n.assert "two",1,1\nrts'});
 function run(extra){
 p.write("dropkick.tests.json",JSON.stringify({execution:extra?[{name:"exec",start:4096,stop:4097,maxCycles:2,...extra}]:[]}));
 const r=spawnSync(process.execPath,[path.resolve("dist/testRunner.js")],{cwd:p.dir,encoding:"utf8"});
 return [r.status,JSON.parse(r.stdout)];
 }
 for(const issue of [{register:{A:42}},{entry:"mian.asm"}]){
 const [status,out]=run(issue);assert.equal(status,1);assert.match(out.error,/Unknown|Unmatched/);
 }
 const [status,report]=run();assert.equal(status,0);assert.equal(report.total,2);
 const context=extensionContext();t.after(()=>context.subscriptions.forEach(s=>s.dispose()));
 const {tests}=activate(context);await tests.resolveHandler();
 assert.deepEqual([...tests.items.keys()],report.tests.map(r=>r.file));
 p.write("one.asm",'// new line\n*=$1000\n.assert "one",1,1\nrts');
 assert.equal(run()[1].tests[0].id,report.tests[0].id);
});

test("Rust execution tracks accumulator, carry, nested loops and index page penalties",async t=>{
 const {analyze}=await import("../dist/test-lib/host.mjs");
 for(const [code,cost] of [["lda #0\nbne done\nnop\ndone:rts",12],["lda #2\ncmp #3\nbcs done\nnop\ndone:rts",14],["ldx #2\nlda $12fe,x\nrts",13],["ldx #2\nouter:ldy #2\ninner:dey\nbne inner\ndex\nbne outer\nrts",39]]){
 const p=createProject(t,{"main.asm":"*=$1000\n"+code});
 const r=analyze((await assemble(p,"main.asm")).snapshot.emissions);
 assert.deepEqual([r.min,r.max],[cost,cost],code);
 }
});

test("headless cases resolve labels and measure cycles, coverage and JUnit",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"main.asm":"*=$1000\nstart: asl\nasl\nasl\nsta $c000\ndone: rts"});
 const run=limit=>{
 p.write("dropkick.tests.json",JSON.stringify({execution:[{name:"multiply & store",backend:"headless",start:"start",stop:"done",measuredCycles:limit,cases:[{initial:{A:5},memory:{"$c000":40}},{initial:{A:2},registers:{A:16}}]}]}));
 const r=spawnSync(process.execPath,[path.resolve("dist/testRunner.js")],{cwd:p.dir,encoding:"utf8",env:{...process.env,DROPKICK_JUNIT:p.file("junit.xml")}});
 return JSON.parse(r.stdout);
 };
 const out=run(10);assert.equal(out.failed,0,JSON.stringify(out));assert.equal(out.total,2);
 assert.equal(out.tests[0].cycles,10);assert.equal(out.tests[0].coverage.length,4);
 assert.match(fs.readFileSync(p.file("junit.xml"),"utf8"),/multiply &amp; store/);
 assert.equal(run(9).failed,2);
});

test("profiles separate calls, frames, stack warnings and access counts",async()=>{
 const {summarize}=await import("../dist/test-lib/host.mjs");
 const trace=[[4096,6,[0,0,0,255],null,null,32,311],[8192,4,[0,0,0,12],53280,3,141,0],[8195,6,[0,0,0,12],null,null,96,0],[4099,2,[0,0,0,255],null,null,234,1]];
 const p=summarize(trace);
 assert.equal(p.total,18);assert.equal(p.routines[8192],10);assert.equal(p.calls["4096:8192"],1);
 assert.deepEqual(p.frames,[6,12]);assert.equal(p.memory[53280],1);assert.equal(p.stackWarnings.length,2);
});

test("sprite overlay and pixel navigation use VIC addressing",async()=>{
 const {assets}=await import("../dist/test-lib/host.mjs");
 const v=new Uint8Array(47);v[0]=24;v[1]=50;v[39]=7;
 const frame=assets.raster("Bitmap",new Uint8Array(8000));
 assets.overlay(frame,v,0,Uint8Array.of(128));assert.deepEqual(frame.pixels.slice(0,2),[7,0]);
 assert.equal(assets.pixelOffset("Sprites",24,1,192),67);
 assert.equal(assets.pixelOffset("Screen",8,3,320,Uint8Array.of(0,5)),43);
});

test("refactoring preview assembles in memory and shows optimization candidates",async t=>{
 const {transform,review}=await import("../dist/test-lib/host.mjs");
 const source="*=$1000\nlda #2\nlda #2\nsta $2000\nrts\nnop\nrts";
 const p=createProject(t,{"main.asm":source});
 const file=p.file("main.asm"),host=new DropkickWasmHost(process.cwd());
 t.after(()=>host.dispose());
 const run=text=>host.assemble(file,getDropkickConfig(),p.dir,undefined,false,{file,text});
 const before=await run(source);
 const results=review(before).map(r=>r.text).join(" ");
 assert.match(results,/Repeated immediate/);assert.match(results,/No direct path/);assert.match(results,/zero page/);
 for(const kind of ["constant","macro","subroutine"]){
 const start=source.indexOf(kind==="constant"?"2":"lda");
 const text=transform(source,start,kind==="constant"?start+1:source.indexOf("sta"),kind,"extracted");
 const after=await run(text);assert.ok(after.ok,JSON.stringify(after.diagnostics));
 if(kind==="subroutine")assert.equal(after.prg[2],32);else assert.deepEqual(after.prg,before.prg);
 }
 assert.equal(fs.readFileSync(file,"utf8"),source);
});

test("PRG comparison aligns payload bytes by load address",async()=>{
 const {changes}=await import("../dist/test-lib/host.mjs");
 const diff=changes(Uint8Array.of(0,16,1,2),Uint8Array.of(1,16,2,3));
 assert.deepEqual(diff.map(d=>d.address),[4096,4098]);
});

test("trace checks return addresses only for observed calls",async()=>{
 const {stackIssues}=await import("../dist/test-lib/host.mjs");
 const trace=[[4096,6,[0,0,0,255],null,null,32],[8192,6,[0,0,0,253],null,null,96],[4099,2,[0,0,0,255],null,null,234]];
 assert.deepEqual(stackIssues(trace),[]);
 trace[2][0]=42;
 assert.match(stackIssues(trace)[0],/expected return/);
 assert.deepEqual(stackIssues(trace.slice(1)),[]);
});

test("failed cases retain metrics and locations and invalid input replaces JUnit",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"main.asm":"*=$1000\nlda #2\nrts"});
 const run=text=>{
 p.write("dropkick.tests.json",text);
 const r=spawnSync(process.execPath,[path.resolve("dist/testRunner.js")],{cwd:p.dir,encoding:"utf8",env:{...process.env,DROPKICK_JUNIT:p.file("out.xml")}});
 return JSON.parse(r.stdout);
 };
 const spec=JSON.stringify({execution:[{name:"{test}",start:4096,stop:4098,backend:"headless",measuredCycles:2,cases:[{name:"same",registers:{A:2}},{name:"same",registers:{A:3}}]}]},null,2);
 const r=run(spec);assert.equal(r.failed,1);const b=r.tests[1];
 assert.equal(b.cycles,2);assert.equal(b.coverage.length,1);assert.ok(b.line>r.tests[0].line);
 assert.equal(spec.split("\n")[b.line][b.column],"{");
 assert.equal(run(spec.replace('"A": 3','"A": 2')).failed,0);
 assert.equal(run("{").failed,1);
 assert.match(fs.readFileSync(p.file("out.xml"),"utf8"),/failures="1"/);
});

test("patch rejects runtime divergence and protected addresses before writing",async()=>{
 const {patchRam,identity,geometry}=await import("../dist/test-lib/host.mjs");
 const client={banks:async()=>new Map([["ram",1]]),getMemory:async()=>Buffer.of(1),setMemory:async()=>assert.fail()};
 for(const [addr,reason] of [[4096,/executing/],[5000,/Runtime/],[0xd000,/Protected/]])await assert.rejects(patchRam(client,Uint8Array.of(addr&255,addr>>8,2),Uint8Array.of(addr&255,addr>>8,3),4096,async()=>{}),reason);
 const state={registers:{X:1},ram:[1]};
 assert.notEqual(identity("a",state),identity("b",state));
 assert.notEqual(identity("a",state),identity("a",{...state,ram:[2]}));
 assert.equal(geometry(true).width,65);
});

test("performance validates peak, payload, baseline and branch coverage",async()=>{
 const {spawnSync}=await import("node:child_process");
 const r=spawnSync(process.execPath,[path.resolve("dist/testRunner.js")],{cwd:"test/performance",encoding:"utf8"});
 const data=JSON.parse(r.stdout);assert.equal(data.failed,0,r.stdout);
 assert.deepEqual(data.tests[0].metrics.samples,[5,5,5]);assert.deepEqual(data.tests[0].metrics.delta,{cycles:0,bytes:0});
 assert.equal(data.tests[0].counts.branches[0].taken,true);
});

test("flow checks follow direct jumps and respect local suppression",async t=>{
 const {review}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"*=$1000\nsta $10\njmp next\nnext: sta $10\nclc\nsec // dropkick-ignore FLAG\npha\nrts"});
 const host=new DropkickWasmHost(process.cwd());t.after(()=>host.dispose());
 const result=await host.assemble(p.file("main.asm"),getDropkickConfig(),p.dir);
 assert.ok(result.ok);
 const notes=review(result).map(x=>x.text).join(" ");
 assert.match(notes,/STORE/);assert.match(notes,/STACK/);assert.doesNotMatch(notes,/FLAG/);
});

test("named targets override profile entries in both backends",async t=>{
 const p=createProject(t,{"dropkick.json":JSON.stringify({entry:"other.asm",targets:{intro:{entry:"intro.asm",output:"dist"}}}),"intro.asm":"*=$1000\nrts"});
 fake.state.settings.buildTarget="intro";
 assert.equal(getDropkickConfig().entryFile,"intro.asm");
 if(process.env.DROPKICK_TEST_CLI){
 const {execFileSync}=await import("node:child_process");
 execFileSync(process.env.DROPKICK_TEST_CLI,["--project",p.file("dropkick.json"),"--target","intro"]);
 assert.deepEqual([...fs.readFileSync(p.file("dist/intro.prg"))],[0,16,96]);
 }
});

test("seeded assembly cache invalidates edited sources and artifacts verify payload",async t=>{
 const {artifact,inspectArtifact}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"*=$1000\nlda #1"});
 const host=new DropkickWasmHost(process.cwd());t.after(()=>host.dispose());
 const cfg={...getDropkickConfig(),seed:42,incremental:true};
 const build=()=>host.assemble(p.file("main.asm"),cfg,p.dir);
 await build();assert.equal((await build()).reused,true);
 p.write("main.asm","*=$1000\nlda #2");const a=await build();assert.equal(a.reused,false);assert.equal(a.prg[3],2);
 const record=artifact(a,cfg,p.dir);assert.match(inspectArtifact(JSON.stringify(record)),/main.asm:2/);
 record.outputs[0].data="";assert.throws(()=>inspectArtifact(JSON.stringify(record)),/checksum/);
});

test("reference uses CPU metadata and warm timing omits graph rows",async()=>{
 const {reference,candidates,selectionTiming}=await import("../dist/test-lib/host.mjs");
 assert.ok(reference("_65c02").some(r=>r.label==="stz"));
 assert.ok(reference("_6502").some(r=>r.label===".byte"));
 assert.ok(!reference("_6502").some(r=>r.label==="stz"));
 const code=[{address:"$1000",mnemonic:"lda",mode:"ZeroPage",bytes:"a5 03",cycles:"3"}];
 assert.equal(candidates({snapshot:{blocks:[],emissions:code}},2)[0],4);
 const requests=[];const request=async r=>{requests.push(r.input);return {min:3,max:3}};
 await selectionTiming(request,code,code,[]);await selectionTiming(request,code,code,[]);
 assert.ok(requests[0].code);assert.equal(requests[1].code,undefined);
});

test("new include preview resolves unsaved files without writing either file",async t=>{
 const p=createProject(t,{"main.asm":"*=$1000\nlda #2\nrts"});
 const h=new DropkickWasmHost(process.cwd());t.after(()=>h.dispose());
 const file=p.file("main.asm"),cfg=getDropkickConfig();
 const before=await h.assemble(file,cfg,p.dir);
 const after=await h.assemble(file,cfg,p.dir,undefined,false,{file,text:'*=$1000\n#import "part.inc"\nrts',extra:{file:p.file("part.inc"),text:"lda #2\n"}});
 assert.deepEqual(after.prg,before.prg);assert.ok(!fs.existsSync(p.file("part.inc")));
});

test("project output is relative to dropkick.json even for nested entry files",async t=>{
 const p=createProject(t,{"dropkick.json":JSON.stringify({entry:"src/main.asm",output:"out"}),"src/main.asm":"*=$1000\nrts"});
 fake.state.settings.preferWasmBuild=true;
 assert.equal((await build(p,"src/main.asm")).prgPath,p.file("out/main.prg"));
});
test("zero offset branches use the observed condition",async t=>{
 const p=createProject(t,{"main.asm":"*=$1000\nstart: lda #0\nbne next\nnext: nop\ndone: rts","dropkick.tests.json":JSON.stringify({execution:[{name:"zero",start:"start",stop:"done",registers:{A:0},backend:"headless"}]})});
 const {spawnSync}=await import("node:child_process");
 const r=spawnSync(process.execPath,[path.resolve("dist/testRunner.js")],{cwd:p.dir,encoding:"utf8"});
 const b=JSON.parse(r.stdout).tests[0].counts.branches[0];assert.equal(b.taken,false);assert.equal(b.fallthrough,true);
});

test("every performance sample checks expectations, cancellation stops repeats",async t=>{
 const {execute,background}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"*=$1000\nlda #2\nrts"});
 const a=await assemble(p,"main.asm");assert.ok(Object.isFrozen(a.session.emissions[0]));
 const spec={start:4096,stop:4098,performance:{runs:2,maxCycles:3},registers:{A:1}};
 let n=0;
 const run=async()=>({registers:{A:++n},ram:[],trace:[],cycles:2});
 assert.match((await execute(spec,a,undefined,undefined,undefined,{run})).failure,/Run 2/);
 const c=new AbortController();n=0;
 await assert.rejects(execute(spec,a,undefined,undefined,c.signal,{run:()=>{c.abort();return run()}}),/abort/i);assert.equal(n,1);
 const controller=new AbortController();
 const pending=background({op:"version"},controller.signal);controller.abort();await assert.rejects(pending,/abort/i);
});

test("reverse navigation respects nested calls and recorded stores",async()=>{
 const {destination}=await import("../dist/test-lib/host.mjs");
 const trace=[32,32,141,96,96].map((op,i)=>[100+i,2,[],42,op===141?0:null,op]);
 assert.equal(destination(trace,"reverseOver"),0);
 assert.equal(destination(trace.slice(0,4),"reverseOut"),0);
 assert.equal(destination(trace,"reverseContinue",[101]),1);
 assert.equal(destination(trace,"lastWrite",[42]),2);
});

test("memory planning combines reservations, alignment, growth and budgets",async()=>{
 const {planMemory,placements}=await import("../dist/test-lib/host.mjs");
 const m=planMemory({blocks:[{start:4096,size:64,segment:"Code"}],emissions:[]},[{name:"ram",start:0,size:4100}],{Code:60},{Code:50});
 assert.equal(m.rows[0].delta,14);assert.match(m.warnings.join(" "),/overlaps.*VIC character ROM shadow.*exceeds budget/);
 const [p]=placements(m.gaps,256,256);assert.equal(p.start,4352);assert.equal(p.padding,192);
});

test("routine budgets detect raster deadlines, size growth and stale evaluations",async()=>{
 const {describeBudget,LatestJob}=await import("../dist/test-lib/host.mjs");
 const b={startLine:10,deadlineLine:11,bytes:12};
 assert.match(describeBudget("irq",b,60,64,12,false,62).text,/Δ \+2c.*missed by 1c/);
 assert.equal(describeBudget("irq",b,60,64,12,true).warning,false);
 assert.equal(describeBudget("irq",b,60,64,13,true).warning,true);
 const j=new LatestJob();let finish;
 const first=j.run(()=>new Promise(r=>finish=r));
 assert.equal(await j.run(async()=>2),2);finish(1);await assert.rejects(first,/abort/i);
});

test("goldens, masked snapshots, coverage, trends and explicitly approved baselines",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"main.asm":"*=$1000\nlda #2\nsta $10\nrts"});
 const spec={name:"cpu",start:4096,stop:4100,backend:"headless",snapshots:[{address:16,bytes:[18],mask:[15]}],performance:{baseline:"cpu"}};
 const run=(...args)=>{
 p.write("dropkick.tests.json",JSON.stringify({execution:[spec]}));
 return JSON.parse(spawnSync(process.execPath,[path.resolve("dist/testRunner.js"),...args],{cwd:p.dir,encoding:"utf8",env:{...process.env,DROPKICK_COVERAGE:"coverage.json",DROPKICK_TRENDS:"trends.jsonl"}}).stdout);
 };
 const a=run("--propose-baselines");assert.equal(a.failed,0,JSON.stringify(a));assert.ok(!fs.existsSync(p.file("dropkick.baselines.json")));
 spec.goldenSha256=a.tests[0].golden;assert.equal(run("--accept-baselines").failed,0);
 assert.equal(JSON.parse(fs.readFileSync(p.file("coverage.json"))).tests[0].statements.length,2);
 spec.goldenSha256="0".repeat(64);spec.snapshots[0].mask=[255];
 assert.match(run().tests[0].message,/Golden.*\n.*Memory/);
 assert.equal(fs.readFileSync(p.file("trends.jsonl"),"utf8").trim().split("\n").length,3);
 const original=fs.readFileSync(p.file("dropkick.baselines.json"),"utf8");
 p.write("dropkick.baselines.proposed.json",JSON.stringify({version:1,baselines:{cpu:{cycles:32,bytes:64}}}));
 assert.ok(run("--accept-baselines").failed);assert.equal(fs.readFileSync(p.file("dropkick.baselines.json"),"utf8"),original);
});

test("pixel edits preserve sprite padding and paired colors",async()=>{
 const {assets}=await import("../dist/test-lib/host.mjs");
 const b=new Uint8Array(128);b[63]=17;assets.editPixel(b,"Multicolor sprites",0,25,0,48,3);
 assert.equal(b[64],192);assert.equal(b[63],17);assets.editPixel(b,"Charset",0,7,0,8,1);assert.equal(b[0],1);
});
test("asset recipes assemble on both backends and track source files",async t=>{
 const {recipe,diskRecipe,compression}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"", "data.bin":"x".repeat(63),"demo.prg":Buffer.from([0,16,96])});
 const host=new DropkickWasmHost(process.cwd());t.after(()=>host.dispose());
 for(const mode of ["Pad sprites (63 → 64)","RLE","Strip PRG header","Invert character set","disk"]){
 const source=mode==="disk"?diskRecipe("d64","DEMO",[{file:"demo.prg",name:"START"}]):recipe("data.bin",mode);
 p.write("main.asm",source);const a=await assemble(p,"main.asm",host);assert.ok(a.ok,mode+JSON.stringify(a.diagnostics));
 const file=a.files[0];assert.ok(a.loadedFiles.length>=2);
 if(mode==="RLE")assert.equal(file.bytes.length,compression(Buffer.from("x".repeat(63))).size);
 if(process.env.DROPKICK_TEST_CLI){
 const {execFileSync}=await import("node:child_process");execFileSync(process.env.DROPKICK_TEST_CLI,["main.asm"],{cwd:p.dir});
 assert.deepEqual(fs.readFileSync(p.file(file.name)),Buffer.from(file.bytes));
 }
 }
});

test("migration detects entry, imports safe defaults and compares real KickAssembler when available",async t=>{
 const {scan,launch,compareKick}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"src/main.asm":'*=$1000\n#import "constants.asm"\nlda #value\nrts',"lib/constants.asm":".const value=42","KickAss.cfg":'-define DEMO -odir "build out"\n-plugin ignored'});
 const signal=new AbortController().signal;
 const r=await scan(p.dir,signal);assert.equal(r.entries[0].label.replaceAll("\\","/"),"src/main.asm");
 assert.equal(r.skipped.length,1);assert.deepEqual(r.settings.libDirs,["lib"]);assert.equal(r.settings.output,"build out");
 assert.equal(launch("main.asm").configurations[0].type,"dropkick-vice");
 if(process.env.DROPKICK_KICKASS_JAR){
 const host=new DropkickWasmHost(process.cwd());t.after(()=>host.dispose());
 const cfg={...getDropkickConfig(),libDirs:["lib"]};
 const a=await host.assemble(p.file("src/main.asm"),cfg,p.dir);
 const result=await compareKick(process.env.DROPKICK_KICKASS_JAR,p.dir,a,cfg,signal);
 assert.match(result.message,/matched all/);
 }
});

test("cancelled builds stop before creating output",async t=>{
 const p=createProject(t,{"main.asm":"*=$1000\nrts"});
 const h=new DropkickWasmHost(ROOT);t.after(()=>h.dispose());
 await assert.rejects(buildDropkickProject(p.file("main.asm"),getDropkickConfig(),h,{appendLine(){}},p.dir,AbortSignal.abort()),/abort/i);
 assert.ok(!fs.existsSync(p.file("build")));
});
test("worker runs measured headless tests and VICE screen headers are checked",async t=>{
 const {execute,screen}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"*=$1000\nlda #2\nrts"});
 const a=await assemble(p,"main.asm");
 const result=await execute({name:"cpu",start:4096,stop:4098,backend:"headless",registers:{A:2}},a,undefined,undefined,new AbortController().signal);
 assert.equal(result.cycles,2);assert.equal(result.failure,"");
 await assert.rejects(screen({sendCommand:async()=>({body:Buffer.alloc(24)})}),/Unsupported/);
});

test("project revisions isolate selected and cancelled runs and incomplete listings",async()=>{
 const {project,planMemory}=await import("../dist/test-lib/host.mjs");
 const p=project("/a","debug","game");p.tests={state:"Cancelled",revision:"a"};
 const build={id:"a",entry:"/a",profile:"debug",target:"game"};
 assert.equal(p.current(build).stale,false);assert.equal(p.current({...build,id:"b"}).stale,true);
 for(const q of [project("/b","debug","game"),project("/a","release","game"),project("/a","debug","demo")])assert.equal(q.tests,undefined);
 assert.throws(()=>planMemory({truncated:true,blocks:[],emissions:[]}),/Incomplete/);
});

test("shared Studio analysis handles banking, addressing changes and trace divergence",async()=>{
 const {banks,impact,divergence,relocation}=await import("../dist/test-lib/host.mjs");
 assert.equal(banks({port:52}).d000,"RAM");assert.match(banks({spriteAddresses:[3]}).info.at(-1),/unaligned/);
 const site={file:"a",line:1,address:"$00fc",mode:"Relative",bytes:"D0 02",cycles:"2–4"};
 assert.match(impact({emissions:[{...site,address:"$0100"}]},{emissions:[site]})[0].changes.join(),/crossing/);
 assert.equal(divergence([[1],[2]],[[1],[3]]),1);
 assert.match(relocation([site],256,1,512)[0],/range/);
});

test("trace export and raster accounting retain split-line instruction origins",async()=>{
 const {events,frameRows}=await import("../dist/test-lib/host.mjs");
 const steps=[[1,4,[0,1,2,255],53280,0,141,311,61,false,2],[4,2,[1,1,2,255],null,null,169,0,2,false,2]];
 const data=Array.from(events(steps,{revision:"r",standard:"PAL",origins:{1:{file:"a",line:4}}}),s=>JSON.parse(s));
 assert.equal(data[1].source.line,4);assert.deepEqual(data[2].changed,["A"]);
 assert.deepEqual(frameRows(steps,false).map(r=>[r.frame,r.line,r.cycles]),[[0,311,2],[1,0,4]]);
});

test("bookmark fixtures preserve inputs and expectations, replay checks image identity",async()=>{
 const {fixture,validateReplay,replay,screenDiff}=await import("../dist/test-lib/host.mjs");
 const state=(PC,A)=>({registers:{PC,A,X:1,Y:2,SP:255},ram:[1,A]});
 const t=fixture("one",state(4096,2),state(4097,3),1,1);
 assert.equal(t.initialMemory[1],2);assert.equal(t.snapshots[0].bytes[0],3);
 const bytes=Uint8Array.of(0,16,232,96);const r=replay(t,new Map(),bytes);validateReplay(r,bytes);
 bytes[2]++;assert.throws(()=>validateReplay(r,bytes),/changed/);
 assert.equal(screenDiff(Uint8Array.of(1,2),Uint8Array.of(1,3),2,1).changed,1);
});

test("hires reports 8x8 color conflicts and the RLE decoder measures real instructions",async()=>{
 const {benchmark,hires}=await import("../dist/test-lib/host.mjs");
 const pixels=new Uint8Array(64000);pixels[0]=1;pixels[1]=2;
 const h=hires(pixels);assert.equal(h.conflicts,1);assert.equal(h.bytes[0],128);
 const data=await benchmark(new Uint8Array(256).fill(15));assert.equal(data.packed,5);assert.ok(data.cycles>256*6);
 assert.equal((await benchmark(Uint8Array.from({length:300},(_,n)=>n))).packed,601);
});

test("portable CI kit runs without the extension and rejects version drift",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"main.asm":"*=$1000\n.assert \"one\",1,1\n.byte 1"});
 const run=(file,...args)=>JSON.parse(spawnSync(process.execPath,[file,...args],{cwd:p.dir,encoding:"utf8"}).stdout);
 const runner=path.resolve("dist/testRunner.js"),kit=p.file(".dropkick/dist/testRunner.js");
 assert.deepEqual(run(runner,"--init-ci").skipped,[]);
 assert.equal(run(kit,"--doctor").entries.length,1);
 assert.equal(run(kit,"--preset","dev").failed,0);
 const manifest=JSON.parse(fs.readFileSync(p.file("dropkick.studio.json")));
 assert.match(manifest.requires,/ \/ [a-f0-9]{64}$/);
 const legacy=manifest.requires.slice(0,-67);
 p.write("dropkick.studio.json",JSON.stringify({...manifest,requires:legacy}));
 assert.equal(run(kit,"--doctor").entries?.length,1,"legacy manifest");
 p.write("dropkick.studio.json",JSON.stringify({...manifest,requires:legacy+" / "+"0".repeat(64)}));
 assert.match(run(kit,"--doctor").error,/Project requires/);
 p.write("dropkick.studio.json",JSON.stringify(manifest));
 const portable=createProject(t,{"main.asm":"*=$1000\n.byte 1"});
 fs.renameSync(p.file(".dropkick/LICENSE"),p.file(".dropkick/LICENSE.txt"));
 const installed=spawnSync(process.execPath,[kit,"--init-ci"],{cwd:portable.dir,encoding:"utf8"});
 assert.equal(installed.status,0,installed.stdout);
 assert.ok(fs.existsSync(portable.file(".dropkick/LICENSE")));
 fs.renameSync(p.file(".dropkick/LICENSE.txt"),p.file(".dropkick/LICENSE"));
 assert.ok(run(runner,"--init-ci").skipped.length);
 p.write("dropkick.studio.json",'{"version":1,"requires":"old"}');
 assert.match(run(kit,"--doctor").error,/Project requires/);
});

test("failed baseline acceptance without tests preserves existing bytes",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"dropkick.baselines.json":"{}","dropkick.baselines.proposed.json":JSON.stringify({version:1,baselines:{new:{cycles:1,bytes:2}}})});
 const result=spawnSync(process.execPath,[path.resolve("dist/testRunner.js"),"--accept-baselines"],{cwd:p.dir,encoding:"utf8"});
 assert.equal(result.status,1);assert.match(result.stdout,/No tests discovered/);assert.equal(fs.readFileSync(p.file("dropkick.baselines.json"),"utf8"),"{}");
});
test("CLI and bundled Studio protocol return the same banking model",async t=>{
 if(!process.env.DROPKICK_TEST_CLI)return t.skip("optional native CLI");
 const {spawnSync}=await import("node:child_process");
 const {studio}=await import("../dist/test-lib/host.mjs");
 const data={port:55,ddr:47,cia:2,pointer:22};
 const result=spawnSync(process.env.DROPKICK_TEST_CLI,["--analyze"],{encoding:"utf8",input:JSON.stringify({op:"execution",input:{studio:"banking",version:1,...data}})});
 assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),studio("banking",data));
});

test("memory warnings follow the selected CPU and VIC banks", async()=>{
 const {banks,planMemory}=await import("../dist/test-lib/host.mjs");
 const map=banks({pointer:64,spriteAddresses:[4096]});
 assert.ok(map.bitmapShadow && map.screenShadow);
 assert.match(map.info.at(-1),/character ROM/);
 assert.deepEqual(planMemory({blocks:[{start:40960,size:10,segment:"A"}],emissions:[]},[],{},{},{port:53}).warnings,[]);
});

test("Studio drift warns in editor and updates portable tools without losing presets",async t=>{
 const {makeKit,engineVersion,preset,sessionFor}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"*=$1000\nnop","dropkick.studio.json":JSON.stringify({version:1,requires:"0.0.0 / analysis 5",default:"mine",presets:{mine:{video:"NTSC"}}})});
 const warnings=[];
 assert.equal(preset(p.dir,"",m=>warnings.push(m)).p.video,"NTSC");
 assert.equal(warnings.length,1);
 assert.throws(()=>preset(p.dir),/requires/);
 await makeKit(p.dir,path.resolve("."),{},true);
 assert.equal(preset(p.dir).key,"mine");
 assert.equal(JSON.parse(fs.readFileSync(p.file("dropkick.studio.json"))).requires,engineVersion());
 assert.ok(fs.existsSync(p.file(".dropkick/dist/testRunner.js")));
 const id=cfg=>sessionFor("a",cfg,{},new Uint8Array(),[],{blocks:[],emissions:[]}).id;
 assert.equal(id({}),id({vicePath:"changed",viceArgs:["-ntsc"]}));
 assert.notEqual(id({}),id({defines:["DEBUG"]}));
});
test("doctor diagnoses missing VICE and baseline rejections fail reports",async t=>{
 const {spawnSync}=await import("node:child_process");
 const p=createProject(t,{"main.asm":'*=$1000\n.assert "one",1,1\nnop',"dropkick.baselines.proposed.json":JSON.stringify({version:1,baselines:{new:{cycles:1,bytes:2}}})});
 const run=arg=>spawnSync(process.execPath,[path.resolve("dist/testRunner.js"),arg],{cwd:p.dir,encoding:"utf8",env:{...process.env,DROPKICK_VICE:"",DROPKICK_JUNIT:"results.xml",DROPKICK_ARTIFACT:"report.json"}});
 assert.equal(run("--accept-baselines").status,1);
 assert.match(fs.readFileSync(p.file("results.xml"),"utf8"),/No performance baselines tested/);
 assert.match(JSON.parse(fs.readFileSync(p.file("report.json"))).error,/No performance/);
 p.write("dropkick.tests.json",JSON.stringify({execution:[{name:"exec",start:4096,stop:4097,registers:{A:0}}]}));
 assert.equal(run("--needs-vice").stdout.trim(),"true");
 assert.match(run("--doctor").stdout,/DROPKICK_VICE/);
 const {workflow}=await import("../dist/test-lib/host.mjs");
 assert.ok(workflow.includes("needs.detect.outputs.vice") && workflow.includes("ubuntu-latest"));
 assert.ok(workflow.includes("brew install vice") && workflow.includes("DROPKICK_VICE="));
 p.write("dropkick.tests.json",JSON.stringify({execution:[]}));
 assert.equal(run("--needs-vice").stdout.trim(),"false");
});

test("trace stores resolve indexed pointers and RMW values",async()=>{
 const {access,indirectPointer,writtenValue}=await import("../dist/test-lib/host.mjs");
 assert.equal(indirectPointer([0x81,254],1),255);
 assert.equal(access([0x91,251],0,1,0xd3ff),0xd400);
 assert.equal(await writtenValue(0x91,{A:42}),42);
 assert.equal(await writtenValue(0xee,{},async()=>255),0);
 assert.equal(await writtenValue(0x87,{A:3,X:5}),1);
});

test("editor reports async webview errors and translates Unicode columns",async t=>{
 const {listen,toDiagnostic}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"😀nop"});
 const file=p.file("main.asm");
 fake.state.activeDocument=fake.openDocument(file,"😀nop");
 assert.equal(toDiagnostic({file,line:1,col:2,message:"bad"}).range.start.character,2);
 let invoke;
 listen({onDidReceiveMessage:callback=>invoke=callback},async()=>{throw Error("Pause VICE first")});
 invoke({});
 await waitFor("visible message",()=>fake.state.errors.includes("Pause VICE first"));
});

test("debug profile leaves the published failures and full report intact",async t=>{
 const {project}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":"*=$1000\nnop\nrts","dropkick.tests.json":JSON.stringify({execution:[{name:"exec",start:4096,stop:4097,backend:"headless",registers:{A:3}}]})},{entryFile:"main.asm"});
 fake.workspace.isTrusted=true;
 const ctx=extensionContext();
 t.after(()=>{delete fake.workspace.isTrusted;ctx.subscriptions.forEach(s=>s.dispose())});
 const {tests}=activate(ctx);
 const token={isCancellationRequested:false,onCancellationRequested:()=>({dispose(){}})};
 await tests.resolveHandler();
 await tests.run({profile:{kind:1}},token);
 const state=project(p.file("main.asm"));
 const report=state.tests;
 assert.equal(report.failed,1);
 await tests.run({profile:{kind:2}},token);
 assert.equal(fake.state.debugStarts.length,1);
 assert.equal(state.tests,report);
 assert.equal(state.tests.state,"Full");
 assert.equal(state.failures.length,1);
});
test("restricted workspaces never discover tools or register build commands",async t=>{
 const p=createProject(t,{"main.asm":"nop"});
 fake.workspace.isTrusted=false;
 t.after(()=>delete fake.workspace.isTrusted);
 const context=extensionContext();
 activate(context);
 t.after(()=>context.subscriptions.forEach(s=>s.dispose()));
 assert.equal(fake.state.commands["dropkick.build"],undefined);
 const {findDropkickCli}=await import("../dist/test-lib/host.mjs");
 assert.equal(await findDropkickCli({executablePath:process.execPath},p.dir),undefined);
});

test("editor worker restarts with last acknowledged unsaved buffers",async t=>{
 const {editorClient}=await import("../dist/test-lib/host.mjs");
 const project=createProject(t,{"dist/editorWorker.js":'const {parentPort}=require("node:worker_threads");let text;parentPort.on("message",({id,request:r})=>{if(r.op==="exit")process.exit(1);if(r.op==="update")text=r.text;parentPort.postMessage({id,result:text})});'});
 const ctx={...extensionContext(),extensionPath:project.dir};
 t.after(()=>ctx.subscriptions.forEach(s=>s.dispose()));
 const query=editorClient(ctx,{},()=>{});
 await query({op:"update",file:"main",text:"unsaved"});
 await assert.rejects(query({op:"exit"}),/worker stopped/);
 assert.equal(await query({op:"read"}),"unsaved");
});
test("kit rollback preserves tools, manifest and unexpected directories",async t=>{
 const {makeKit}=await import("../dist/test-lib/host.mjs");
 const manifest=JSON.stringify({version:1,requires:"earlier"});
 const p=createProject(t,{"dropkick.studio.json":manifest,".dropkick/dist/testRunner.js":"old",".dropkick/LICENSE/mine":"keep"});
 await assert.rejects(makeKit(p.dir,ROOT,{},true),/ordinary kit file/);
 assert.equal(fs.readFileSync(p.file(".dropkick/dist/testRunner.js"),"utf8"),"old");
 assert.equal(fs.readFileSync(p.file("dropkick.studio.json"),"utf8"),manifest);
 assert.ok(p.exists(".dropkick/LICENSE/mine"));
});

test("vendored engine source and public declarations match the wrapper",async()=>{
 const {DropkickWasm}=await import("../vendor/dropkick.mjs");
 assert.match(fs.readFileSync("vendor/SOURCE","utf8").trim(),/^[0-9a-f]{40}$/);
 const types=fs.readFileSync("vendor/dropkick.d.mts","utf8");
 for(const obj of [DropkickWasm,DropkickWasm.prototype]){
   for(const method of Object.getOwnPropertyNames(obj).filter(k=>!k.startsWith("_")&&k!=="constructor"&&typeof obj[k]==="function"))
     assert.ok(types.includes(method+"("),method);
 }
});

test("attached and prebuilt sessions keep live debugger controls",async()=>{
 const {project}=await import("../dist/test-lib/host.mjs");
 const state=project("game.asm");
 assert.ok(!state.debugMatches());
 assert.ok(state.debugMatches(undefined,"game.asm"));
 assert.ok(!state.debugMatches(undefined,"other.asm"));
 assert.ok(state.debugMatches("game.PRG","game.asm"));
 assert.ok(state.debugMatches("game.asm"));
 assert.equal(state.debugMatches("different.asm"),false);
});

test("closed import diagnostics count UTF-16 columns",async t=>{
 const {LiveChecks}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"lib.asm":"\ufeff😀nop"});
 let first;
 const checks=new LiveChecks({}, {},{clear(){},set(_,items){first=items[0]}},{});
 checks.setBuildDiagnostics([{file:p.file("lib.asm"),line:1,col:2,message:"bad"}]);
 await waitFor("closed file diagnostic",()=>!!first);
 assert.equal(first.range.start.character,2);
 checks.dispose();
});

test("execution settings invalidate VICE results independently of assembly",async()=>{
 const {project,executionKey}=await import("../dist/test-lib/host.mjs");
 const key=args=>executionKey({vicePath:"x64sc",viceArgs:args});
 const p=project("video.asm"),b={entry:"video.asm",id:"stable"};
 p.tests={revision:b.id,execution:key(["-pal"])};
 assert.ok(!p.current(b,key(["-pal","-warp"])).stale);
 for(const args of [["-ntsc"],["-model","drean"],["-ntscold"]]){
   assert.ok(p.current(b,key(args)).stale);
   assert.equal(p.current(b,key(args)).build,b);
 }
 for (const model of ["oldntsc","c64oldntsc"])assert.equal(key(["-model",model]),key(["-ntscold"]));
 for (const model of ["jap","ultimax"])assert.equal(key(["-model",model]),key(["-ntsc"]));
 assert.equal(key(["-model","pet64"]),key(["-pal"]));
 assert.notEqual(key(["-model","oldntsc"]),key(["-ntsc"]));
 p.tests={revision:b.id};
 assert.ok(!p.current(b,key(["-ntsc"])).stale);
});

test("Studio maps alternate video standards to VICE switches", async t => {
  const {engineVersion} = await import("../dist/test-lib/host.mjs");
  for (const [video,flag] of [["NTSC-OLD","-ntscold"],["PAL-N","-paln"]]) {
    const p = createProject(t, {
      "main.asm":"*=$1000\nnop",
      "dropkick.studio.json":JSON.stringify({
        version:1, requires:engineVersion(), default:"demo", presets:{demo:{video}},
      }),
    });
    const cfg = getDropkickConfig(fake.Uri.file(p.file("main.asm")));
    assert.equal(cfg.viceArgs.at(-1),flag);
  }
});

test("VICE 3.10 short border leaves the visible image intact", async () => {
  const { screen } = await import("../dist/test-lib/host.mjs");
  const read = body => screen({ sendCommand: async () => ({ body }) });
  const frame = Buffer.alloc(21 + 504 * 312);
  // Display Get header captured with the Homebrew 3.10 PAL build.
  Buffer.from("0d000000f8013801880033004001c8000840660200", "hex").copy(frame);
  frame[21 + 250 * 504 + 455] = 7;
  const full = await read(frame);
  assert.deepEqual([full.width, full.height, Buffer.from(full.indexed, "base64").at(-1)], [320, 200, 7]);
  assert.deepEqual(await read(frame.subarray(0, -4)), full);
  await assert.rejects(read(frame.subarray(0, -5)), /Unsupported/);
  frame.writeUInt16LE(184, 8);
  frame.writeUInt16LE(112, 10);
  await assert.rejects(read(frame.subarray(0, -4)), /Unsupported/);
  frame.writeUInt32LE(0xffffffff, 0);
  await assert.rejects(read(frame), /Unsupported/);
  await assert.rejects(read(Buffer.alloc(2)), /Unsupported/);
});

test("native saves follow imports only and failed saves stop builds",async t=>{
 const {saveDirtyDropkickDocs}=await import("../dist/test-lib/host.mjs");
 const p=createProject(t,{"main.asm":'#import "lib.asm"', "lib.asm":"rts","other.asm":"nop"});
 const saved=[];
 const dirty=name=>{const doc=fake.openDocument(p.file(name),"nop",true);doc.save=async()=>{saved.push(name);return true};return doc};
 const lib=dirty("lib.asm");dirty("other.asm");
 await saveDirtyDropkickDocs(p.file("main.asm"));
 assert.deepEqual(saved,["lib.asm"]);
 lib.save=async()=>false;
 await assert.rejects(saveDirtyDropkickDocs(p.file("main.asm")),/saving failed/);
});

test("native reports retain line tables, byte hashes and the exact engine",async t=>{
 const {engine,accepts}=await import("../dist/test-lib/host.mjs");
 assert.equal(engine().source.length,64);
 assert.ok(!accepts({...engine(),execution:0}));
 if(!process.env.DROPKICK_TEST_CLI)return t.skip("optional CLI");
 const p=createProject(t,{"main.asm":'*=$1000\n#import "lib.asm"\njsr foo',"lib.asm":"foo: rts"},{executablePath:process.env.DROPKICK_TEST_CLI});
 const result=await build(p,"main.asm");
 assert.equal(result.backend,"cli");
 assert.ok(result.assembly?.session);
 assert.equal(result.assembly.parsedSym.flat.get("foo"),4096);
 assert.equal(result.assembly.loadedFiles.length,2);
 assert.ok(result.assembly.lineTable().data.length);
 const wasm=await assemble(p,"main.asm");
 assert.deepEqual(result.assembly.snapshot.emissions,wasm.snapshot.emissions);
 assert.equal(result.assembly.session.id,wasm.session.id);
 assert.deepEqual(result.prgBytes,wasm.prg);
 p.write("main.asm","*=$1000\nlda #noSuch");
 const bad=await build(p,"main.asm");
 assert.equal(bad.ok,false);assert.equal(bad.diagnostics[0].code,"UnknownSymbol");
 p.write("main.asm",NAMED_FILES);
 const named=await build(p,"main.asm");
 assert.equal(named.assembly.prg,undefined);
 assert.equal(named.assembly.files.length,2);
});

test("installer validates both binaries before switching and leaves the previous pair intact",async t=>{
 const {installPair}=await import("../dist/test-lib/host.mjs");
 const {createHash}=await import("node:crypto");
 const p=createProject(t,{}),names=["dropkick","dropkick-lsp"].map(n=>n+(process.platform==="win32"?".exe":""));
 const hashes={};
 names.forEach(n=>{p.write(n,n);hashes[n]=createHash("sha256").update(n).digest("hex")});
 p.write("manifest.json",JSON.stringify({platform:process.platform,arch:process.arch,version:"demo",hashes}));
 const first=await installPair(p.dir,p.file("store"),"demo");
 await assert.rejects(installPair(p.dir,p.file("store"),"other"),/platform/);
 p.write(names[1],"damaged");
 await assert.rejects(installPair(p.dir,p.file("store"),"demo"),/Checksum/);
 assert.equal(fs.readFileSync(first.server,"utf8"),names[1]);
 assert.equal(fs.readdirSync(p.file("store")).length,1);
});

test("Studio next actions follow project, build, failure and debugger context",async()=>{
 const {contextualActions}=await import("../dist/test-lib/host.mjs");
 const actions=(...args)=>contextualActions(...args).map(a=>a.action);
 assert.ok(actions(false,false,0,0,false).includes("dropkick.onboard"));
 assert.ok(actions(true,false,1,0,false).includes("dropkick.explain"));
 assert.ok(actions(true,false,0,1,true).includes("workbench.view.testing"));
 assert.ok(actions(true,true,0,0,true).includes("dropkick.profile"));
 assert.ok(actions(true,false,0,0,true).includes("dropkick.runVice"));
});

test("on-save filters dependencies, including missing files, and compares peak metrics",async()=>{
 const {affected,summarizeOutcome:summarize,explainIssue}=await import("../dist/test-lib/host.mjs");
 const deps=new Set(["shared.inc"]);
 assert.ok(affected("demo","root",deps,["shared.inc"]));
 assert.ok(!affected("demo","root",deps,["other.inc"]));
 assert.ok(affected("demo","root",deps,[path.join("root","dropkick.tests.json")]));
 assert.equal(summarize({passed:false,metrics:{max:13,bytes:4}},{passed:true,cycles:10,bytes:6}).label,"New failure · 13 cycles (+3) · 4 bytes (-2)");
 assert.match(explainIssue("Branch target out of range (-130 bytes)","bne loop"),/2 bytes.*\n\n    beq dkSkip/);
 assert.doesNotMatch(explainIssue("Branch target out of range (150 bytes)","bra target"),/dkSkip/);
});

test("trace hints distinguish indexed reads from stores, stalls and interrupted branches",async()=>{
 const {opportunities,ImportCache}=await import("../dist/test-lib/host.mjs");
 const step=(pc,op,mem=null,irq=false)=>[pc,44,[0,3,7],mem,null,op,0,0,irq];
 const rows=opportunities([step(100,0xbd,0x1202),step(100,0xbd,0x1203),step(103,0x99,0x1200),step(255,0xd0),step(250,0xd0,null,true),step(258,0x60)]);
 assert.deepEqual(rows.filter(r=>r.penalty).map(r=>[r.address,r.penalty]),[[100,1],[255,1]]);
 const cache=new ImportCache(1);
 const refs=cache.read("a",'#import "foo.asm"');
 assert.equal(cache.read("a",'#import "foo.asm"'),refs);
 assert.deepEqual(cache.read("b",'#import "bar.asm"'),["bar.asm"]);
 assert.notEqual(cache.read("a",'#import "foo.asm"'),refs);
});

test("comparison tolerances are numeric and output acceptances require exact hashes",async()=>{
 const {near,policy}=await import("../dist/test-lib/host.mjs");
 assert.ok(near("1.2345","1.2346",.001));assert.ok(!near("x1","x2",5));
 assert.throws(()=>policy({floatTolerance:-1}));
 assert.throws(()=>policy({accepted:[{file:"game.prg",reason:"anything"}]}));
});
test("real 5.25 comparison includes named files, D64, seed and errors",{skip:!process.env.DROPKICK_KICKASS_JAR},async t=>{
 const {compareKick}=await import("../dist/test-lib/host.mjs");
 const h=new DropkickWasmHost(ROOT);t.after(()=>h.dispose());
 for(const source of [NAMED_FILES,'.disk [filename="test.d64",name="TEST",id="42"] { [name="PART",segments="A"] }\n.segment A [start=$1000]\n.fill 80,i','*=$1000\nstart: .fill 32,floor(random()*256)\n.print 1.234','*=$1000\nlda #noSuch']){
 const p=createProject(t,{"main.asm":source});
 const cfg={...getDropkickConfig(),strictKickass:true,seed:42};
 const a=await h.assemble(p.file("main.asm"),cfg,p.dir);
 const run=()=>compareKick(process.env.DROPKICK_KICKASS_JAR,p.dir,a,cfg,new AbortController().signal);
 const r=await run();assert.ok(r.ok,r.report);
 assert.equal(a.ok,!source.includes("noSuch"));
 if(source===NAMED_FILES){a.files[1].bytes[2]^=1;const changed=await run();assert.ok(!changed.ok);assert.match(changed.report,/data.prg.*offset 2/);
 const {createHash}=await import("node:crypto");
 const hash=()=>createHash("sha256").update(a.files[1].bytes).digest("hex");
 const dropkick=hash();a.files[1].bytes[2]^=1;const kick=hash();
 p.write("dropkick.compatibility.json",JSON.stringify({accepted:[{file:a.files[1].name,dropkick,kick,reason:"test fixture"}]}));
 assert.equal((await run()).ok,false,"obsolete exception must fail");
 a.files[1].bytes[2]^=1;
 const accepted=await run();assert.ok(accepted.ok,accepted.report);assert.match(accepted.report,/test fixture/);
 }
 if(source.includes("test.d64"))assert.match(r.report,/PART/);
 assert.equal(fs.readFileSync(p.file("main.asm"),"utf8"),source);
 }
});

test("rapid saves run checks once and leave external VICE tests opt-in", async t => {
  const {registerTests} = await import("../dist/test-lib/host.mjs");
  const p = createProject(t, {
    "main.asm": '*=$1000\n.assert "check",1,1\nstart: nop\ndone: rts',
    "dropkick.tests.json": JSON.stringify({execution:[
      {name:"external",backend:"vice",start:"start",stop:"done",measuredCycles:4}
    ]}),
  }, {"tests.onSave":true});
  const ctx=extensionContext();
  const host=new DropkickWasmHost(ROOT);
  const old=fake.workspace.isTrusted;
  fake.workspace.isTrusted=true;
  t.after(()=>{
    fake.workspace.isTrusted=old;
    ctx.subscriptions.forEach(s=>s.dispose());
    host.dispose();
  });
  const tests=registerTests(ctx,host);
  const doc={uri:fake.Uri.file(p.file("main.asm"))};
  fake.state.listeners.save(doc);
  fake.state.listeners.save(doc);
  await waitFor("on-save results",()=>tests.results.at(-1)?.status==="end"||fake.state.errors.length);
  assert.deepEqual(fake.state.errors,[]);
  assert.deepEqual(tests.results.map(r=>r.status),["started","passed","skipped","end"]);
});

test("native and WASM agree on workspace imports and inactive inputs", async t => {
  if (!process.env.DROPKICK_TEST_CLI) return t.skip("optional CLI");
  const p = createProject(t, {
    "src/main.asm": '*=$1000\n#if UNUSED\n#import "unused.asm"\n#endif\n#import "lib.asm"\n.print "done"',
    "unused.asm":"nop", "lib.asm":"nop", "fallback/lib.asm":"nop"
  }, {executablePath:process.env.DROPKICK_TEST_CLI, libDirs:["fallback"]});
  const lib=fake.openDocument(p.file("lib.asm"),"rts",true);
  lib.save=async()=>{p.write("lib.asm",lib.getText());return true};
  const native=await build(p,"src/main.asm");
  const wasm=await assemble(p,"src/main.asm");
  assert.deepEqual([...native.prgBytes],[0,16,96]);
  assert.deepEqual(native.assembly.snapshot.emissions,wasm.snapshot.emissions);
  assert.deepEqual(native.assembly.inputHashes,wasm.inputHashes);
  assert.equal(native.assembly.session.id,wasm.session.id);
  assert.equal(native.assembly.log,wasm.log);
  assert.ok(native.assembly.lineTable().files.includes(p.file("lib.asm").replaceAll("\\","/")));
});

test("strict segment-only projects without a file have no synthetic PRG", async t=>{
  const p=createProject(t,{"main.asm":'.segmentdef Code [start=$1000]\n.segment Code\nstart: rts'},{strictKickass:true});
  const a=await assemble(p,"main.asm");
  assert.ok(a.ok);
  assert.equal(a.prg,undefined);
  if(process.env.DROPKICK_KICKASS_JAR){
    const {compareKick}=await import("../dist/test-lib/host.mjs");
    const result=await compareKick(process.env.DROPKICK_KICKASS_JAR,p.dir,a,getDropkickConfig(),new AbortController().signal);
    assert.ok(result.ok,result.report);
  }
});

test("on-save preferences belong to settings and VICE is machine-only",()=>{
  const {contributes}=JSON.parse(fs.readFileSync(path.join(ROOT,"package.json")));
  for(const [key,scope] of [["dropkick.tests.onSave","resource"],["dropkick.tests.viceOnSave","machine"]]){
    assert.equal(contributes.configuration.properties[key]?.scope,scope);
    assert.equal(contributes.configuration.properties[key].default,false);
    assert.equal(contributes.debuggers[0].configurationAttributes.launch.properties[key],undefined);
  }
});

test("report parsing can fall back but a changed output must block launch",async()=>{
  const {inspectReport,OutputIntegrityError}=await import("../dist/test-lib/host.mjs");
  const warnings=[];
  const warn=m=>warnings.push(m);
  assert.equal(await inspectReport(async()=>JSON.parse("invalid"),warn),undefined);
  assert.match(warnings[0],/report unavailable/);
  await assert.rejects(inspectReport(async()=>{throw new OutputIntegrityError("changed")},warn),/changed/);
  assert.equal(warnings.length,1);
});

test("opening a saved binary import preserves BOM and legacy bytes", async (t) => {
  const p = createProject(t, {
    "main.asm": '*=$1000\n.import binary "bom.txt"\n.import binary "latin.txt"',
    "bom.txt": "\ufeffABC",
    "latin.txt": Buffer.from([0xe5, 0xe4, 0xf6]),
  });
  const expected = [0, 0x10, 0xef, 0xbb, 0xbf, 65, 66, 67, 0xe5, 0xe4, 0xf6];
  const host = new DropkickWasmHost(ROOT);
  t.after(() => host.dispose());
  assert.deepEqual([...(await assemble(p, "main.asm", host)).prg], expected);
  fake.openDocument(p.file("bom.txt"), "ABC");
  fake.openDocument(p.file("latin.txt"), "åäö");
  assert.deepEqual([...(await assemble(p, "main.asm", host)).prg], expected);
});

test("explicit entry selection skips siblings but still rejects misspellings", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const source = "*=$1000\nstart: nop\ndone: rts";
  const p = createProject(t, { "one.asm": source, "two.asm": source });
  const run = (other, ...args) => {
    const execution = ["one.asm", other].map((entry) => ({
      entry, name: entry, start: "start", stop: "done", maxCycles: 2,
    }));
    p.write("dropkick.tests.json", JSON.stringify({ execution }));
    const r = spawnSync(process.execPath, [path.resolve("dist/testRunner.js"), ...args], {
      cwd: p.dir, encoding: "utf8",
    });
    return JSON.parse(r.stdout);
  };
  assert.equal(run("two.asm").total, 2);
  const selected = run("two.asm", "one.asm");
  assert.equal(selected.failed, 0, selected.error);
  assert.deepEqual(selected.tests.map((test) => test.name), ["one.asm"]);
  p.write("main.asm", source);
  assert.equal(run("two.asm", "one.asm").failed, 0);
  p.write("dropkick.json", JSON.stringify({ entry: "main.asm" }));
  assert.equal(run("two.asm", "one.asm").failed, 0);
  assert.match(run("typo.asm", "one.asm").error, /Unmatched test entry/);
});

test("5.25 preserves print boundaries and seed offsets in nested imports",
  { skip: !process.env.DROPKICK_KICKASS_JAR }, async (t) => {
    const { compareKick } = await import("../dist/test-lib/host.mjs");
    const host = new DropkickWasmHost(ROOT);
    t.after(() => host.dispose());
    for (const body of ['.printnow @"early\\nnext"\n.printnow ""\n.print @"later\\nlast"', '#import "bad.asm"', '.print ""', '.print @"first\\nsecond\\n  indented\\n"\n.print "last"', '#import "other/main.asm"']) {
      const p = createProject(t, {
        "src/main.asm": "*=$1000\nrts\n" + body,
        "src/other/main.asm": "lda missing",
        "lib/bad.asm": "lda missing",
      });
      const cfg = { ...getDropkickConfig(), strictKickass: true, seed: 1, libDirs: ["lib"] };
      const a = await host.assemble(p.file("src/main.asm"), cfg, p.dir);
      const compare = () => compareKick(process.env.DROPKICK_KICKASS_JAR, p.dir, a, cfg, new AbortController().signal);
      assert.equal(a.ok, !body.startsWith("#"));
      const r = await compare();
      assert.ok(r.ok, r.report);
      if (body.includes("second")) {
        a.log = a.log.replace("second", "different");
        assert.match((await compare()).message, /Print 2/);
      }
    }
  });

test("an indexed 65C02 ADC in decimal mode exceeds an eight-cycle budget", async (t) => {
  const { execute } = await import("../dist/test-lib/host.mjs");
  const p = createProject(t, { "main.asm": ".cpu _65c02\n*=$1000\nstart: sed\nldx #0\nadc $2000,x\ndone: rts" });
  const a = await assemble(p, "main.asm");
  const result = await execute({ name: "decimal", start: "start", stop: "done", maxCycles: 8 }, a);
  assert.match(result.failure, /Worst path 9 cycles exceeds 8/);
});
