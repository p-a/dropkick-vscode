import { needsExecution } from "./executionTest";
import { engineVersion, makeKit } from "./kit";
import { artifact } from "./artifact";
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { specification, discover, version } from "./projectModel";
import * as path from "node:path";
import { collect, Outcome } from "./assemblyTests";
import { getDropkickConfig } from "./config";
import { DropkickWasmHost } from "./wasmHost";
async function main() {
  const host = new DropkickWasmHost(path.dirname(__dirname));
  try {
    const tests: Outcome[] = [];
    const builds = [];
    let approved:
      { version: number; baselines: Record<string, { cycles: number; bytes: number }> } | undefined;
    let error: string | undefined;
    try {
      const args = process.argv.slice(2);
      if (args[0] === "--preset") {
        args.shift();
        const name = args.shift();
        if (!name) throw Error("Provide preset name");
        process.env.DROPKICK_PRESET = name;
      }
      const config = getDropkickConfig();
      if (config.profileError) throw Error(config.profileError);
      if (args[0] === "--doctor" || args[0]==="--needs-vice") {
        let required=false;
        const suites = await discover(process.cwd(), config);
        if (!suites.length) throw Error("No entries discovered");
        for (const s of suites) {
          await readFile(s.entry);
          const spec = await readFile(path.join(s.root, "dropkick.tests.json"), "utf8").catch((e) => {
            if (e.code !== "ENOENT") throw e;
            return undefined;
          });
          if (
            spec !== undefined &&
            specification(spec, s).some((t) => t.backend !== "headless" && needsExecution(t))
          ) {
            required=true;
            if(args[0]==="--needs-vice")continue;
            if (!process.env.DROPKICK_VICE)
              throw Error(
                "VICE tests require DROPKICK_VICE. Install VICE and configure the executable on this runner.",
              );
            await access(process.env.DROPKICK_VICE, constants.X_OK);
          }
        }
        if(args[0]==="--needs-vice"){console.log(required);return;}
        console.log(
          JSON.stringify({
            version: engineVersion(),
            entries: suites.map((s) => s.entry),
            profile: config.profile,
            target: config.buildTarget,
            studio: config.studio,
            vice: !!process.env.DROPKICK_VICE,
          }),
        );
        return;
      }
      if (args[0] === "--init-ci") {
        const skipped = await makeKit(process.cwd(), path.dirname(__dirname), {
          ...config.studio,
          profile: config.profile,
          target: config.buildTarget,
        });
        console.log(JSON.stringify({ skipped }));
        return;
      }
      const proposed = "dropkick.baselines.proposed.json",
        file = "dropkick.baselines.json";
      const propose = args.includes("--propose-baselines"),
        accept = args.includes("--accept-baselines");
      if (propose && accept) throw Error("Review the proposal before accepting");
      if (accept) {
        const candidate = JSON.parse(await readFile(proposed, "utf8"));
        if (
          candidate.version !== 1 ||
          !candidate.baselines ||
          Array.isArray(candidate.baselines) ||
          !Object.keys(candidate.baselines).length ||
          !Object.values(candidate.baselines).every(
            (v) =>
              v &&
              typeof v === "object" &&
              "cycles" in v &&
              "bytes" in v &&
              [v.cycles, v.bytes].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0),
          )
        )
          throw Error("Invalid baseline proposal");
        approved = candidate;
      }
      const files = args.filter((f) => !["--propose-baselines", "--accept-baselines"].includes(f));

      for (const model of await discover(process.cwd(), config, files)) {
        const suite = await collect(host, model);
        const start = tests.length;
        for (const item of suite.cases)
          tests.push(
            await suite.run(
              item,
              process.env.DROPKICK_VICE,
              undefined,
              propose,
              !!process.env.DROPKICK_COVERAGE,
              approved,
            ),
          );
        if (process.env.DROPKICK_ARTIFACT && suite.assembly.ok)
          builds.push(
            artifact(
              suite.assembly,
              model.config,
              model.root,
              tests.slice(start).map(({ name, passed, cycles, message, ...other }) => ({
                name,
                passed,
                cycles,
                message,
                ...Object.fromEntries(
                  Object.entries(other).filter(([k]) =>
                    ["counts", "metrics", "differential", "golden", "frames", "display", "stopLine"].includes(
                      k,
                    ),
                  ),
                ),
              })),
            ),
          );
      }
      if (!tests.length) throw Error("No tests discovered");
      if (approved && tests.every((t) => t.passed)) {
        const tested = new Set(tests.flatMap((t) => (t.baselineName ? [t.baselineName] : [])));
        if (!tested.size) throw Error("No performance baselines tested");
        const old = await readFile("dropkick.baselines.json", "utf8")
          .then((text) => JSON.parse(text).baselines)
          .catch((e) => {
            if (e.code !== "ENOENT") throw e;
            return {};
          });
        for (const key of new Set([...Object.keys(old), ...Object.keys(approved.baselines)])) {
          if (!tested.has(key) && JSON.stringify(old[key]) !== JSON.stringify(approved.baselines[key]))
            throw Error("Untested baseline change: " + key);
        }

        const file = "dropkick.baselines.json",
          temp = file + "." + process.pid + ".tmp";
        await writeFile(temp, JSON.stringify(approved, null, 2) + "\n", { flag: "wx" });
        await rename(temp, file);
      }
      if (propose) {
        if (tests.some((t) => !t.passed)) throw Error("Fix failures before proposing baselines");
        const entries = new Map<string, { cycles: number; bytes: number }>();
        for (const t of tests)
          if (t.baselineName && t.metrics) {
            if (entries.has(t.baselineName)) throw Error("Duplicate baseline " + t.baselineName);
            entries.set(t.baselineName, { cycles: t.metrics.max, bytes: t.metrics.bytes });
          }
        if (!entries.size) throw Error("No named performance cases");
        const old = await readFile(file, "utf8")
          .then((s) => JSON.parse(s))
          .catch((e) => {
            if (e.code !== "ENOENT") throw e;
            return { version: 1, baselines: {} };
          });
        if (old.version !== 1 || !old.baselines) throw Error("Invalid existing baselines");
        const tmp = proposed + "." + process.pid + ".tmp";
        await writeFile(
          tmp,
          JSON.stringify(
            { version: 1, baselines: { ...old.baselines, ...Object.fromEntries(entries) } },
            null,
            2,
          ) + "\n",
          { flag: "wx" },
        );
        await rename(tmp, proposed);
      }
      if (process.env.DROPKICK_COVERAGE)
        await writeFile(
          process.env.DROPKICK_COVERAGE,
          JSON.stringify({
            version,
            tests: tests.map((t) => ({
              name: t.name,
              statements: t.statements ?? [],
              branches: t.counts?.branches ?? [],
            })),
          }),
        );
      if (process.env.DROPKICK_TRENDS)
        await appendFile(
          process.env.DROPKICK_TRENDS,
          JSON.stringify({
            version,
            date: new Date().toISOString(),
            commit: process.env.GITHUB_SHA,
            profile: config.profile,
            target: config.buildTarget,
            tool: engineVersion(),
            tests: tests
              .filter((t) => t.metrics)
              .map((t) => ({ name: t.name, passed: t.passed, metrics: t.metrics })),
          }) + "\n",
        );
    } catch (e) {
      error = String(e);
      tests.push({
        id: "configuration",
        file: path.resolve("dropkick.tests.json"),
        line: 0,
        name: "Test configuration",
        passed: false,
        message: error,
      });
    }
    const failed = tests.filter((t) => !t.passed).length;
    if (process.env.DROPKICK_JUNIT) {
      const esc = (s: string) =>
        s
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
      const body = tests
        .map(
          (t) =>
            '<testcase name="' +
            esc(t.name) +
            '" file="' +
            esc(t.file) +
            '" line="' +
            (t.line + 1) +
            '">' +
            (t.passed ? "" : "<failure>" + esc(t.message) + "</failure>") +
            "</testcase>",
        )
        .join("");
      await writeFile(
        process.env.DROPKICK_JUNIT,
        '<testsuite name="Dropkick" tests="' +
          tests.length +
          '" failures="' +
          failed +
          '">' +
          body +
          "</testsuite>",
      );
    }
    if (process.env.DROPKICK_ARTIFACT)
      await writeFile(
        process.env.DROPKICK_ARTIFACT,
        JSON.stringify(builds.length === 1 && !error ? builds[0] : { version: 1, builds, error }),
      );
    console.log(JSON.stringify({ version, error, total: tests.length, failed, tests }));
    if (!tests.length || failed) process.exitCode = 1;
  } finally {
    host.dispose();
  }
}
main().catch((e) => {
  console.log(JSON.stringify({ error: String(e) }));
  process.exitCode = 1;
});
