export interface Options {
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
}

export interface DataBreakpoint extends Options {
  dataId: string;
  accessType?: "read" | "write" | "readWrite";
}

export class HitRule {
  private hits = 0;
  private readonly operator?: string;
  private readonly threshold: number;

  constructor(private options: Options) {
    const input = options.hitCondition?.trim();
    const parts = input?.match(/^(>=|==|%)?\s*([1-9]\d*)$/);
    this.operator = parts?.[1];
    this.threshold = Number(parts?.[2] ?? 0);
    if (input && (!parts || !Number.isSafeInteger(this.threshold))) {
      throw Error("Hit count must be N, ==N, >=N or %N for a positive integer N");
    }
  }

  stop(pc: string, log: (message: string) => void): boolean {
    const n = ++this.hits;
    if (
      this.threshold &&
      !(this.operator === "%"
        ? n % this.threshold === 0
        : this.operator === ">="
          ? n >= this.threshold
          : n === this.threshold)
    )
      return false;
    if (this.options.logMessage === undefined) return true;
    log(this.options.logMessage.replaceAll("{pc}", pc).replaceAll("{hit}", String(n)));
    return false;
  }
}

export function rasterLine(name: string): number | undefined {
  const match = /^raster:(\d+)$/i.exec(name.trim());
  return match && Number(match[1]) <= 311 ? Number(match[1]) : undefined;
}

export function variableAddress(name: string): number | undefined {
  const literal = /^(?:\$|0x)([0-9a-f]{1,4})(?:\s|$)/i.exec(name);
  return literal ? parseInt(literal[1], 16) : undefined;
}
