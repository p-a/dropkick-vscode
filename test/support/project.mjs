import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fake } from "../../dist/test-lib/host.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** A temporary folder with `files`, and a VS Code stand-in that knows nothing yet. */
export function createProject(t, files, settings = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dropkick-test-")));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = (name) => path.join(dir, name);
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content);
  };
  Object.entries(files).forEach(([name, content]) => write(name, content));
  Object.assign(fake.state, {
    settings,
    projectSettings: {},
    documents: [],
    activeDocument: undefined,
    folder: dir,
    commands: {},
    providers: {},
    listeners: {},
    debugStarts: [],
    output: [],
    errors: [],
    inputs: [],
    prompts: [],
  });
  fake.state.diagnostics.clear();
  return { dir, file, write, exists: (name) => fs.existsSync(file(name)) };
}

/** What VS Code gives to the extension. `secrets` are what it has stored. */
export const extensionContext = (secrets = {}) => ({
  extensionPath: ROOT,
  subscriptions: [],
  secrets: {
    get: async (key) => secrets[key],
    store: async (key, value) => void (secrets[key] = value),
    delete: async (key) => void delete secrets[key],
  },
});

export async function waitFor(what, condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = condition();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export function fakeCli(project, files = {}, stderr = "", code = 0) {
  project.write(
    "cli.fixture.cjs",
    `
    const fs=require("node:fs"), path=require("node:path");
    const args=process.argv.slice(2);
    fs.writeFileSync("args.txt",args.join("\\n"));
    const out=args[args.indexOf("-odir")+1];
    for(const [name,data] of Object.entries(${JSON.stringify(files)})){
      const file=path.join(out,name);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,data);
    }
    process.stderr.write(${JSON.stringify(stderr)});
    process.exitCode=${code};
  `,
  );
  fs.chmodSync(project.file("cli.fixture.cjs"), 0o755);
  fake.state.settings.executablePath = "./cli.fixture.cjs";
}
