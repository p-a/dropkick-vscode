export interface SymTreeNode {
  name: string;
  fullName: string;
  kind: "label" | "namespace";
  value?: number;
  children: SymTreeNode[];
}

export interface ParsedSymFile {
  roots: SymTreeNode[];
  /** Fully-qualified name (e.g. `Raster.irq`) -> numeric address/value */
  flat: Map<string, number>;
  /** Leaf name (e.g. `irq`) -> all matching entries */
  byShortName: Map<string, Array<{ fullName: string; value: number }>>;
}

const SYM_LABEL_RE = /^\.label\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\$[0-9a-fA-F]+|-?\d+)\s*(\{)?$/;
const SYM_NS_RE = /^\.namespace\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{$/;

function parseSymNumber(raw: string): number {
  if (raw.startsWith("$")) {
    return Number.parseInt(raw.slice(1), 16);
  }
  return Number.parseInt(raw, 10);
}

/**
 * Parse KickAssembler / Dropkick hierarchical `.sym` text into a tree and lookup maps.
 */
export function parseSymFile(symText: string): ParsedSymFile {
  const roots: SymTreeNode[] = [];
  const flat = new Map<string, number>();
  const byShortName = new Map<string, Array<{ fullName: string; value: number }>>();
  const stack: SymTreeNode[] = [];

  const registerValue = (name: string, fullName: string, value: number): void => {
    flat.set(fullName, value);
    const existing = byShortName.get(name);
    if (existing) {
      existing.push({ fullName, value });
    } else {
      byShortName.set(name, [{ fullName, value }]);
    }
  };

  for (const rawLine of symText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) {
      continue;
    }

    if (line === "}") {
      stack.pop();
      continue;
    }

    const prefix = stack.map((node) => node.name).join(".");
    const labelMatch = SYM_LABEL_RE.exec(line);
    if (labelMatch) {
      const [, name, rawVal, openBrace] = labelMatch;
      const value = parseSymNumber(rawVal);
      const fullName = prefix ? `${prefix}.${name}` : name;
      const node: SymTreeNode = {
        name,
        fullName,
        kind: "label",
        value,
        children: [],
      };
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
      registerValue(name, fullName, value);
      if (openBrace) {
        stack.push(node);
      }
      continue;
    }

    const nsMatch = SYM_NS_RE.exec(line);
    if (nsMatch) {
      const [, name] = nsMatch;
      const fullName = prefix ? `${prefix}.${name}` : name;
      const node: SymTreeNode = {
        name,
        fullName,
        kind: "namespace",
        children: [],
      };
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
      stack.push(node);
    }
  }

  return { roots, flat, byShortName };
}

/**
 * Convert KickAssembler / Dropkick `.sym` text into VICE monitor label (`.vs`) format,
 * matching Dropkick's `format_vice_symbols_tree` disambiguation rules.
 */
export function formatViceSymbolsFromSym(symText: string): string {
  const { roots } = parseSymFile(symText);
  const entries: Array<{ name: string; value: number }> = [];

  const collect = (nodes: SymTreeNode[]): void => {
    nodes.forEach((node) => {
      if (node.kind === "label" && node.value !== undefined && node.value >= 0 && node.value <= 0xffff) {
        entries.push({ name: node.name, value: node.value });
      }
      collect(node.children);
    });
  };
  collect(roots);

  const totals = new Map<string, number>();
  entries.forEach(({ name }) => {
    totals.set(name, (totals.get(name) ?? 0) + 1);
  });

  const seen = new Map<string, number>();
  const lines = entries.map(({ name, value }) => {
    const hex = value.toString(16).padStart(4, "0");
    if ((totals.get(name) ?? 0) > 1) {
      const idx = seen.get(name) ?? 0;
      seen.set(name, idx + 1);
      return `al C:${hex} .${name}__${idx}`;
    }
    return `al C:${hex} .${name}`;
  });

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
