import type { DropkickLineTable } from "../vendor/dropkick.mjs";
import { normalizePosixPath } from "./diagnosticsParser";

const NUMBERS_PER_ENTRY = 5;
const NUMBERS_PER_CALL = 3;
/** An unrolled loop can repeat a line thousands of times; VICE checks every checkpoint it has. */
export const MAX_ADDRESSES_PER_LINE = 256;

interface Place {
  /** Index in the table's `files` */
  file: number;
  line: number;
  /** The macro call around it: 1 + its index in `calls`, or 0 */
  call: number;
}

interface LineEntry extends Place {
  address: number;
  length: number;
  /** Position in the order that the code was emitted */
  order: number;
}

interface LineCall extends Place {
  /** The first code of the call; unset if it has none */
  address?: number;
  order?: number;
}

export interface MappedLocation {
  file: string;
  /** 1-based line number */
  line: number;
}

export interface LineAddresses {
  /** 1-based line that has the code; later than the requested one if that emits nothing */
  line: number;
  addresses: number[];
  /** Set when the line has more code addresses than `addresses` holds */
  truncated: boolean;
}

function fileKey(filePath: string): string {
  const posix = normalizePosixPath(filePath);
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function rowsOf(data: Uint32Array, size: number): Uint32Array[] {
  return Array.from({ length: Math.floor(data.length / size) }, (_, i) =>
    data.subarray(i * size, (i + 1) * size),
  );
}

/** Looks up source lines by address and addresses by source line, from dropkick's line table. */
export class LineMap {
  private readonly fileIndex: Map<string, number>;
  private readonly statements: LineEntry[];
  private readonly calls: LineCall[];
  /** For every address: 1 + the index in `statements` of the line that emitted it, or 0 */
  private readonly ownerByAddress = new Uint32Array(0x10000);
  private readonly starts: Set<number>;

  constructor(private readonly table: DropkickLineTable) {
    this.fileIndex = new Map(table.files.map((name, index) => [fileKey(name), index]));
    this.calls = rowsOf(table.calls, NUMBERS_PER_CALL).map(([file, line, call]) => ({
      file,
      line,
      call,
    }));
    this.statements = rowsOf(table.data, NUMBERS_PER_ENTRY)
      .map(([address, length, file, line, call], order) => ({
        address,
        length,
        file,
        line,
        call,
        order,
      }))
      .filter(({ address }) => address <= 0xffff);
    this.starts = new Set(this.statements.map(({ address }) => address));

    this.statements.forEach((entry, index) => {
      const end = Math.min(0x10000, entry.address + entry.length);
      for (let address = entry.address; address < end; address += 1) {
        // The first one wins, for code that is swapped in at the same address later
        this.ownerByAddress[address] ||= index + 1;
      }
      // An outer call has its address already if this one does
      let call = this.calls[entry.call - 1];
      while (call && call.address === undefined) {
        call.address = entry.address;
        call.order = entry.order;
        call = this.calls[call.call - 1];
      }
    });
  }

  /** The source line that emitted the byte at `address`. */
  locate(address: number): MappedLocation | undefined {
    let place: Place | undefined = this.statements[this.ownerByAddress[address & 0xffff] - 1];
    // Built-in macros such as BasicUpstart2 have no source file, so show where they are called
    while (place && this.table.files[place.file].startsWith("<")) {
      place = this.calls[place.call - 1];
    }
    return place && { file: this.table.files[place.file], line: place.line };
  }

  /** Source-level expansion sites, innermost first. These consume no CPU stack. */
  expansions(address: number): MappedLocation[] {
    const sites: MappedLocation[] = [];
    let place: Place | undefined = this.statements[this.ownerByAddress[address & 0xffff] - 1];
    const seen = new Set<number>();
    while (place?.call && !seen.has(place.call) && sites.length < 64) {
      seen.add(place.call);
      const builtIn = this.table.files[place.file]?.startsWith("<");
      place = this.calls[place.call - 1];
      if (!place) break;
      const file = this.table.files[place.file];
      if (!builtIn && file && !file.startsWith("<")) sites.push({ file, line: place.line });
    }
    return sites;
  }

  /** Whether the code of a statement starts at `address`. */
  isStatementStart(address: number): boolean {
    return this.starts.has(address);
  }

  /**
   * Addresses where the code of `line` starts, in the order it was emitted: several for a macro
   * body, an unrolled loop, or a macro call with other statements on its line.
   * A line without code uses the next line that has some, but none after `lastLine`.
   */
  addressesFor(file: string, line: number, lastLine = Infinity): LineAddresses | undefined {
    const index = this.fileIndex.get(fileKey(file));
    const places = [...this.statements, ...this.calls].filter(
      (p) => p.file === index && p.line >= line && p.address !== undefined,
    );
    const target = places.reduce((min, p) => Math.min(min, p.line), Infinity);
    if (target === Infinity || target > lastLine) {
      return undefined;
    }

    const starts = places.filter((p) => p.line === target).sort((a, b) => a.order! - b.order!);
    const all = Array.from(new Set(starts.map((p) => p.address!)));
    return {
      line: target,
      addresses: all.slice(0, MAX_ADDRESSES_PER_LINE),
      truncated: all.length > MAX_ADDRESSES_PER_LINE,
    };
  }
}
