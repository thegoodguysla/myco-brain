# Automatic memory in one command

`mycobrain-setup memory` takes a machine from nothing to agents that remember. It sets up the database, creates the memory store for your business, connects Claude Code, Codex, Cursor, Windsurf and Claude Desktop, offers local embeddings and a background worker, then checks that a write and a recall work.

You need Node.js 20 or later and a terminal. Everything else is optional.

```bash
npm install -g @mycobrain/mcp-server
mycobrain-setup memory
```

A global install gives the hooks a stable path. `npx -y -p @mycobrain/mcp-server mycobrain-setup memory` works too; setup then points the hooks at the copy npx downloaded and tells you so. The hooks and MCP entries call `mycobrain-memory` and `mycobrain-mcp` by name, so the runtime must have npm's global bin directory on its PATH. Terminal sessions do; an app started from the Dock or Finder (Claude Desktop, Cursor) may not. If memory stays silent there, run setup again with `--command "$(command -v mycobrain-memory)"` to write the hook command as an absolute path.

Setup asks a few questions (database, business name, your name, template, runtimes), shows what it is about to change, and waits for a yes before each part. Every answer has a flag, so it can be scripted.

## Local database (the default)

Setup looks for a Postgres it can use, in this order:

1. The server a previous setup used.
2. A server on 127.0.0.1 port 5432 or 5433 (Homebrew `postgresql@16`/`@17`, Postgres.app, or a container) that lets you, or `postgres`, in as a superuser without a password and offers pgvector.
3. Docker: it offers to start `pgvector/pgvector:pg17` as the container `mycobrain-memory-pg`, with the named volume `mycobrain-memory-pgdata`, on a free port on 127.0.0.1. The superuser password is generated for you and kept in `~/.config/mycobrain/credentials/local-postgres.env` (mode 0600).

If none of those is available it prints the commands to install Postgres and pgvector, and stops without changing anything:

```bash
# macOS
brew install postgresql@17 pgvector
brew services start postgresql@17

# Debian / Ubuntu
sudo apt install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
sudo apt install -y postgresql-17 postgresql-17-pgvector
sudo -u postgres createuser --superuser "$USER"
```

A scripted local install:

```bash
mycobrain-setup memory --yes \
  --business "Verdant Grove Landscape Architecture" --owner rosa --owner-name Rosa \
  --template architecture-firm --house maple-street-hoa="Maple Street HOA" \
  --runtimes claude-code,codex,cursor
```

`--yes` takes every default, and one default is to **install the background worker as a service**: a launchd agent on macOS (`~/Library/LaunchAgents/dev.mycobrain.memory-worker.plist`), a systemd user service on Linux. The worker is what harvests finished sessions and embeds new facts, so the default is on. Add `--no-service` to skip it and run `mycobrain-memory worker` yourself; `mycobrain-memory service install` adds it later. Setup prints this choice in its summary (`Worker: ...`) before it changes anything.

## Supabase, Neon, RDS or any Postgres

Put the connection string in an environment variable or a file, and give setup a reference to it. A connection string is never passed as a flag, so it does not end up in your shell history.

```bash
export MYCOBRAIN_DATABASE_URL='postgresql://postgres.abcdefghijklmnop:<password>@aws-0-us-west-1.pooler.supabase.com:5432/postgres?sslmode=no-verify'
mycobrain-setup memory --database url --database-url-ref env:MYCOBRAIN_DATABASE_URL \
  --business "Lark Advisory" --owner jo --template solo-consultant
```

For Supabase:

- Use the **direct connection** (`db.<project>.supabase.co:5432`) or the **session pooler** (`<region>.pooler.supabase.com:5432`, user `postgres.<project-ref>`). The transaction pooler on port 6543 drops session state between statements, and setup refuses it.
- Turn on **pgvector** and **pgcrypto** in Database > Extensions, in the schema `extensions`. Setup tries to do this itself and tells you if it cannot.
- The `postgres` role owns the memory schema (it bypasses row-level security). Setup creates a separate gateway login for your agents, which bypasses nothing. On the pooler that login needs the same `.<project-ref>` suffix; setup adds it.
- TLS: `?sslmode=no-verify` encrypts without checking the certificate. For a checked connection, download Supabase's CA certificate and use `?sslmode=verify-full&sslrootcert=/path/to/prod-ca-2021.crt`.

Neon and RDS work the same way: a login that can create roles and bypasses row-level security, and pgvector available. If your login is not allowed to bypass RLS, pass a second reference with `--superuser-url-ref`.

An `env:` reference only exists in the shell you ran setup from, but `house add`, `entity add` and `binding add` need the admin connection later, from new terminals. So setup offers to copy the value into `~/.config/mycobrain/credentials/database-admin.url` (mode 0600) and records a `file:` reference to it instead (with `--yes`, it does). Decline, and you must export the same variable wherever you run those commands. A `file:` reference is kept as given.

The gateway group role `memory_gateway` is global to a Postgres cluster, not per database. A second memory database on the same cluster, set up by a login that is not a superuser, cannot add its service login to that existing role; setup stops and prints the one `grant memory_gateway to <database>_service;` a role that administers `memory_gateway` must run. A fresh Supabase or Neon project has no such role yet and is not affected.

## What setup changes

| Runtime | Files | What is added |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | SessionStart, UserPromptSubmit and SessionEnd hooks |
| Claude Code | `~/.claude.json` (through `claude mcp add-json --scope user` when the CLI is installed) | MCP server `myco-memory` |
| Codex | `~/.codex/hooks.json`, `~/.codex/config.toml` | the three hooks, `[features] hooks = true`, `[mcp_servers.myco-memory]` |
| Cursor | `~/.cursor/mcp.json` | MCP server `myco-memory` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | MCP server `myco-memory` |
| Claude Desktop | `claude_desktop_config.json` | MCP server `myco-memory` |

Each file is copied to `<file>.mycobrain-backup-<timestamp>` (mode 0600) before it is changed. Setup merges into what is there: other hooks, other MCP servers and other settings are left alone. Running setup again changes nothing that is already in place and never adds a hook twice.

No secret is written into any of these files. The MCP entries carry `MEMORY_DATABASE_URL_FILE`, `MEMORY_GATEWAY_CREDENTIAL_FILE` and `MEMORY_GATEWAY_AUDIENCE`: paths to 0600 files under `~/.config/mycobrain/credentials/`, and an audience. Each runtime gets its own credential, so you can see which tool wrote a fact and revoke one tool without touching the others.

What setup records about its own changes is in `~/.config/mycobrain/setup-manifest.json`.

The `myco-memory` MCP server runs memory-only: it offers `brain_memory_context` and `brain_memory_write`, and its instructions tell the agent to recall with the first before acting and record durable facts with the second. In Cursor, Windsurf and Claude Desktop, which have no hooks, that is how memory works. The document engine's tools (`brain_context_pack`, `brain_ingest` and the rest) appear only when the server also has an engine API key.

## Embeddings and the worker

If Ollama is running, setup offers to pull `nomic-embed-text` so recall matches on meaning as well as words. It never installs Ollama. Without it, recall matches the words of your prompt against stored facts, which works well for names, places and numbers. To use OpenAI for stored facts instead: `mycobrain-memory config set embed.provider openai` (the key comes from `OPENAI_API_KEY`).

The background worker harvests finished sessions, embeds new facts and delivers writes saved while the database was unreachable. Setup picks the harvest model from what you have: `claude-cli` if `claude` is on your PATH, otherwise `codex-cli` if `codex` is, otherwise none (agents still write facts as they work). It then offers to install the worker as a launchd agent (macOS) or a systemd user service (Linux).

## The self-check

Setup finishes by running `mycobrain-memory health`, writing one fact with the new credentials and recalling it. That fact is then superseded by a one-line record, "Setup check passed (safe to ignore)", filed in the house `unassigned` as perishable. The next run of setup supersedes that record in turn, so there is only ever one.

Check on things any time:

```bash
mycobrain-doctor --memory
```

It reports the config, the database, the schema version, each runtime's credential, the hooks per runtime, the worker and Ollama, with the fix for anything that is off.

## Add your clients

Houses keep clients apart; entities are the people, projects and companies inside them. Only you (the owner) create them, so an agent can never widen its own scope.

```bash
mycobrain-memory house add riverton-parks "City of Riverton Parks"
mycobrain-memory entity add "Riverside Park renovation" --kind project --house riverton-parks
```

The next session's banner lists them.

When a fact changes, write the new one with `--supersedes <old id> --supersede-reason "..."`. Recall then shows only the new one; `mycobrain-memory history <ref or id>` shows both and the reason.

## Give an agent one client only

Your own agents (the bindings setup made) read and write every house. To give an agent, a contractor or a second machine access to one client and nothing else, add a binding scoped to that client's house:

```bash
mycobrain-memory binding add maple-agent --house maple-street-hoa --print --runtime claude-code
```

That creates the binding in the store, grants it read and write on `maple-street-hoa` only, capped at `normal` sensitivity, writes its credential to `~/.config/mycobrain/credentials/maple-agent.credential` (mode 0600), records it in the config, and prints the hook and MCP entries to paste into the project or tool that agent runs in. The credential is never printed. It then says how many of the current facts in `maple-street-hoa` the agent can read and how many are internal. Check it with `mycobrain-memory recall --as maple-agent -q "..."`. It finds the ordinary Maple Street facts and nothing from any other client, and its banner lists only the houses it can use. It does not find what you keep internal: prices, budgets, margins and private matters.

Which facts are internal? When a writer does not say, money and private matters are `internal` and everything else is `normal`. That covers domain `revenue` or `personal`, assertion type `price`, and anything the harvester's model flags as sensitive. Your own agents' banner reminds them to add `--sensitivity internal` for money and private matters. Facts written before 1.3 defaulted to `internal` and keep that. See "Sensitivity" in [memory-cli.md](memory-cli.md) for how to review them and share the ones the client's agent should see.

`--house` repeats for more than one client. `--read internal` lets it see internal facts in those houses too (the default is `normal`). `--write none` makes it read-only. `mycobrain-memory binding list` shows every binding and what it can reach; `mycobrain-memory binding revoke maple-agent` turns it off (its credential and grants are revoked; what it wrote stays).

Two rules the command applies for you, in case you ever provision by hand (`memory.provision_binding` and `memory.grant_capability`, see `memory-schema/README.md`): run them as the schema owner (`init` records the owner role as `ownerRole`; a superuser setup's owner, `<database>_owner`, cannot log in, so connect as the admin and `set role` to it), and give the credential a hint matching `^[a-z0-9_-]{4,32}$`. A binding capped at `normal` cannot write an `internal` fact, so its writes default to `--sensitivity normal`.

## Turn on Dream

Dream reads the store and proposes merges of duplicates, conflicts, stale facts, relationships, per-client dossiers and cross-client patterns. It only proposes; nothing changes until you approve it. It is off by default.

```bash
mycobrain-memory config set dream.enabled true
mycobrain-memory dream --dry-run      # what a pass would propose
mycobrain-memory review list
mycobrain-memory review approve <id>
```

Dream runs as its own binding (`dream`, with `propose`) and review as another (`review`, with `admin`). Create them once:

```bash
mycobrain-memory binding add dream --all-houses --read internal --capability propose
mycobrain-memory binding add review --all-houses --read internal --write none --capability admin
```

See "The background worker" in [memory-cli.md](memory-cli.md) for the other Dream settings.

## Uninstall

```bash
mycobrain-setup memory --uninstall
```

This removes exactly what setup added: its hooks, its MCP entries, the Codex hooks setting (put back the way it was) and the worker service. Files setup created are deleted when nothing else is left in them. A JSON file you have not changed since setup is put back byte for byte from the copy setup made before editing it. A file you changed keeps your changes and its own layout (indentation, line endings, final newline, key order), and only setup's entries come out. Then the backups are sorted, for every file type (JSON, TOML and the rest). A file that is again exactly what it was before setup loses every `*.mycobrain-backup-*` copy setup made of it. A file setup created and has now deleted loses its copies too. A file that differs from before setup keeps all of its copies, and uninstall names each one it kept, because a copy may be the only record of something. Setup also keeps each file's layout when it adds its entries: anything it does not change keeps its exact bytes, so a compact `"permissions": { ... }` or a one-line hook stays on one line, a one-line file stays one line, and the diff shows only what setup adds (plus a comma where a new entry follows an old one). Your memory itself stays: the config and credentials in `~/.config/mycobrain`, and the database. To remove those too, delete the directory and, for the Docker database, `docker rm -f mycobrain-memory-pg` (`docker volume rm mycobrain-memory-pgdata` deletes the data for good).

## All flags

```text
--database local|url        local Postgres + pgvector (default), or a connection string
--database-url-ref REF      env:NAME or file:/path holding the connection string (implies url)
--superuser-url-ref REF     a superuser connection, when the login above is not one
--database-name NAME        local database name (default mycobrain_memory)
--local-port N              look for local Postgres (or put the container) on this port
--template ID|FILE          agency | design-studio | architecture-firm | solo-consultant | custom | a JSON file
--business NAME             the business this memory serves
--owner ID                  your id in memory (lowercase)
--owner-name NAME           your name, as agents should refer to you
--house SLUG[=Name]         a client house to create now (repeatable)
--runtimes LIST             claude-code,codex,cursor,claude-desktop,windsurf (default: the ones installed)
--harvest PROVIDER          claude-cli | codex-cli | none (default: what is on PATH)
--command CMD               how hooks call the CLI (default: mycobrain-memory)
--no-hooks                  do not wire Claude Code / Codex hooks
--no-mcp                    do not add MCP server entries
--no-service                do not install the background worker service
--no-ollama                 skip the Ollama embeddings step
--yes, -y                   take every default without asking
--dry-run                   show what would happen; write nothing anywhere
--uninstall                 remove the hooks, MCP entries and service setup added
```

`mycobrain-memory setup` is the same command.
