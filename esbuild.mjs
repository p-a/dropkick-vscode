import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

/** @type {esbuild.BuildOptions} */
const extensionConfig = {
  entryPoints: ["src/extension.ts", "src/assemblerWorker.ts", "src/editorWorker.ts"],
  bundle: true,
  outdir: "dist",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node20",
  sourcemap: true,
  logLevel: "info",
};

/** @type {esbuild.BuildOptions} */
const coreTestBundleConfig = {
  entryPoints: [
    "src/diagnosticsParser.ts",
    "src/symbolIndex.ts",
    "src/viceSymbols.ts",
    "src/ultimate64.ts",
    "src/disasm6502.ts",
    "src/viceBinaryMonitor.ts",
    "src/lineMap.ts",
    "src/importers.ts",
    "src/missingImports.ts",
  ],
  bundle: true,
  outdir: "dist/test-lib",
  outExtension: { ".js": ".mjs" },
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: true,
  logLevel: "info",
};

/** The modules that use the VS Code API, with a stand-in for it. */
/** @type {esbuild.BuildOptions} */
const hostTestBundleConfig = {
  entryPoints: ["test/support/host.ts"],
  bundle: true,
  outfile: "dist/test-lib/host.mjs",
  alias: { "node:child_process":"./test/support/process.mjs", vscode: "./test/support/vscode.mjs" },
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: true,
  logLevel: "info",
};

const runnerConfig={...extensionConfig,entryPoints:["src/testRunner.ts"],external:[],alias:{vscode:"./src/runnerWorkspace.ts"}};
if (watch) {
  await (await esbuild.context(runnerConfig)).watch();
  const ctx = await esbuild.context(extensionConfig);
  await ctx.watch();
  console.log("[esbuild] watching extension...");
} else {
  await Promise.all([
    esbuild.build(extensionConfig),
    esbuild.build(runnerConfig),
    esbuild.build(coreTestBundleConfig),
    esbuild.build(hostTestBundleConfig),
  ]);
}
