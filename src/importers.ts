import * as fs from "node:fs/promises";
import * as path from "node:path";
import { extractSourceImports } from "./symbolIndex";

const SOURCE_EXTENSIONS = new Set([".asm", ".s", ".lib", ".inc"]);
const MAX_SOURCE_FILES = 300;
const MAX_SOURCE_BYTES = 1024 * 1024;

/** `dir` and the folders above it, up to and including `root`. Only `dir` if it isn't in `root`. */
function foldersUpTo(dir: string, root: string | undefined): string[] {
  const relative = root === undefined ? ".." : path.relative(root, dir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return [dir];
  }
  const depth = relative === "" ? 0 : relative.split(path.sep).length;
  return Array.from({ length: depth + 1 }, (_, up) => path.resolve(dir, ...Array(up).fill("..")));
}

async function readSource(file: string): Promise<string | undefined> {
  try {
    const { size } = await fs.stat(file);
    return size <= MAX_SOURCE_BYTES ? await fs.readFile(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Find the program that `file` is a part of: a source file that imports it, directly or through
 * other files, and that nothing else imports. Looks in the folder of `file` and those above it,
 * up to `root`, and at `moreSources`.
 */
export async function findImportingProgram(
  file: string,
  root: string | undefined,
  libDirs: string[] = [],
  moreSources: string[] = [],
): Promise<string | undefined> {
  const listings = await Promise.all(
    foldersUpTo(path.dirname(file), root).map(async (dir) =>
      (await fs.readdir(dir).catch(() => [])).map((name) => path.join(dir, name)),
    ),
  );
  const nearSources = listings
    .flat()
    .filter((name) => SOURCE_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .slice(0, MAX_SOURCE_FILES);
  const sources = Array.from(new Set([...nearSources, ...moreSources]));

  const known = new Map<string, Promise<boolean>>();
  const isFile = (candidate: string): Promise<boolean> => {
    const result =
      known.get(candidate) ??
      fs.stat(candidate).then(
        (stat) => stat.isFile(),
        () => false,
      );
    known.set(candidate, result);
    return result;
  };
  /** The file that Dropkick uses for an import: the first one there is in its search order. */
  const resolveImport = async (name: string, dirs: string[]): Promise<string | undefined> => {
    const candidates = dirs.map((dir) => path.resolve(dir, name));
    const exists = await Promise.all(candidates.map(isFile));
    return candidates.find((_, i) => exists[i]);
  };

  const imports = await Promise.all(
    sources.map(async (source) => {
      const dirs = [path.dirname(source), ...(root ? [root] : []), ...libDirs];
      const names = extractSourceImports((await readSource(source)) ?? "");
      return {
        source,
        targets: new Set(await Promise.all(names.map((name) => resolveImport(name, dirs)))),
      };
    }),
  );

  const seen = new Set([file]);
  const queue = [file];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const importers = imports
      .filter(({ source, targets }) => source !== current && targets.has(current))
      .map(({ source }) => source);
    if (importers.length === 0 && current !== file) {
      return current;
    }
    const unseen = importers.filter((source) => !seen.has(source));
    unseen.forEach((source) => seen.add(source));
    queue.push(...unseen);
  }
  return undefined;
}
