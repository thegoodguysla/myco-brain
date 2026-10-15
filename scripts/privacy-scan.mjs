#!/usr/bin/env node
// Privacy gate for the public myco-brain tree.
//
// Scans every tracked file under myco-brain/ (and, with --npm-pack, every file
// `npm pack` would put in the @mycobrain/mcp-server tarball) for:
//   - private names: clients, partners, the agency, the founder, internal hosts.
//     These are stored as salted SHA-256 hashes in privacy-denylist.json so the
//     public repo never spells out the names it is guarding.
//   - private literals: personal channel names used as memory source kinds,
//     personal absolute paths, internal hostnames, Paperclip instance ids.
//   - secrets: API keys, tokens, live Stripe keys, service-role JWTs, Postgres
//     URLs with a real-looking inline password, bcrypt hashes, private keys.
//
// Legitimate occurrences live in privacy-allowlist.json (path glob + exact term
// + reason). Any finding not covered by the allowlist exits 1.
//
// Dependency free. Node 18+.
//
//   node myco-brain/scripts/privacy-scan.mjs                 scan tracked files
//   node myco-brain/scripts/privacy-scan.mjs --npm-pack      also scan npm pack contents
//   node myco-brain/scripts/privacy-scan.mjs --hash "Term"   print a denylist entry for Term
//   node myco-brain/scripts/privacy-scan.mjs --json          machine-readable findings
//
// Other flags: --root <dir>, --denylist <file>, --allowlist <file>,
// --extra-denylist <file> (plain-text terms, one per line, never committed).

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SALT = "myco-privacy-v1\u0000";
const MAX_BYTES = 5 * 1024 * 1024;

// ---------------------------------------------------------------- hashing ---

export function normalizeTerm(term, caseSensitive = false) {
  const tokens = term.match(/[A-Za-z0-9]+/g) ?? [];
  const joined = tokens.join(" ");
  return caseSensitive ? joined : joined.toLowerCase();
}

export function hashTerm(term, caseSensitive = false) {
  return createHash("sha256").update(SALT + normalizeTerm(term, caseSensitive)).digest("hex");
}

// ------------------------------------------------------------------ rules ---

const PLACEHOLDER_PASSWORDS =
  /^(<[^>]*>|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_]+%|\{\{[^}]*\}\}|\*+|\.{3}|…|x+|[a-z]{1,2}|pw|pwd|pass|passwd|password|secret|s[e3@]cret|brain|postgres|memory|test|testing|changeme|change-me|nothing|hunter2|example|placeholder|your[-_]?password|choose-a-strong-password|strong-password|redacted|dummy|fake)$/i;

const PLACEHOLDER_HOSTS = /(^|\.)(example(\.[a-z]+)?|test|invalid)$|^(example\.(com|org|net))$/i;

/** True for values that are obviously not real credentials. */
export function looksFake(value) {
  const v = value.toLowerCase();
  if (/(fake|dummy|example|placeholder|redacted|your[-_]?(api[-_]?)?key|xxxx|test[-_]?key|not[-_]?a[-_]?real)/.test(v)) return true;
  if (/abcdefgh|bcdefghi|01234567|12345678|98765432/.test(v)) return true;
  if (/(.)\1{7,}/.test(v)) return true;
  if (/^[^A-Za-z0-9]*$/.test(v)) return true;
  return false;
}

function hasDigitAndLetter(s) {
  return /[0-9]/.test(s) && /[A-Za-z]/.test(s);
}

function decodeJwtPayload(token) {
  try {
    const part = token.split(".")[1];
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isTestFixturePath(rel) {
  return /(^|\/)(test|tests|__tests__|fixtures?)\//.test(rel) || /\.(test|spec|e2e)\.[cm]?[jt]sx?$/.test(rel);
}

/**
 * Secret rules. Each returns { rule, start, end, secret: true } or null for a match.
 * `check` can veto a match (placeholder values, fake values).
 */
const SECRET_RULES = [
  { rule: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, check: (m) => !looksFake(m) },
  {
    rule: "openai-key",
    re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g,
    check: (m) => !m.startsWith("sk-ant-") && hasDigitAndLetter(m.slice(3)) && !looksFake(m),
  },
  { rule: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, check: (m) => !looksFake(m) },
  { rule: "slack-token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, check: (m) => !looksFake(m) },
  { rule: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, check: (m) => !looksFake(m) },
  { rule: "stripe-live-key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g, check: (m) => !looksFake(m) },
  { rule: "private-key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g, check: () => true },
  {
    rule: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    check: (m) => !looksFake(m),
    classify: (m) => (decodeJwtPayload(m)?.role === "service_role" ? "supabase-service-role-jwt" : "jwt"),
  },
  {
    rule: "postgres-url-password",
    re: /\bpostgres(?:ql)?:\/\/([^\s:@/"'`]+):([^\s@"'`]+)@([^\s/:"'`?]+)/g,
    check: (_m, groups) => {
      let pw = groups[2];
      try {
        pw = decodeURIComponent(pw);
      } catch {
        /* keep raw */
      }
      if (PLACEHOLDER_PASSWORDS.test(pw) || looksFake(pw)) return false;
      if (PLACEHOLDER_HOSTS.test(groups[3])) return false;
      return true;
    },
  },
  {
    rule: "bcrypt-hash",
    re: /\$2[aby]?\$\d{2}\$[./A-Za-z0-9]{53}/g,
    check: (_m, _g, rel) => !isTestFixturePath(rel),
  },
];

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function isPlaceholderUuid(u) {
  const hex = u.replace(/-/g, "").toLowerCase();
  if (/^(.)\1+$/.test(hex)) return true; // all zeros, all ones...
  if (/^0{20,}/.test(hex)) return true; // 00000000-0000-0000-0000-00000000000N style defaults
  return looksFake(u);
}

function buildStructuralRules(cfg) {
  const literals = cfg.privateLiterals ?? [];
  const placeholderUsers = new Set((cfg.placeholderUserNames ?? []).map((s) => s.toLowerCase()));
  const publicPaperclipHosts = new Set(cfg.publicPaperclipHosts ?? []);
  const rules = [];

  if (literals.length) {
    const alt = literals.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    // Quoted literals only (a source kind or principal id inside quotes or
    // backticks). The same word in ordinary prose never matches.
    rules.push({ rule: "private-literal", re: new RegExp(`(["'\`])(?:${alt})\\1`, "g") });
  }
  rules.push({
    rule: "personal-path",
    re: /(?:\/Users|\/home)\/([A-Za-z0-9._-]+)(?=\/|\b)/g,
    // One- and two-letter names (/home/u, /Users/x) are placeholders.
    check: (_m, g) => g[1].length > 2 && !placeholderUsers.has(g[1].toLowerCase()),
  });
  rules.push({ rule: "personal-path", re: /(?:~|\$HOME|\$\{HOME\})\/\.buzz\b/g });
  rules.push({ rule: "internal-host", re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/gi });
  rules.push({
    rule: "internal-host",
    // Tailscale CGNAT addresses (the 100.64/10 block)
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
  });
  rules.push({
    rule: "internal-host",
    re: /\bhttps?:\/\/([a-z0-9.-]*paperclip[a-z0-9.-]*)(?::\d+)?/gi,
    check: (_m, g) => !publicPaperclipHosts.has(g[1].toLowerCase()),
  });
  rules.push({
    rule: "paperclip-instance-value",
    re: /\bPAPERCLIP_(?:API_URL|API_KEY|COMPANY_ID|AGENT_ID)\s*[=:]\s*["']?([^\s"'`$<{]{6,})/g,
    check: (_m, g) => !looksFake(g[1]),
  });
  return rules;
}

// --------------------------------------------------------------- scanning ---

function regexFindings(line, rules, rel) {
  const out = [];
  for (const r of rules) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(line)) !== null) {
      const text = m[0];
      if (r.check && !r.check(text, m, rel)) continue;
      out.push({
        rule: r.classify ? r.classify(text) : r.rule,
        start: m.index,
        end: m.index + text.length,
        text,
        secret: SECRET_RULES.includes(r),
      });
    }
  }
  return out;
}

function paperclipIdFindings(line) {
  if (!/paperclip/i.test(line)) return [];
  const out = [];
  UUID_RE.lastIndex = 0;
  let m;
  while ((m = UUID_RE.exec(line)) !== null) {
    if (isPlaceholderUuid(m[0])) continue;
    out.push({ rule: "paperclip-instance-id", start: m.index, end: m.index + m[0].length, text: m[0], secret: false });
  }
  return out;
}

function termFindings(line, terms) {
  if (!terms.length) return [];
  const tokens = [];
  const re = /[A-Za-z0-9]+/g;
  let m;
  while ((m = re.exec(line)) !== null) tokens.push({ t: m[0], s: m.index, e: m.index + m[0].length });
  const out = [];
  const sizes = [...new Set(terms.map((t) => t.words))];
  for (const n of sizes) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const win = tokens.slice(i, i + n);
      const raw = win.map((w) => w.t).join(" ");
      const hCs = createHash("sha256").update(SALT + raw).digest("hex");
      const hCi = createHash("sha256").update(SALT + raw.toLowerCase()).digest("hex");
      for (const term of terms) {
        if (term.words !== n) continue;
        if (term.sha256 === (term.caseSensitive ? hCs : hCi)) {
          out.push({
            rule: `denylist:${term.id}`,
            start: win[0].s,
            end: win[n - 1].e,
            text: line.slice(win[0].s, win[n - 1].e),
            secret: false,
          });
        }
      }
    }
  }
  return out;
}

function mask(f) {
  const t = f.text;
  return f.secret
    ? `${t.slice(0, Math.min(6, Math.floor(t.length / 4)))}…[${t.length} chars redacted]`
    : `${t.slice(0, 2)}${"*".repeat(Math.max(3, t.length - 2))}`;
}

/**
 * A short, redacted view of `line` around `finding`. Every finding on the line
 * (not just this one) is masked, and long token-like runs are elided, so the
 * output never prints a full secret or an unmasked private name.
 */
export function redact(finding, line, all = [finding]) {
  const spans = [...all].sort((a, b) => a.start - b.start);
  let masked = "";
  let pos = 0;
  let focusStart = 0;
  let focusEnd = 0;
  for (const f of spans) {
    if (f.start < pos) continue; // overlapping span already masked
    masked += line.slice(pos, f.start);
    if (f === finding) focusStart = masked.length;
    masked += mask(f);
    if (f === finding) focusEnd = masked.length;
    pos = f.end;
  }
  masked += line.slice(pos);
  if (focusEnd === 0) {
    // the focus overlapped an earlier span; centre on that span instead
    focusStart = Math.max(0, finding.start);
    focusEnd = focusStart;
  }
  const scrub = (s) => s.replace(/[A-Za-z0-9_\-+/=]{24,}/g, "…");
  const before = scrub(masked.slice(Math.max(0, focusStart - 40), focusStart));
  const after = scrub(masked.slice(focusEnd, focusEnd + 40));
  return `${before}${masked.slice(focusStart, focusEnd)}${after}`.replace(/\s+/g, " ").trim();
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function isAllowed(finding, line, rel, allow) {
  for (const a of allow) {
    if (!a.pathRe.test(rel)) continue;
    if (a.rule && !finding.rule.startsWith(a.rule)) continue;
    let idx = line.indexOf(a.term);
    while (idx !== -1) {
      if (finding.start >= idx && finding.end <= idx + a.term.length) {
        a.used = true;
        return true;
      }
      idx = line.indexOf(a.term, idx + 1);
    }
  }
  return false;
}

export function scanText(rel, content, ctx) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    // Lockfile integrity hashes and data URIs are random base64; skip them.
    if (/"integrity":\s*"sha\d+-/.test(line) || /data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(line)) continue;
    const raw = [
      ...termFindings(line, ctx.terms),
      ...regexFindings(line, ctx.structural, rel),
      ...regexFindings(line, SECRET_RULES, rel),
      ...paperclipIdFindings(line),
    ];
    for (const f of raw) {
      if (isAllowed(f, line, rel, ctx.allow)) continue;
      // The allowlist file may repeat its own allowlisted terms.
      if (rel === ctx.allowlistRel && ctx.selfTerms.some((t) => within(line, t, f))) continue;
      findings.push({ file: rel, line: i + 1, rule: f.rule, snippet: redact(f, line, raw) });
    }
  }
  return findings;
}

function within(line, term, f) {
  let idx = line.indexOf(term);
  while (idx !== -1) {
    if (f.start >= idx && f.end <= idx + term.length) return true;
    idx = line.indexOf(term, idx + 1);
  }
  return false;
}

// ------------------------------------------------------------ file lists ---

function walk(root, dir = root, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue;
    const abs = path.join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walk(root, abs, out);
    else out.push(path.relative(root, abs).split(path.sep).join("/"));
  }
  return out;
}

function trackedFiles(root) {
  try {
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
    if (inside.toString().trim() !== "true") return walk(root);
    const out = execFileSync("git", ["ls-files", "-z", "--", "."], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString();
    return out.split("\0").filter(Boolean);
  } catch {
    return walk(root); // not a git checkout (e.g. a test fixture or an unpacked tarball)
  }
}

function npmPackFiles(root) {
  const pkgDir = path.join(root, "mcp-server");
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed.flatMap((p) => p.files.map((f) => `mcp-server/${f.path}`));
}

function readText(abs) {
  const st = statSync(abs);
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  const buf = readFileSync(abs);
  if (buf.subarray(0, 8192).includes(0)) return null; // binary
  return buf.toString("utf8");
}

// ------------------------------------------------------------------ config ---

export function loadConfig({ denylistPath, allowlistPath, extraDenylistPath, root }) {
  const deny = JSON.parse(readFileSync(denylistPath, "utf8"));
  const terms = (deny.hashedTerms ?? []).map((t) => ({ ...t, words: t.words ?? 1 }));
  if (extraDenylistPath) {
    const extra = readFileSync(extraDenylistPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    extra.forEach((term, i) => {
      const cs = term.startsWith("cs:");
      const t = cs ? term.slice(3) : term;
      terms.push({ id: `extra-${i + 1}`, sha256: hashTerm(t, cs), caseSensitive: cs, words: normalizeTerm(t).split(" ").length });
    });
  }
  const allowRaw = existsSync(allowlistPath) ? JSON.parse(readFileSync(allowlistPath, "utf8")) : { entries: [] };
  const allow = (allowRaw.entries ?? []).map((e) => {
    if (!e.path || !e.term || !e.reason) throw new Error(`allowlist entry needs path, term and reason: ${JSON.stringify(e)}`);
    return { ...e, pathRe: globToRegExp(e.path), used: false };
  });
  const rel = (p) => path.relative(root, p).split(path.sep).join("/");
  return {
    terms,
    structural: buildStructuralRules(deny),
    allow,
    denylistRel: rel(denylistPath),
    allowlistRel: rel(allowlistPath),
    selfTerms: allow.map((a) => a.term),
  };
}

// --------------------------------------------------------------------- main ---

export function scan({ root, files, ctx }) {
  const findings = [];
  for (const rel of files) {
    if (rel === ctx.denylistRel) continue; // hashes and generic patterns only
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readText(abs);
    if (text === null) continue;
    findings.push(...scanText(rel, text, ctx));
  }
  return findings;
}

function parseArgs(argv) {
  const a = { npmPack: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === "--root") a.root = next();
    else if (k === "--denylist") a.denylist = next();
    else if (k === "--allowlist") a.allowlist = next();
    else if (k === "--extra-denylist") a.extra = next();
    else if (k === "--npm-pack") a.npmPack = true;
    else if (k === "--json") a.json = true;
    else if (k === "--hash") a.hash = next();
    else if (k === "--case-sensitive") a.caseSensitive = true;
    else if (k === "--help" || k === "-h") a.help = true;
    else throw new Error(`unknown argument: ${k}`);
  }
  return a;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 26).join("\n").replace(/^\/\/ ?/gm, ""));
    return 0;
  }
  if (args.hash) {
    const cs = Boolean(args.caseSensitive);
    const norm = normalizeTerm(args.hash, cs);
    console.log(JSON.stringify({ id: "CHANGE-ME", category: "client", caseSensitive: cs, words: norm.split(" ").length, sha256: hashTerm(args.hash, cs) }));
    return 0;
  }
  const root = path.resolve(args.root ?? path.join(HERE, ".."));
  const ctx = loadConfig({
    root,
    denylistPath: path.resolve(args.denylist ?? path.join(HERE, "privacy-denylist.json")),
    allowlistPath: path.resolve(args.allowlist ?? path.join(HERE, "privacy-allowlist.json")),
    extraDenylistPath: args.extra ? path.resolve(args.extra) : (process.env.MYCO_PRIVACY_EXTRA_DENYLIST || undefined),
  });
  const files = new Set(trackedFiles(root));
  if (args.npmPack) {
    try {
      for (const f of npmPackFiles(root)) files.add(f);
    } catch (err) {
      console.error(`privacy-scan: npm pack --dry-run failed: ${err.message}`);
      return 2;
    }
  }
  const findings = scan({ root, files: [...files].sort(), ctx });
  const stale = ctx.allow.filter((a) => !a.used).map(({ path: p, term, reason }) => ({ path: p, term, reason }));

  if (args.json) {
    console.log(JSON.stringify({ scanned: files.size, findings, unusedAllowlistEntries: stale }, null, 2));
  } else {
    for (const f of findings) console.log(`${f.file}:${f.line}  ${f.rule}  ${f.snippet}`);
    for (const s of stale) console.warn(`privacy-scan: warning: allowlist entry matched nothing: ${s.path} :: ${s.term}`);
    console.log(
      findings.length
        ? `\nprivacy-scan: ${findings.length} finding(s) in ${files.size} files. Remove them, or add a reasoned entry to scripts/privacy-allowlist.json.`
        : `privacy-scan: clean (${files.size} files scanned).`,
    );
  }
  return findings.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`privacy-scan: ${err.message}`);
    process.exitCode = 2;
  }
}
