import type { DropkickConfig } from "./config";
import { createHash } from "node:crypto";
import type { AssemblySnapshot } from "../vendor/dropkick.mjs";
export type BuildSession = Readonly<{
  id: string;
  entry: string;
  target?: string;
  profile?: string;
  bytes: number;
  emissions: AssemblySnapshot["emissions"];
  blocks: AssemblySnapshot["blocks"];
  truncated: boolean;
}>;
export function sessionFor(
  entry: string,
  options: Partial<DropkickConfig>,
  inputs: Record<string, string>,
  prg: Uint8Array,
  files: { name: string; bytes: Uint8Array }[],
  snapshot: AssemblySnapshot,
): BuildSession {
  const {
    profile,
    buildTarget,
    strictKickass,
    seed,
    cmdLineVars,
    defines,
    libDirs,
    plugins,
    allowExecPlugins,
  } = options;
  const assembly = {
    profile,
    buildTarget,
    strictKickass,
    seed,
    cmdLineVars,
    defines,
    libDirs,
    plugins,
    allowExecPlugins,
  };
  const hash = createHash("sha256")
    .update(JSON.stringify([entry, assembly, Object.entries(inputs).sort(), prg.length]))
    .update(prg);
  for (const file of files) hash.update(JSON.stringify([file.name, file.bytes.length])).update(file.bytes);
  for (const rows of [snapshot.emissions, snapshot.blocks]) {
    rows.forEach(Object.freeze);
    Object.freeze(rows);
  }
  return Object.freeze({
    id: hash.digest("hex"),
    entry,
    target: options.buildTarget,
    profile: options.profile,
    bytes: prg.length,
    emissions: snapshot.emissions,
    blocks: snapshot.blocks,
    truncated: snapshot.truncated,
  });
}
