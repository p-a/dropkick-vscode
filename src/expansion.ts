import type { TextEditor } from "vscode";
import type { Ready, Row } from "./inspection";
import { decode, pc } from "./execution";
import { hex } from "./memoryMap";
import { callers, selection } from "./timing";
import { disassemble6502 } from "./disasm6502";
import * as path from "node:path";

export function generated(program: Ready, editor?: TextEditor): Row[] {
  const code = editor ? selection(program, editor, false) : program.snapshot.emissions;
  const rows: Row[] = [];
  if (program.snapshot.truncated) rows.push({ text: "Instruction trace truncated at 65,536 emissions." });
  const counts = new Map<string, number>();
  for (const i of code) {
    const key = i.file + ":" + i.line;
    const run = (counts.get(key) ?? 0) + 1;
    counts.set(key, run);
    const {bytes} = decode(i);
    const decoded = disassemble6502(bytes, pc(i), 1)[0];
    const asm =
      decoded?.bytes.length === bytes.length && decoded.text.split(/\s/)[0].toLowerCase() === i.mnemonic
        ? decoded.text
        : i.mnemonic + "  " + (i.mode ?? "");
    rows.push({
      origin: i,
      text:
        i.address +
        "   " +
        i.bytes.padEnd(17) +
        asm.padEnd(22) +
        "  " +
        path.basename(i.file) +
        ":" +
        (i.line + 1) +
        "   #" +
        run,
    });
    callers(program, i).forEach((origin) =>
      rows.push({ origin, text: "         called from " + origin.file + ":" + (origin.line + 1) }),
    );
  }
  return rows;
}

export function assembledBytes(program: Ready): Row[] {
  return program.snapshot.blocks.flatMap((origin) => {
    if (origin.virtual) return [];
    const rows: Row[] = [{ origin, text: origin.segment + "  " + origin.name + "  " + origin.size + " B" }];
    for (let n = 0; n < origin.bytes.length; n += 32) {
      rows.push({
        origin,
        text:
          hex(origin.start + n / 2) +
          "   " +
          origin.bytes
            .slice(n, n + 32)
            .match(/../g)
            ?.join(" "),
      });
    }
    if (origin.size * 2 > origin.bytes.length)
      rows.push({ text: "Byte preview limited to 1 MiB per assembly." });
    return rows;
  });
}
