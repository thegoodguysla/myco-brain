/**
 * A small argument parser: `--flag value`, `--flag=value`, short aliases, and
 * boolean switches. `--as` is accepted on either side of the subcommand,
 * because hooks are written by hand and both orders are the obvious one.
 */
export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string>;
  switches: Set<string>;
  /** Every value of a repeatable flag, in order (`--house a --house b`). */
  lists: Record<string, string[]>;
}

export class UsageError extends Error {}

export interface ArgSpec {
  /** Flags that take a value, by long name (without dashes). */
  values: string[];
  /** Flags that take no value. */
  switches?: string[];
  /** Flags that take a value and may be repeated; also collected in `lists`. */
  multi?: string[];
  /** Short alias -> long name. */
  aliases?: Record<string, string>;
}

export function parseArgs(argv: string[], spec: ArgSpec): ParsedArgs {
  const multi = new Set(spec.multi ?? []);
  const values = new Set([...spec.values, ...multi]);
  const switches = new Set(spec.switches ?? []);
  const out: ParsedArgs = { positionals: [], flags: {}, switches: new Set(), lists: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    let name: string | null = null;
    let inline: string | undefined;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      inline = eq === -1 ? undefined : arg.slice(eq + 1);
    } else if (/^-[A-Za-z]$/.test(arg)) {
      name = spec.aliases?.[arg.slice(1)] ?? null;
      if (!name) throw new UsageError(`unknown option ${arg}`);
    }
    if (name === null) {
      out.positionals.push(arg);
      continue;
    }
    if (switches.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      out.switches.add(name);
    } else if (values.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      out.flags[name] = value;
      if (multi.has(name)) (out.lists[name] ??= []).push(value);
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  return out;
}

export function intFlag(args: ParsedArgs, name: string, fallback: number, min = 1, max = 1000): number {
  const raw = args.flags[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be an integer from ${min} to ${max}`);
  return n;
}
