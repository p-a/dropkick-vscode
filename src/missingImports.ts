import * as path from "node:path";
import { normalizePosixPath, ParsedDiagnostic } from "./diagnosticsParser";
import { findSourceImports } from "./symbolIndex";

/** As the bundled assembler and the CLI say it */
const MISSING_FILE_RE = /^(?:File not found: |Could not read ')(.+?)(?:': .*)?$/;

/**
 * Dropkick reports a missing `#import` in the file that isn't there. Move those errors to the
 * line that imports it, which it finds by following the imports from `entryPath`.
 */
export async function locateMissingImports(
  items: ParsedDiagnostic[],
  entryPath: string,
  searchDirs: string[],
  readText: (file: string) => Promise<string | undefined>,
): Promise<ParsedDiagnostic[]> {
  // Other missing files, such as those of `.import binary`, already have the right place
  const isMissing = ({ file, message }: ParsedDiagnostic): boolean =>
    normalizePosixPath(MISSING_FILE_RE.exec(message)?.[1] ?? "") === file;
  if (!items.some(isMissing)) {
    return items;
  }

  const importers = new Map<string, Pick<ParsedDiagnostic, "file" | "line" | "col">>();
  const seen = new Set<string>();
  const queue = [normalizePosixPath(entryPath)];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const text = seen.has(file) ? undefined : await readText(file);
    seen.add(file);
    findSourceImports(text ?? "").forEach((ref) => {
      [path.dirname(file), ...searchDirs]
        .map((dir) => normalizePosixPath(path.resolve(dir, ref.path)))
        .forEach((target) => {
          queue.push(target);
          if (!importers.has(target)) {
            importers.set(target, { file, line: ref.line + 1, col: ref.startCol + 1 });
          }
        });
    });
  }
  return items.map((item) =>
    isMissing(item) ? { ...item, ...importers.get(item.file) } : item,
  );
}
