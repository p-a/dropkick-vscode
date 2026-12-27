import * as vscode from "vscode";
import type { MappedLocation } from "./lineMap";
import type { ViceBinaryMonitorClient } from "./viceBinaryMonitor";

export const vectors = [
  { name: "IRQ", address: 0xfffe },
  { name: "NMI", address: 0xfffa },
  { name: "RESET", address: 0xfffc },
] as const;
export const hooks = [
  { name: "IRQ hook", address: 0x0314, vector: "IRQ", rom: 0xff48 },
  { name: "BRK hook", address: 0x0316, vector: "IRQ", rom: 0xff48 },
  { name: "NMI hook", address: 0x0318, vector: "NMI", rom: 0xfe43 },
] as const;
export type Hook = (typeof hooks)[number]["name"];
type Vector = (typeof vectors)[number]["name"];
export type CpuTarget = "PC" | Vector | Hook;
type Reader = Pick<ViceBinaryMonitorClient, "getMemory">;

const commands: Record<CpuTarget, string> = {
  "IRQ hook": "dropkick.goToIrqHook",
  "BRK hook": "dropkick.goToBrkHook",
  "NMI hook": "dropkick.goToNmiHook",
  PC: "dropkick.goToPc",
  IRQ: "dropkick.goToIrq",
  NMI: "dropkick.goToNmi",
  RESET: "dropkick.goToReset",
};
export const jumpContext = (name: CpuTarget) => ({ __vscodeVariableMenuContext: commands[name] });

export function irqBits(n: number) {
  return (
    ["raster", "sprite/background", "sprite/sprite", "light pen"]
      .filter((_, bit) => n & (1 << bit))
      .join(", ") || "none"
  );
}

export async function readHooks(client: Reader) {
  const data = await client.getMemory(0x314, 0x319, 0, 0, false);
  if (data.length !== 6) throw Error("Incomplete KERNAL hooks");
  return hooks.map((hook, i) => ({ ...hook, target: data[2 * i] | (data[2 * i + 1] << 8) }));
}

export async function readVectors(client: Reader) {
  // Bank zero follows CPU banking. The RAM bank would miss the KERNAL vectors.
  const bytes = await client.getMemory(0xfffa, 0xffff, 0, 0, false);
  if (bytes.length !== 6) throw Error("VICE returned an incomplete vector table");
  return vectors.map(({ name, address }) => {
    const i = address - 0xfffa;
    return { name, address, target: bytes[i] | (bytes[i + 1] << 8) };
  });
}

// An address shared with a ROM or I/O window may point at entirely different code.
export function cpuBank(address: number, port?: number): string {
  if (address < 0xa000 || (address >= 0xc000 && address < 0xd000)) return "RAM";
  if (port === undefined) return "Unknown bank";
  if (address < 0xc000) return (port & 3) === 3 ? "BASIC ROM" : "RAM";
  if (address >= 0xe000) return port & 2 ? "KERNAL ROM" : "RAM";
  if (!(port & 3)) return "RAM";
  return port & 4 ? "I/O" : "Character ROM";
}

/** Source breakpoints describe RAM. Explicit address breakpoints also work in ROM. */
export function ramCondition(address: number) {
  if (address < 0xa000 || (address >= 0xc000 && address < 0xd000)) return;
  if (address < 0xc000) return "(@cpu:$0001 & $03) != $03";
  if (address < 0xe000) return "(@cpu:$0001 & $03) == $00";
  return "(@cpu:$0001 & $02) == $00";
}

export async function visibleSource(client: Reader, address: number, location?: MappedLocation) {
  if (!location || address < 0xa000 || (address >= 0xc000 && address < 0xd000)) return location;
  const [port] = await client.getMemory(1, 1, 0, 0, false);
  if (port === undefined) return undefined;
  return cpuBank(address, port) === "RAM" ? location : undefined;
}

interface Destination {
  address: string;
  location?: MappedLocation;
  disassembly?: string[];
}

export function registerCpuNavigation(
  context: vscode.ExtensionContext,
  showDisassembly: (title: string, lines: string[]) => Promise<void>,
) {
  const execution = ["resetCycles", "nextIrq", "nextNmi", "nextFrame", "finishInterrupt"];
  for (const action of execution) {
    context.subscriptions.push(
      vscode.commands.registerCommand("dropkick." + action, async () => {
        const session = vscode.debug.activeDebugSession;
        if (session?.type !== "dropkick-vice") return;
        try {
          await session.customRequest(action === "resetCycles" ? "dropkick.resetCycles" : "dropkick.runTo", {
            action,
          });
        } catch (error) {
          void vscode.window.showErrorMessage(String(error));
        }
      }),
    );
  }
  async function reveal(target: CpuTarget) {
    const session = vscode.debug.activeDebugSession;
    if (session?.type !== "dropkick-vice") throw Error("Pause a Dropkick VICE session first.");
    const result: Destination = await session.customRequest("dropkick.location", { target });
    if (vscode.debug.activeDebugSession?.id !== session.id) return;
    if (target === "PC") {
      const item = vscode.debug.activeStackItem;
      if (item && "frameId" in item && item.frameId !== 1)
        await vscode.commands.executeCommand("workbench.action.debug.callStackTop");
    }
    const { location, address, disassembly } = result;
    if (location) {
      const row = location.line - 1;
      const uri = vscode.Uri.file(location.file);
      const open = vscode.window.visibleTextEditors.find(
        (editor) => editor.document.uri.fsPath === uri.fsPath,
      );
      await vscode.window.showTextDocument(uri, {
        selection: new vscode.Range(row, 0, row, 0),
        viewColumn: open?.viewColumn ?? vscode.ViewColumn.Active,
        preview: true,
      });
    } else if (disassembly) {
      await showDisassembly(target + " " + address + " · VICE disassembly", disassembly);
    }
  }

  for (const target of Object.keys(commands) as CpuTarget[]) {
    context.subscriptions.push(
      vscode.commands.registerCommand(commands[target], () =>
        reveal(target).catch((error) =>
          vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)),
        ),
      ),
    );
  }
}
