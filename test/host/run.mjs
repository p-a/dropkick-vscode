import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const { VSCODE_BIN, DROPKICK_LSP } = process.env;
if (!VSCODE_BIN) throw Error("Set VSCODE_BIN to the editor executable");
const backends = ["", ...(DROPKICK_LSP ? [resolve(DROPKICK_LSP)] : []), null];
for (const server of backends) {
  const restricted = server === null;
  const temp = mkdtempSync(join(tmpdir(), "dropkick-host-"));
  try {
    const workspace = join(temp, "workspace");
    cpSync(join(here, "fixture"), workspace, { recursive: true });
    mkdirSync(join(temp, "user/User"), { recursive: true });
    writeFileSync(
      join(temp, "user/User/settings.json"),
      JSON.stringify({
        "security.workspace.trust.startupPrompt": "never",
        "dropkick.languageServer.path": server ?? "",
        "dropkick.tests.onSave": true,
        "dropkick.format.enabled": true,
        "dropkick.inlayHints.machineCode": true,
        "dropkick.inlayHints.addresses": true,
        "dropkick.inlayHints.cycles": true,
      }),
    );
    const result = spawnSync(
      VSCODE_BIN,
      [
        "--user-data-dir=" + join(temp, "user"),
        "--extensions-dir=" + join(temp, "extensions"),
        "--disable-extensions",
        ...(restricted ? [] : ["--disable-workspace-trust"]),
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-updates",
        "--disable-gpu",
        "--extensionDevelopmentPath=" + resolve(here, "../.."),
        "--extensionTestsPath=" + join(here, restricted ? "restricted.cjs" : "providers.cjs"),
        workspace,
      ],
      { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (result.error || result.status !== 0 || !result.stdout.includes("DROPTEST passed")) {
      console.error(result.stdout, result.stderr);
      throw result.error ?? new Error("Editor checks failed");
    }
    console.log("Passed", restricted ? "Restricted Mode" : server || "WASM");
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
