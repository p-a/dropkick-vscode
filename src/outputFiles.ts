import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface OutputFile {
  /** Absolute path */
  file: string;
  data: Uint8Array | string;
}

/** Identifies an existing file whatever its path looks like (links, upper and lower case). */
async function fileId(file: string): Promise<string | undefined> {
  const stat: BigIntStats | undefined = await fs.stat(file, { bigint: true }).catch(() => undefined);
  return stat && `${stat.dev}:${stat.ino}`;
}

/** The real path of a file that does not have to exist yet. Unset if a link leads nowhere. */
async function realPath(file: string): Promise<string | undefined> {
  const real = await fs.realpath(file).catch(() => undefined);
  if (real !== undefined) {
    return real;
  }
  const isBrokenLink = await fs.lstat(file).then(() => true, () => false);
  const parent = path.dirname(file);
  if (isBrokenLink || parent === file) {
    return undefined;
  }
  const realParent = await realPath(parent);
  return realParent && path.join(realParent, path.basename(file));
}

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  return relative !== "" && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
}

/**
 * Write the outputs of a build into `dir`, by the same rules as the native CLI: names come from
 * the source, so they must not lead out of `dir`, and no output may replace a file that the
 * build read or another output. Nothing is written if a check fails.
 */
export async function writeOutputFiles(
  dir: string,
  outputs: OutputFile[],
  inputs: string[],
): Promise<void> {
  const nameOf = (file: string): string => path.relative(dir, file) || file;
  const realDir = await fs.realpath(dir);
  const realFiles = await Promise.all(outputs.map(({ file }) => realPath(file)));
  const outside = outputs.find(({ file }, i) => {
    const real = realFiles[i];
    return !isInside(dir, file) || real === undefined || !isInside(realDir, real);
  });
  if (outside) {
    throw new Error(`The output file '${nameOf(outside.file)}' is outside the output folder`);
  }

  const inputIds = new Set(await Promise.all(inputs.map(fileId)));
  const ids = await Promise.all(outputs.map(({ file }) => fileId(file)));
  const overInput = outputs.find((_, i) => ids[i] !== undefined && inputIds.has(ids[i]));
  if (overInput) {
    throw new Error(
      `The output file '${nameOf(overInput.file)}' would overwrite a file that the build reads`,
    );
  }

  const keys = outputs.map((_, i) => ids[i] ?? realFiles[i]);
  const duplicate = outputs.find((_, i) => keys.indexOf(keys[i]) !== i);
  const twice = (file: string): Error =>
    new Error(`Two outputs have the same name: '${nameOf(file)}'`);
  if (duplicate) {
    throw twice(duplicate.file);
  }

  const written = new Set<string | undefined>();
  for (const { file, data } of outputs) {
    // Names that only differ in upper and lower case can be the same file once it exists
    const id = await fileId(file);
    if (id !== undefined && written.has(id)) {
      throw twice(file);
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
    written.add(await fileId(file));
  }
}
