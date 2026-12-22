/**
 * A TOML writer for Fleet's own files: top-level scalars, then tables of scalars
 * nested at most two levels, e.g. [hosts.home-pi]. Reading uses Bun's parser.
 */
export type Scalar = string | number | boolean;
export type TomlTable = { [key: string]: Scalar | Scalar[] | TomlTable | undefined };

const key = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

function scalar(value: Scalar | Scalar[]): string {
  if (Array.isArray(value)) return `[${value.map(scalar).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

const isTable = (v: unknown): v is TomlTable =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function stringifyToml(doc: TomlTable): string {
  const lines: string[] = [];
  const tables: [string, TomlTable][] = [];
  const walk = (prefix: string, table: TomlTable) => {
    const scalars: string[] = [];
    const nested: [string, TomlTable][] = [];
    for (const [k, v] of Object.entries(table)) {
      if (v === undefined) continue;
      if (isTable(v)) nested.push([prefix ? `${prefix}.${key(k)}` : key(k), v]);
      else scalars.push(`${key(k)} = ${scalar(v)}`);
    }
    return { scalars, nested };
  };
  const top = walk("", doc);
  lines.push(...top.scalars);
  tables.push(...top.nested);
  while (tables.length > 0) {
    const [name, table] = tables.shift() as [string, TomlTable];
    const { scalars, nested } = walk(name, table);
    if (scalars.length > 0 || nested.length === 0) {
      lines.push("", `[${name}]`, ...scalars);
    }
    tables.unshift(...nested);
  }
  return `${lines.join("\n")}\n`;
}
