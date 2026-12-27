import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";
import { hex } from "./hardware";
type Monitor = Pick<ViceBinaryMonitorClient, "getMemory" | "setMemory" | "banks">;
export async function patchRam(
  client: Monitor,
  old: Uint8Array,
  next: Uint8Array,
  pc: number,
  commit: () => Promise<void>,
) {
  if (old.length !== next.length || old.length < 3 || old[0] !== next[0] || old[1] !== next[1])
    throw Error("Changed load range. Restart required.");
  const bank = (await client.banks()).get("ram");
  if (bank === undefined) throw Error("Missing RAM bank");
  const load = old[0] + old[1] * 256;
  if (load + old.length - 2 > 65536) throw Error("PRG extends past RAM");
  const edits: { addr: number; before: Uint8Array; after: Uint8Array }[] = [];
  for (let n = 2; n < old.length;) {
    if (old[n] === next[n]) {
      n++;
      continue;
    }
    const start = n;
    while (n < old.length && old[n] !== next[n]) {
      const a = load + n - 2;
      if (
        a < 512 ||
        a >= 0xfffa ||
        (a >= 0xd000 && a < 0xe000) ||
        (a >= pc && a <= pc + 2) ||
        (a >= 0x314 && a <= 0x333)
      )
        throw Error("Protected or executing address " + hex(a));
      n++;
    }
    const addr = load + start - 2,
      before = old.slice(start, n);
    const live = await client.getMemory(addr, addr + before.length - 1, 0, bank, false);
    if (!Buffer.from(before).equals(live))
      throw Error("Runtime changes at " + hex(addr) + " — restart required");
    edits.push({ addr, before, after: next.slice(start, n) });
  }
  const written: typeof edits = [];
  async function write(addr: number, data: Uint8Array) {
    await client.setMemory(addr, data, 0, bank, false);
    if (!Buffer.from(data).equals(await client.getMemory(addr, addr + data.length - 1, 0, bank, false)))
      throw Error("RAM verification failed at " + hex(addr));
  }
  try {
    for (const edit of edits) {
      written.push(edit);
      await write(edit.addr, edit.after);
    }
    await commit();
  } catch (e) {
    const failures = [];
    for (const edit of written.reverse())
      try {
        await write(edit.addr, edit.before);
      } catch (err) {
        failures.push(err);
      }
    if (failures.length) throw Error("Rollback failed. Restart VICE. " + failures.join(" "));
    throw e;
  }
  return edits.reduce((total, e) => total + e.before.length, 0);
}
