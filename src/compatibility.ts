import * as fs from "node:fs/promises";
import * as path from "node:path";
import { digest } from "./artifact";
import { diskIndex } from "./buildViews";
import { parseSymFile } from "./viceSymbols";
import { LineMap } from "./lineMap";
import type { WasmAssembleResult } from "./wasmHost";
type Exception = { file: string; dropkick: string; kick: string; reason: string };
export function policy(value: any) {
  const { floatTolerance = 0, accepted = [] } = value ?? {};
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !["floatTolerance", "accepted"].includes(k)) ||
    !Number.isFinite(floatTolerance) ||
    floatTolerance < 0 ||
    !Array.isArray(accepted) ||
    accepted.some(
      (r) =>
        !r ||
        typeof r.file !== "string" ||
        !r.file ||
        typeof r.reason !== "string" ||
        !r.reason.trim() ||
        ![r.dropkick, r.kick].every((h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h)),
    )
  )
    throw Error("Invalid dropkick.compatibility.json");
  return { floatTolerance: floatTolerance as number, accepted: new Set<Exception>(accepted) };
}
export function near(a: string, b: string, tolerance: number) {
  const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;
  return (
    a === b ||
    (tolerance > 0 && decimal.test(a) && decimal.test(b) && Math.abs(Number(a) - Number(b)) <= tolerance)
  );
}
export async function compareOutputs(
  root: string,
  entry: string,
  out: string,
  output: string,
  a: WasmAssembleResult,
  failed: boolean,
  seeded: boolean,
) {
  const rules = policy(
    JSON.parse(
      await fs.readFile(path.join(root, "dropkick.compatibility.json"), "utf8").catch((e) => {
        if (e.code === "ENOENT") return "{}";
        throw e;
      }),
    ),
  );
  const details: string[] = [],
    issues: string[] = [];
  let origin: ReturnType<LineMap["locate"]>,
    bytes = 0;
  const diagnostics = a.diagnostics.filter((d) => d.severity === "error" || d.severity === "warning");
  const ref = [...output.matchAll(/^(Error|Warning): (.*)\r?\nat line (\d+), column (\d+) in (.*)$/gm)];
  // The JAR reports relative imports from its copied entry and library
  // imports as absolute paths. Compare the same relative path on each side.
  const relative = (base: string, file: string) => path.relative(path.dirname(base), file).split(path.sep).join("/");
  const places = ref.map(([, level, , line, col, file]) => {
    const name = relative(entry, path.resolve(path.dirname(entry), file.trim().replaceAll("\\", "/")));
    return [level.toLowerCase(), name, Number(line) - (seeded && name === path.basename(entry) ? 1 : 0), Number(col)];
  });
  const positions = diagnostics.map((d) => [d.severity, relative(a.entryPath, d.file), d.line, d.col]);
  if (!a.ok || failed || ref.length || positions.length) {
    details.push(
      "Dropkick diagnostics",
      ...diagnostics.map((d) => d.file + " " + d.line + ":" + d.col + " " + d.message),
      "KickAssembler diagnostics",
      ...ref.map((r) => r[0]),
    );
    if (failed === a.ok || (!a.ok && !ref.length) || JSON.stringify(places) !== JSON.stringify(positions))
      issues.push("Diagnostic severity, location or build status differs");
    if (failed) details.push(output.slice(-3000));
  }
  if (a.ok && !failed) {
    const sym = path.parse(entry).name + ".sym";
    const files = new Set(
      (await fs.readdir(out, { recursive: true, withFileTypes: true }))
        .filter((f) => f.isFile())
        .map((f) =>
          path
            .relative(out, path.join(f.parentPath ?? f.path, f.name))
            .split(path.sep)
            .join("/"),
        ),
    );
    if (files.delete(sym)) {
      const symbols = parseSymFile(await fs.readFile(path.join(out, sym), "utf8")).flat;
      for (const name of new Set([...symbols.keys(), ...a.parsedSym.flat.keys()])) {
        const actual = a.parsedSym.flat.get(name),
          expected = symbols.get(name);
        if (actual !== expected) issues.push("Symbol " + name + " · " + actual + " vs " + expected);
      }
      details.push(symbols.size + " reference symbols");
    } else if (a.parsedSym.flat.size) issues.push("Missing reference symbols");
    const outputs = a.files.map((f, index) => ({ ...f, index }));
    if (a.prg) outputs.unshift({ name: "reference.prg", bytes: a.prg, index: -1 });
    for (const { name, bytes: data, index } of outputs) {
      const key = name.replaceAll("\\", "/");
      if (!files.delete(key)) {
        issues.push("Missing KickAssembler output " + name);
        continue;
      }
      const other = await fs.readFile(path.join(out, key));
      bytes += data.length;
      const hash = digest(data),
        reference = digest(other);
      const prg = /\.prg$/i.test(name) && data.length >= 2;
      const start = prg ? data[0] + 256 * data[1] : 0;
      details.push(
        name + " · " + data.length + " bytes" + (prg ? " · load $" + start.toString(16) : "") + " · " + hash,
      );
      if (/\.d64$/i.test(name)) {
        const left = diskIndex(name, data),
          right = diskIndex(name, other);
        for (const key of new Set([...left.keys(), ...right.keys()]))
          details.push("  " + key + (left.get(key) === right.get(key) ? " matched" : " changed"));
      }
      if (hash === reference) continue;
      details.push("KickAssembler SHA256 " + reference);
      const allowed = [...rules.accepted].find(
        (r) => r.file === name && r.dropkick === hash && r.kick === reference,
      );
      if (allowed) {
        details.push("Accepted difference · " + allowed.reason);
        rules.accepted.delete(allowed);
        continue;
      }
      let n = 0;
      while (n < Math.min(data.length, other.length) && data[n] === other[n]) n++;
      issues.push(
        name +
          " · first difference at offset " +
          n +
          " · " +
          (data[n] ?? "EOF") +
          " vs " +
          (other[n] ?? "EOF"),
      );
      const table = a.lineTable?.(index);
      if (prg && n >= 2 && table) origin ??= new LineMap(table).locate(start + n - 2);
    }
    for (const file of files) issues.push("Unexpected reference output " + file);
    const counts = a.snapshot?.logLineCounts;
    const actual = a.log || counts ? a.log.split(/\r?\n/) : [];
    // KickAssembler prefixes each print once. Its continuation lines can be
    // blank, indented, or even look like the start of the output summary.
    const printed: string[] = [];
    const lines = output.split(/\r?\n/);
    let message = 0;
    for (let n = 0; n < lines.length; n++) {
      // .printnow runs during resolution and uses three spaces per message.
      const prefix = lines[n] === "Output pass" ? "  " : /^flex pass \d+$/.test(lines[n]) ? "   " : undefined;
      if (!prefix) continue;
      while (lines[n + 1]?.startsWith(prefix)) {
        printed.push(lines[++n].slice(prefix.length));
        const count = counts?.[message++] ?? 1;
        for (let j = 1; j < count && n + 1 < lines.length; j++) printed.push(lines[++n]);
      }
    }
    for (let n = 0; n < Math.max(actual.length, printed.length); n++) {
      if (actual[n] === printed[n]) continue;
      if (near(actual[n], printed[n], rules.floatTolerance))
        details.push("Within numeric tolerance · " + actual[n] + " vs " + printed[n]);
      else issues.push("Print " + (n + 1) + " · " + actual[n] + " vs " + printed[n]);
    }
    const layout = [
      ...(output.split(/^Memory Map\r?$/m)[1] ?? "").matchAll(/^\s*\$([\da-f]+)-\$([\da-f]+) .+$/gim),
    ].map((m) => [parseInt(m[1], 16), parseInt(m[2], 16)]);
    const blocks =
      a.snapshot?.blocks.filter((b) => b.size && !b.virtual).map((b) => [b.start, b.start + b.size - 1]) ??
      [];
    if (
      (layout.length || blocks.length) &&
      !a.snapshot?.truncated &&
      JSON.stringify(layout.sort()) !== JSON.stringify(blocks.sort())
    )
      issues.push("Memory ranges differ");
    details.push("Memory ranges (Dropkick / KickAssembler)", JSON.stringify(blocks), JSON.stringify(layout));
  }
  for (const r of rules.accepted) issues.push("Unused acceptance for " + r.file);
  const message = issues.length
    ? issues.length + " differences · " + issues[0]
    : failed
      ? "KickAssembler 5.25 matched diagnostic positions"
      : details.some((d) => d.startsWith("Accepted"))
        ? "Compared with accepted differences"
        : "KickAssembler 5.25 matched all " + bytes + " output bytes";
  return { message, origin, report: [message, ...issues, ...details].join("\n"), ok: !issues.length };
}
