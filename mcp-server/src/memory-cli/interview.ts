/**
 * `mycobrain-memory template ...`: list, show and validate templates, and the
 * five-question interview that writes a custom one.
 *
 * The interview is deliberately plain: five answers become a template JSON
 * the user can read and edit before `init --template <file>` uses it. Nothing
 * is sent anywhere; no model is called. Every question also has a flag, so an
 * agent or a script can run it without a terminal.
 */
import fs from "node:fs";
import path from "node:path";
import { slugify } from "./admin.js";
import { parseArgs, UsageError } from "./args.js";
import { configPath } from "./config.js";
import { EXIT, type Io } from "./context.js";
import {
  builtinTemplateIds, describeTemplate, loadTemplate, readTemplateFile, validateTemplate, type MemoryTemplate,
} from "./templates.js";

export const INTERVIEW_QUESTIONS = [
  { flag: "does", question: "What does the business do? (one sentence)" },
  { flag: "clients", question: "Who are your clients, or what are your projects? (comma separated kinds, e.g. homeowners, developers, city parks)" },
  { flag: "separate", question: "What must stay separate? (e.g. each client's facts; or 'nothing')" },
  { flag: "costly", question: "What is costly to forget? (comma or semicolon separated)" },
  { flag: "tools", question: "Which tools does the work run through? (e.g. email, Slack, Zoom, Google Docs, a CRM)" },
] as const;

export type InterviewAnswers = Record<(typeof INTERVIEW_QUESTIONS)[number]["flag"], string>;

const TOOL_SOURCES: Array<[RegExp, MemoryTemplate["sourceKinds"][number]]> = [
  [/e-?mail|gmail|outlook|inbox/i, "email"],
  [/slack|teams|chat|discord|whatsapp|message|sms|imessage/i, "chat"],
  [/zoom|meet|meeting|call|transcri|fathom|fireflies|granola/i, "meeting_transcript"],
  [/doc|drive|notion|dropbox|sharepoint|pdf|word|sheet|excel|confluence/i, "document"],
  [/calendar|calendly/i, "calendar"],
  [/crm|hubspot|salesforce|pipedrive|attio|airtable/i, "crm"],
  [/note|obsidian|evernote/i, "note"],
  [/voice|dictat|memo/i, "voice_note"],
  [/web|site|browser/i, "web"],
  [/claude|codex|cursor|agent|chatgpt|copilot/i, "agent_session"],
];

function splitList(text: string): string[] {
  return text.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
}

function sentence(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return t;
  const capped = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}

function kindOf(label: string): string {
  const k = slugify(label, 40).replace(/-/g, "_").replace(/^[^a-z]+/, "");
  // A plural label ("homeowners") becomes a singular kind ("homeowner").
  return (k.length > 3 && k.endsWith("s") && !k.endsWith("ss") ? k.slice(0, -1) : k) || "client";
}

/** Five answers to a template. Pure, so tests can check it without a terminal. */
export function templateFromAnswers(business: string, ans: InterviewAnswers): MemoryTemplate {
  const id = `custom-${slugify(business, 40) || "business"}`.slice(0, 63).replace(/-+$/, "");
  const separate = ans.separate.trim();
  const keepApart = Boolean(separate) && !/^(no|none|nothing|n\/a|-)\.?$/i.test(separate);

  const kinds: MemoryTemplate["entityKinds"] = [];
  for (const label of splitList(ans.clients).slice(0, 6)) {
    const kind = kindOf(label);
    if (kind.length >= 2 && !kinds.some((k) => k.kind === kind)) kinds.push({ kind, label: sentence(label).replace(/\.$/, ""), examples: [] });
  }
  if (!kinds.some((k) => k.kind === "client")) kinds.unshift({ kind: "client", label: "Client", examples: [] });
  for (const extra of [{ kind: "project", label: "Project" }, { kind: "person", label: "Person" }, { kind: "vendor", label: "Vendor" }]) {
    if (kinds.length < 8 && !kinds.some((k) => k.kind === extra.kind)) kinds.push({ ...extra, examples: [] });
  }

  const remember = splitList(ans.costly).slice(0, 7).map(sentence);
  if (keepApart) remember.push(sentence(`Keep separate: ${separate}; every client fact goes in that client's house`));
  remember.push("Decisions and the reasons behind them, with dates.");

  const sources = new Set<MemoryTemplate["sourceKinds"][number]>(["agent_session"]);
  for (const [re, kind] of TOOL_SOURCES) if (re.test(ans.tools)) sources.add(kind);
  if (sources.size === 1) sources.add("note");

  const description = sentence(ans.does) || `${business}.`;
  return validateTemplate({
    version: 1,
    id,
    label: business.length <= 80 ? business : business.slice(0, 80),
    description: description.length >= 10 ? description.slice(0, 600) : `${business}: ${description}`.slice(0, 600),
    houseStrategy: keepApart ? "per_client" : "single",
    houseHint: keepApart
      ? "Add one house per client: mycobrain-memory house add <client-slug> \"<Client Name>\"."
      : "Everything lands in your own house; add a house for a client whose facts must stay apart.",
    entityKinds: kinds.slice(0, 12),
    worthRemembering: remember.slice(0, 10).map((r) => r.slice(0, 200)),
    exampleWrites: [{
      text: `Decided with the client to move the deadline by one week; ${remember[0] ? "noted because it is costly to forget" : "recorded with its reason"}.`,
      factType: "assertion", assertionType: "decision", domain: "delivery", relation: "client", entityKind: "client",
    }],
    sourceKinds: [...sources],
  }, "the interview answers");
}

export async function cmdTemplateInterview(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, {
    values: ["business", "out", ...INTERVIEW_QUESTIONS.map((q) => q.flag)],
    switches: ["yes", "force"],
    aliases: { y: "yes" },
  });
  const interactive = !a.switches.has("yes") && Boolean(io.prompt);
  let business = a.flags.business ?? "";
  if (!business && interactive && io.prompt) business = await io.prompt("Business name: ");
  if (!business.trim()) throw new UsageError("template interview needs --business (or run it without --yes to be asked)");
  const answers = {} as InterviewAnswers;
  for (const q of INTERVIEW_QUESTIONS) {
    let value = a.flags[q.flag] ?? "";
    if (!value && interactive && io.prompt) value = await io.prompt(`${q.question}\n> `);
    answers[q.flag] = value;
  }
  if (!answers.does.trim()) throw new UsageError("the interview needs at least an answer to what the business does (--does)");
  const template = templateFromAnswers(business.trim(), answers);
  const out = path.resolve(a.flags.out ?? path.join(path.dirname(configPath(io.env)), "templates", `${template.id}.json`));
  if (fs.existsSync(out) && !a.switches.has("force") && !a.flags.out) {
    throw new UsageError(`${out} exists; pass --force to replace it or --out for another file`);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(template, null, 2) + "\n");
  io.out(`wrote ${out}`);
  io.err("Read it, change anything that is not quite right, then:");
  io.err(`  mycobrain-memory init --template ${out} ...`);
  return EXIT.OK;
}

export async function cmdTemplate(io: Io, argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (action === "list") {
    for (const id of builtinTemplateIds()) {
      const t = loadTemplate(id).template;
      io.out(`${id.padEnd(20)} ${t.label}`);
    }
    return EXIT.OK;
  }
  if (action === "show") {
    const a = parseArgs(rest, { values: ["format"] });
    const ref = a.positionals[0];
    if (!ref) throw new UsageError("template show needs a template id or file");
    const { template } = loadTemplate(ref, io.env.HOME);
    io.out(a.flags.format === "json" ? JSON.stringify(template, null, 2) : describeTemplate(template));
    return EXIT.OK;
  }
  if (action === "validate") {
    const files = parseArgs(rest, { values: [] }).positionals;
    if (!files.length) throw new UsageError("template validate needs one or more files");
    for (const f of files) {
      readTemplateFile(path.resolve(f));
      io.out(`ok   ${f}`);
    }
    return EXIT.OK;
  }
  if (action === "interview") return cmdTemplateInterview(io, rest);
  throw new UsageError("template needs: list | show <id|file> [--format json] | validate <file>... | interview [--business name] [--out file]");
}
