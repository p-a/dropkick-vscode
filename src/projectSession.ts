import { ntscArgs } from "./viceProcess";
import type { DropkickConfig } from "./config";
import { normalizePosixPath } from "./diagnosticsParser";
import type { BuildSession } from "./buildSession";
export function executionKey(cfg: Pick<DropkickConfig, "viceArgs" | "vicePath">) {
  return JSON.stringify([ntscArgs(cfg.viceArgs), cfg.vicePath]);
}
export function projectKey(entry: string, profile?: string, target?: string) {
  return JSON.stringify([normalizePosixPath(entry), profile ?? "", target ?? ""]);
}
export type TestReport = {
  revision?: string;
  execution?: string;
  state: "Running" | "Cancelled" | "Full" | "Selected" | "Error";
  passed: number;
  failed: number;
  lines: Set<string>;
  regressions: string[];
};
class RecentEntries<T> extends Map<string, T> {
  override set(key: string, value: T): this {
    this.delete(key);
    if (this.size >= 64) this.delete(this.keys().next().value!);
    return super.set(key, value);
  }
}

export class ProjectSession {
  tests?: TestReport;
  failures: { file: string; line: number; message: string }[] = [];
  builds<T extends { entry: string; target?: string; profile?: string }>(items: T[]) {
    return items.filter((b) => projectKey(b.entry, b.profile, b.target) === this.key);
  }
  debugMatches(program?: string, owner?:string) {
    const source=program && !/[.]prg$/i.test(program) ? program : owner;
    return !!source && normalizePosixPath(source) === JSON.parse(this.key)[0];
  }

  timing?: { revision: string; rows: string[]; locations: { label: string; file: string; line: number }[] };
  constructor(readonly key: string) {}
  current(build?: BuildSession, execution?: string) {
    const valid =
      build && projectKey(build.entry, build.profile, build.target) === this.key ? build : undefined;
    return {
      build: valid,
      stale:
        !!this.tests &&
        (!valid ||
          valid.id !== this.tests.revision ||
          (this.tests.execution !== undefined && this.tests.execution !== execution)),
      timing: valid && this.timing?.revision === valid.id ? this.timing.rows : [],
    };
  }
}
const sessions = new RecentEntries<ProjectSession>();
export function project(entry: string, profile?: string, target?: string) {
  const key = projectKey(entry, profile, target);
  const state = sessions.get(key) ?? new ProjectSession(key);
  sessions.set(key, state);
  return state;
}
