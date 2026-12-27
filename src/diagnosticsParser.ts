import type { DropkickDiagnostic } from "../vendor/dropkick.mjs";

export type DiagnosticLevel = "error" | "warning" | "info";

export interface ParsedDiagnostic {
  code?: string;
  severity: DiagnosticLevel;
  file: string;
  /** 1-based line number */
  line: number;
  /** 1-based column number */
  col: number;
  message: string;
  isExecPluginNotice?: boolean;
}

const DIAGNOSTIC_LINE_RE = /^(Error|Warning)\s+\((.+?):(\d+):(\d+)\):\s*(.*)$/;
const UNKNOWN_PLUGIN_RE = /^Unknown modifier plugin '([^']+)'/;
const EXEC_PLUGIN_HINT =
  "live WASM diagnostics skipped; use native Dropkick CLI build to run exec plugins.";
const EXEC_PLUGIN_WASM_RE = /External exec plugin '[^']+' is not available in WebAssembly/i;

export function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function normalizeDiagnostic(item: ParsedDiagnostic, fallbackFile: string): ParsedDiagnostic {
  const isExecPluginNotice = EXEC_PLUGIN_WASM_RE.test(item.message);
  return {
    ...item,
    file: normalizePosixPath(item.file && item.file !== "<input>" ? item.file : fallbackFile),
    line: Math.max(1, item.line || 1),
    col: Math.max(1, item.col || 1),
    severity: isExecPluginNotice ? "info" : item.severity,
    message: isExecPluginNotice ? item.message + " — " + EXEC_PLUGIN_HINT : item.message,
    isExecPluginNotice,
  };
}

export function fromWasmDiagnostic(
  { column, ...item }: DropkickDiagnostic,
  fallbackFile: string,
): ParsedDiagnostic {
  return normalizeDiagnostic({ ...item, col: column }, fallbackFile);
}

/** Keep macro call sites attached to the diagnostic that produced them. */
export function parseDiagnostics(rawOutput: string, fallbackFile: string): ParsedDiagnostic[] {
  return rawOutput.split(/\r?\n/).reduce<ParsedDiagnostic[]>((items, raw) => {
    const line = raw.trimEnd();
    if (!line) return items;
    const match = DIAGNOSTIC_LINE_RE.exec(line);
    if (match) {
      const [, severity, file, row, col, message] = match;
      items.push(normalizeDiagnostic({
        severity: severity === "Warning" ? "warning" : "error",
        file, line: Number(row), col: Number(col), message,
      }, fallbackFile));
    } else if (items.length && line.trimStart().startsWith("called at ")) {
      items[items.length - 1].message += "\n" + line.trim();
    } else {
      items.push({
        severity: "error", file: normalizePosixPath(fallbackFile), line: 1, col: 1,
        message: line.trim(),
      });
    }
    return items;
  }, []);
}

/** Uses of `execPlugins` are only a limit of the live checks and not an error in the source. */
export function softenExecPluginErrors(
  items: ParsedDiagnostic[],
  execPlugins: string[],
): ParsedDiagnostic[] {
  return items.map((item) => {
    const name = UNKNOWN_PLUGIN_RE.exec(item.message)?.[1];
    return name !== undefined && execPlugins.includes(name)
      ? {
          ...item,
          severity: "info" as const,
          message: `Plugin '${name}' runs an external program — ${EXEC_PLUGIN_HINT}`,
          isExecPluginNotice: true,
        }
      : item;
  });
}

/** The warnings in the output of a build that succeeded, which can also hold other text. */
export function parseWarnings(rawOutput: string, fallbackFile: string): ParsedDiagnostic[] {
  return parseDiagnostics(rawOutput, fallbackFile).filter((item) => item.severity === "warning");
}
