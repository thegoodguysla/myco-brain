/**
 * Starter templates: what a kind of business keeps in memory.
 *
 * A template is a JSON file. It names how houses are laid out (one per client,
 * or one for the whole practice), the kinds of entities worth tracking, the
 * guidance the session-start banner shows ("worth remembering"), example write
 * commands, and the generic source kinds the business is likely to feed in.
 * It never names a real business: `init` supplies the business, owner and
 * houses.
 *
 * The built-in templates ship in the package under memory-schema/templates/.
 * `--template` takes a built-in id or a path to a JSON file (the custom
 * interview writes one).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MEMORY_SOURCE_KINDS } from "../portable-memory-contract.js";
import type { MemoryConfig } from "./config.js";

const ASSERTION_TYPES = ["price", "commitment", "decision", "state", "attribute", "event", "preference", "lesson"] as const;
const DOMAINS = ["revenue", "delivery", "positioning", "systems", "relationship", "personal"] as const;
const RELATIONS = ["client", "prospect", "partner", "internal", "vendor"] as const;
const SLUG = /^[a-z][a-z0-9-]{1,62}$/;
const KIND = /^[a-z][a-z0-9_-]{1,62}$/;

const EntityKind = z.object({
  kind: z.string().regex(KIND, "an entity kind is lowercase letters, digits, - or _"),
  label: z.string().min(1).max(60),
  examples: z.array(z.string().min(1).max(120)).max(6).default([]),
}).strict();

const ExampleWrite = z.object({
  text: z.string().min(10).max(400),
  factType: z.enum(["assertion", "entity_record", "lesson"]),
  assertionType: z.enum(ASSERTION_TYPES),
  domain: z.enum(DOMAINS),
  relation: z.enum(RELATIONS).optional(),
  entityKind: z.string().regex(KIND).optional(),
}).strict();

export const TemplateSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(SLUG, "a template id is a lowercase slug"),
  label: z.string().min(2).max(80),
  description: z.string().min(10).max(600),
  interview: z.boolean().optional(),
  houseStrategy: z.enum(["per_client", "single"]),
  houseHint: z.string().min(10).max(300),
  entityKinds: z.array(EntityKind).min(1).max(12),
  worthRemembering: z.array(z.string().min(5).max(200)).min(1).max(10),
  exampleWrites: z.array(ExampleWrite).min(1).max(5),
  sourceKinds: z.array(z.enum(MEMORY_SOURCE_KINDS)).min(1),
}).strict().superRefine((t, ctx) => {
  const kinds = new Set<string>();
  for (const [i, k] of t.entityKinds.entries()) {
    if (kinds.has(k.kind)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entityKinds", i, "kind"], message: `duplicate kind ${k.kind}` });
    kinds.add(k.kind);
  }
  for (const [i, w] of t.exampleWrites.entries()) {
    if (w.entityKind && !kinds.has(w.entityKind)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["exampleWrites", i, "entityKind"], message: `${w.entityKind} is not one of this template's entity kinds` });
    }
    if (w.factType === "lesson" && w.assertionType !== "lesson") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["exampleWrites", i, "assertionType"], message: "a lesson's assertion type is lesson" });
    }
  }
});

export type MemoryTemplate = z.infer<typeof TemplateSchema>;

export class TemplateError extends Error {}

/** The package's memory-schema directory: SQL files and templates/. Same depth from src/ and dist/. */
export function schemaDir(): string {
  return fileURLToPath(new URL("../../memory-schema/", import.meta.url));
}

export function builtinTemplateDir(): string {
  return path.join(schemaDir(), "templates");
}

export function builtinTemplateIds(): string[] {
  try {
    return fs.readdirSync(builtinTemplateDir())
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .sort((a, b) => (a === "custom" ? 1 : b === "custom" ? -1 : a.localeCompare(b)));
  } catch {
    return [];
  }
}

export function validateTemplate(raw: unknown, where: string): MemoryTemplate {
  const parsed = TemplateSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new TemplateError(`${where} is not a valid template: ${issues.join("; ")}`);
  }
  return parsed.data;
}

export function readTemplateFile(file: string): MemoryTemplate {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new TemplateError(`cannot read template ${file}: ${(err as Error).message}`);
  }
  return validateTemplate(raw, file);
}

export function looksLikePath(ref: string): boolean {
  return ref.includes("/") || ref.endsWith(".json") || ref.startsWith("~");
}

/** A built-in id, or a path to a template JSON file. */
export function loadTemplate(ref: string, home?: string): { template: MemoryTemplate; path: string | null } {
  if (looksLikePath(ref)) {
    const file = ref.startsWith("~/") && home ? path.join(home, ref.slice(2)) : path.resolve(ref);
    return { template: readTemplateFile(file), path: file };
  }
  if (!SLUG.test(ref) || !builtinTemplateIds().includes(ref)) {
    throw new TemplateError(`unknown template ${JSON.stringify(ref)}; built in: ${builtinTemplateIds().join(", ")}, or a path to a JSON file`);
  }
  return { template: readTemplateFile(path.join(builtinTemplateDir(), `${ref}.json`)), path: null };
}

/** The template the config names, or null. Never throws: the banner must not depend on it. */
export function activeTemplate(cfg: MemoryConfig): MemoryTemplate | null {
  try {
    if (cfg.templatePath) return readTemplateFile(cfg.templatePath);
    if (cfg.template) return loadTemplate(cfg.template).template;
  } catch {
    return null;
  }
  return null;
}

function shellQuote(text: string): string {
  return `"${text.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** One example write as a command line an agent can copy. */
export function exampleCommand(
  ex: MemoryTemplate["exampleWrites"][number], binding: string, house: string | null,
): string {
  const parts = [`mycobrain-memory write --as ${binding} --ref <stable-slug>`, `--text ${shellQuote(ex.text)}`,
    `--fact-type ${ex.factType}`, `--assertion-type ${ex.assertionType}`, `--domain ${ex.domain}`];
  if (ex.relation) parts.push(`--relation ${ex.relation}`);
  if (house && ex.factType !== "lesson") parts.push(`--house ${house}`);
  if (ex.factType !== "lesson") parts.push("--event-date YYYY-MM-DD");
  return parts.join(" ");
}

/**
 * The template's part of the session-start banner: what this kind of business
 * should write down, and the kinds of entities it tracks. Short on purpose.
 */
export function renderTemplateGuidance(t: MemoryTemplate, businessName?: string | null): string {
  const label = t.label.toLowerCase();
  const who = businessName ? `${businessName} (${label})` : `${/^[aeiou]/.test(label) ? "an" : "a"} ${label}`;
  const lines = [`Worth remembering for ${who}:`];
  for (const g of t.worthRemembering) lines.push(`- ${g}`);
  lines.push(`Entity kinds: ${t.entityKinds.map((k) => k.kind).join(", ")}.`);
  return lines.join("\n");
}

/** A readable summary for `template show`. */
export function describeTemplate(t: MemoryTemplate, binding = "claude-code"): string {
  const lines = [
    `${t.label} (${t.id})`,
    "",
    t.description,
    "",
    `Houses: ${t.houseStrategy === "per_client" ? "one per client" : "one for the whole business"}. ${t.houseHint}`,
    "",
    "Entity kinds:",
    ...t.entityKinds.map((k) => `  ${k.kind.padEnd(14)} ${k.label}${k.examples.length ? ` (e.g. ${k.examples.join("; ")})` : ""}`),
    "",
    "Worth remembering:",
    ...t.worthRemembering.map((g) => `  - ${g}`),
    "",
    "Example writes:",
    ...t.exampleWrites.map((ex) => `  ${exampleCommand(ex, binding, ex.factType === "lesson" ? null : "<client-house>")}`),
    "",
    `Suggested sources: ${t.sourceKinds.join(", ")}.`,
  ];
  return lines.join("\n");
}
