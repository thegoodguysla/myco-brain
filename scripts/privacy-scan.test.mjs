// Tests for the privacy gate. Run: node --test myco-brain/scripts/privacy-scan.test.mjs
//
// Planted values are assembled at run time so this file never contains a
// literal secret or private name (it is itself scanned by the gate).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { hashTerm, looksFake } from "./privacy-scan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "privacy-scan.mjs");

const j = (...parts) => parts.join("");
const GH_TOKEN = j("gh", "p_", "R8kq2Lm9Vx4Tz7Wn1Bc5Hd3Jf6Gs0Ya2Pe8");
const CLIENT = j("Fan", "fare ", "Crea", "tive");
const AGENCY_COPYRIGHT = j("Copyright 2026 The Go", "od Gu", "ys LA");
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const SERVICE_JWT = [b64url({ alg: "HS256", typ: "JWT" }), b64url({ iss: "supabase", role: "service_role", ref: "q7w2e9r4t1y6" }), "Zx81Qp0vLr6Ty3Nw9Ka2Hs5Ub7Dc4Fe1"].join(".");
const REAL_PG = j("postgresql://app:", "Vq7", "Lm2Rx9Tz", "@db.acme-prod.com:5432/app");

let dir;

function write(rel, text) {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function run(args = []) {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", dir, "--allowlist", path.join(dir, "allow.json"), ...args], { encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "privacy-scan-"));
  write(
    "allow.json",
    JSON.stringify({ entries: [{ path: "NOTICE", term: AGENCY_COPYRIGHT, reason: "copyright holder" }] }),
  );
  write("NOTICE", `Example Project\n${AGENCY_COPYRIGHT}\n`);
  write(
    "docs/setup.md",
    [
      "DATABASE_URL=postgresql://brain:brain@localhost:5432/brain",
      "Or bring your own: postgresql://brain_app:<password>@host:5432/brain",
      "postgresql://u:${DB_PASSWORD}@db.example.com/x",
      "An otter swam by; the buzz was loud. Nick said hi.",
      "home: /Users/x/projects and /home/rosa/.config",
    ].join("\n"),
  );
});

after(() => rmSync(dir, { recursive: true, force: true }));

test("clean fixture with an allowlisted copyright line and placeholder URLs passes", () => {
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /clean/);
});

test("a planted GitHub token fails the build and is never printed in full", () => {
  write("src/leak.ts", `const token = "${GH_TOKEN}";\n`);
  const r = run();
  rmSync(path.join(dir, "src/leak.ts"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /src\/leak\.ts:1 {2}github-token/);
  assert.ok(!r.out.includes(GH_TOKEN), "full token leaked into output");
  assert.ok(!r.out.includes(GH_TOKEN.slice(4, 24)), "token body leaked into output");
});

test("a planted client name fails the build with a masked snippet", () => {
  write("README.md", `# Demo\n\nBuilt for ${CLIENT} last spring.\n`);
  const r = run();
  rmSync(path.join(dir, "README.md"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /README\.md:3 {2}denylist:client-1/);
  assert.ok(!r.out.includes(CLIENT), "client name printed unmasked");
});

test("service-role JWTs, real-looking Postgres passwords, source literals and personal paths are caught", () => {
  write(
    "conf.ts",
    [
      `const key = "${SERVICE_JWT}";`,
      `const url = "${REAL_PG}";`,
      `const kind = ${j("'", "wis", "pr", "'")};`,
      `const p = "${j("/Users/", "jdoe", "/notes")}";`,
    ].join("\n"),
  );
  const r = run(["--json"]);
  rmSync(path.join(dir, "conf.ts"));
  assert.equal(r.code, 1, r.out);
  const rules = JSON.parse(r.out).findings.map((f) => `${f.line}:${f.rule}`);
  assert.deepEqual(rules.sort(), ["1:supabase-service-role-jwt", "2:postgres-url-password", "3:private-literal", "4:personal-path"]);
  assert.ok(!r.out.includes(SERVICE_JWT.split(".")[2]), "JWT signature leaked");
  assert.ok(!r.out.includes("Lm2Rx9Tz"), "password leaked");
});

test("allowlist covers only the exact term, not the rest of the line", () => {
  write("NOTICE", `${AGENCY_COPYRIGHT}. Contact ${CLIENT}.\n`);
  const r = run();
  write("NOTICE", `Example Project\n${AGENCY_COPYRIGHT}\n`);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /NOTICE:1 {2}denylist:client-1/);
  assert.doesNotMatch(r.out, /denylist:agency/);
});

test("--hash emits an entry whose digest matches the scanner's normalization", () => {
  const out = execFileSync(process.execPath, [SCRIPT, "--hash", "Acme  Widgets, Inc."]).toString();
  const entry = JSON.parse(out);
  assert.equal(entry.words, 3);
  assert.equal(entry.sha256, hashTerm("acme widgets inc"));
});

test("looksFake recognizes obvious placeholders", () => {
  assert.ok(looksFake(j("sk-live-", "abcdefghijklmnop")));
  assert.ok(looksFake("your-api-key-here"));
  assert.ok(!looksFake(GH_TOKEN));
});
