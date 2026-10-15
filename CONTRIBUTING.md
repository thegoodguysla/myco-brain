# Contributing to Myco Brain

Thanks for contributing. Myco Brain is open-source infrastructure for agent memory, provenance, and deterministic retrieval.

## Ground Rules

- Keep changes scoped.
- Update docs when you change the public surface.
- Add or update tests when behavior changes.
- Do not include internal-only artifacts, runbooks, or planning docs in OSS changes.

## Development Setup

```bash
git clone https://github.com/thegoodguysla/myco-brain.git
cd myco-brain
docker compose up -d
cd mcp-server
npm install
npm run lint
npm run typecheck
npm test
```

Optional env vars:

- `BRAIN_OPENAI_API_KEY` for vector embeddings
- `BRAIN_ANTHROPIC_API_KEY` for extraction worker
- `BRAIN_COHERE_API_KEY` for reranking

## Repo Layout

- `mcp-server/` — MCP server source
- `supabase/migrations/` — Postgres schema
- `docs/` — public setup docs
- `examples/` — client config examples

## Pull Requests

1. Open or reference an issue first when the change is non-trivial.
2. Keep each PR to one logical change.
3. Describe user impact, test coverage, and any schema or env var changes.
4. If you change a tool contract, update the README and quickstart docs in the same PR.

## Verification Checklist

Before opening a PR, run:

```bash
cd mcp-server
npm run lint
npm run typecheck
npm test
```

Also run the privacy gate from the repo root. It needs no install:

```bash
node scripts/privacy-scan.mjs              # every tracked file
node scripts/privacy-scan.mjs --npm-pack   # plus what `npm pack` would publish (build mcp-server first)
```

If you touch Docker or docs, also run (from the repo root):

```bash
docker compose config
```

## Privacy Gate

Myco's memory layer was first built inside a working business. CI fails any PR that adds private data to this repo. `scripts/privacy-scan.mjs` checks every tracked file and every file in the npm tarball for:

- Private names: clients, partners, the original operator's own names and internal hosts. `scripts/privacy-denylist.json` stores them as salted hashes, so the list itself never spells them out.
- Personal details: channel names used as memory source kinds (only when quoted, so ordinary prose passes), home-directory paths, internal hostnames and Paperclip instance ids.
- Secrets: API keys and tokens, live Stripe keys, Supabase service-role JWTs, Postgres URLs with a real-looking inline password, bcrypt hashes outside test fixtures, and private keys.

Each finding prints as `file:line  rule  snippet`, with the matched text masked. To fix one, remove the value and use a placeholder such as `postgresql://brain:brain@localhost:5432/brain`, `<password>`, `/Users/you/` or `/home/u/`. If the text really is public (a copyright line, the repo URL, a published contact), add an entry to `scripts/privacy-allowlist.json` with the file path, the exact term and a reason. Reviewers check every new allowlist entry. To add a private name to the denylist, run `node scripts/privacy-scan.mjs --hash "Name"` and paste the output into `hashedTerms`.

## Community Standards

By participating, you agree to the rules in [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
