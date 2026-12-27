// Node scripts need an explicit interpreter on Windows. Only the test bundle uses this adapter.
export * from "child_process";
import { spawn as run } from "child_process";
export function spawn(file, args, options) {
  return file.endsWith(".fixture.cjs")
    ? run(process.execPath, [file, ...args], options)
    : run(file, args, options);
}
