# mycobrain-memory: the memory CLI and agent hooks

`mycobrain-memory` ships in `@mycobrain/mcp-server`. It reads and writes the portable memory store (the `memory` schema, whose SQL ships in the package under `memory-schema/`) through its credential-bound gateway functions, and it provides the three hooks that make memory automatic in Claude Code and Codex:

- **Session start** shows the few most recent lessons, then tells the agent where memory lives and how to write to it. The houses and entities it lists come from your own database.
- **Each prompt** ranks the store against what was just asked and shows the top hits. Sometimes a prompt names a house or entity from the catalog that session start cached: an entity by its full name, a house by its slug read as words or by a distinctive slug word no other house shares ("Riverton" for `riverton-parks`). In that case, facts about what it names come first, then facts that belong to no client, and other clients' facts are left out. If nothing matches what it names, the ranking stays as it was. Prompts under 40 characters are skipped. Every tenth prompt adds a short reminder to write down anything durable.
- **Session end** records where the transcript is, so the harvester can read it later. That is all it does.

Every hook exits 0. When the database is down or not configured, a hook prints a one-line "Memory unavailable" note for the agent (stdout) and the reason, such as `connect ECONNREFUSED`, on one line to stderr, which agents show only in verbose or debug views; the session carries on.

## Set up a new memory

The quickest way is `mycobrain-setup memory` (also `mycobrain-memory setup`): it finds or starts the database, runs `init` for you, wires the hooks and MCP entries, and checks a write and a recall. See [memory-quickstart.md](memory-quickstart.md). The rest of this section is `init` on its own.

`mycobrain-memory init` takes an empty Postgres database to a working memory for one business. It needs pgvector and pgcrypto on the server, and a connection that can create roles.

```bash
export MYCOBRAIN_ADMIN_URL="postgresql://postgres@127.0.0.1:5432/verdant_memory"   # a reference, never a flag value
mycobrain-memory init \
  --database-url-ref env:MYCOBRAIN_ADMIN_URL --superuser-url-ref env:MYCOBRAIN_ADMIN_URL \
  --business "Verdant Grove Landscape Architecture" --owner rosa --owner-name Rosa \
  --template architecture-firm --house maple-street-hoa="Maple Street HOA" \
  --runtime claude-code,codex --yes
```

Run it without `--yes` and it asks for anything missing, shows the plan and waits for a yes. `--dry-run` connects read-only, prints what it would do and writes nothing, in the database or on disk. Connection strings are only ever passed as references (`env:NAME` or `file:/path`).

What it does, in order (each step is skipped when already done, so running it again only adds what is missing):

1. Checks that pgvector and pgcrypto are available, and who it is connected as.
2. Places both extensions in the schema `extensions` (`0000_extensions.sql`, superuser). On managed Postgres where the login is not a superuser (Supabase, Neon, RDS), it uses extensions already there, tries to create them there, and otherwise explains how to enable them (Supabase: Database > Extensions, schema `extensions`).
3. With a superuser connection, creates a no-login owner role `<database>_owner` that bypasses row-level security. Without one, the login itself owns the schema and must bypass RLS (Supabase's `postgres` role does).
4. Applies `0001`-`0011` as that owner.
5. Bootstraps the business: tenant and house named after it, the owner, the template's houses and every `--house`, plus the business itself as an entity in its own house.
6. Creates the gateway login `<database>_service`: not a superuser, bypasses nothing, a member of `memory_gateway`. Its random password goes only into `~/.config/mycobrain/credentials/memory-service.url` (mode 0600), sent to the server as a SCRAM verifier.
7. Provisions one binding per `--runtime` (default `claude-code`), audience `mcp.<runtime>`, with read and write on the owner's facts up to `internal`. Each credential goes into `~/.config/mycobrain/credentials/<runtime>.credential` (0600). A binding whose local file was lost gets a new credential and the old one is revoked.
8. Writes the config with references to those files, the owner's and business's names, the primary house, the template, and the admin connection reference for `house add` and `entity add`.

It never prints a password or credential. A database already set up for a different business or owner is refused.

### Templates

| Template | Houses | Entity kinds |
|---|---|---|
| `agency` | one per client | client, person, campaign, vendor, partner |
| `design-studio` | one per client | client, project, brand, person, supplier |
| `architecture-firm` (also landscape architecture) | one per client | client, project, site, consultant, contractor, jurisdiction, supplier, person |
| `solo-consultant` | one for the practice | client, engagement, person |
| `custom` | from the interview | from the interview |

Each template also carries the "worth remembering" lines the session-start banner shows, example write commands, and the generic source kinds it expects. `mycobrain-memory template list`, `template show <id>` and `template validate <file>` inspect them.

`custom` starts with five questions (what the business does, who its clients or projects are, what must stay separate, what is costly to forget, which tools the work runs through) and writes a template JSON you can edit:

```bash
mycobrain-memory template interview --business "Verdant Grove" --out verdant.json   # asks the five questions
mycobrain-memory init --template ./verdant.json ...
```

Every question has a flag (`--does`, `--clients`, `--separate`, `--costly`, `--tools`) for scripts and agents. Interactive `init --template custom` runs the interview inline.

### Houses and entities

Houses and entities are created by the owner, never through the gateway, so no agent can widen its own scope. These use the admin connection `init` recorded (or `--admin-url-ref`):

```bash
mycobrain-memory house add riverton-parks "City of Riverton Parks"
mycobrain-memory house list
mycobrain-memory entity add "Riverside Park renovation" --kind project --house riverton-parks
```

The owner's own bindings read and write every house. The banner lists new houses and entities on the next session.

### Agent bindings

`init` makes one binding per runtime for the owner. Anything narrower (an agent for one client, a contractor, Dream's proposer and reviewer) is a binding you add on the same admin connection:

```bash
mycobrain-memory binding add maple-agent --house maple-street-hoa [--house ...] \
  [--read normal|internal] [--write normal|internal|none] [--capability propose|admin] \
  [--print] [--runtime claude-code|codex|cursor|claude-desktop|windsurf]
mycobrain-memory binding add dream --all-houses --read internal --capability propose
mycobrain-memory binding add review --all-houses --read internal --write none --capability admin
mycobrain-memory binding list
mycobrain-memory binding revoke maple-agent
```

`add` provisions the binding (principal and runtime name = the binding name, audience `mcp.<name>`), grants read (and write, unless `--write none`) on each `--house`, or on every house with `--all-houses`, up to the `--read` cap (default `normal`; `--write` defaults to the read cap and may not exceed it), plus any `--capability`. The credential is random, reaches the database only as a bcrypt hash, and goes to `credentials/<name>.credential` (0600); the config gets `bindings.<name>` with its audience, a reference to that file, and the binding's write defaults (`sensitivity`, and `house` when scoped). Nothing secret is printed. `--print` (or `--runtime`) prints the hook JSON with `--as <name>` and an MCP server entry for that binding. After creating it, `add` prints how many current facts in its houses the binding can read and how many are `internal` and out of its reach. These are counts only, nothing about what the facts say. When some are internal, it also prints the `--read internal` command that would widen it. Running `add` again adds only missing grants, and replaces a lost credential file (revoking the old credential). `revoke` disables the binding, revokes its credentials and grants, and removes the local file and config entry; facts it wrote stay. Adding a revoked name again re-activates it with a new credential.

The schema's own rules, applied for you: the name must match `^[a-z][a-z0-9_-]{1,62}$` and must not be the owner's id; the credential hint must match `^[a-z0-9_-]{4,32}$` (derived from the name); and provisioning runs as the schema owner, so the admin connection switches to `ownerRole` (`<database>_owner` after a superuser `init`, which cannot log in itself). A binding capped at `normal` has `internal` writes refused, which is why its writes default to `normal`. Its session banner lists only the houses its grants cover; `unassigned` appears only when it can write there.

## Configure

`init` writes this file for you; the keys below are for editing it by hand.

The config file is `~/.config/mycobrain/memory.json`. Set `MYCOBRAIN_MEMORY_CONFIG` to use a different path. It is always written with mode 0600, and it never holds the credential itself. It holds a reference to it instead (`env:NAME` or `file:/path`).

```bash
mycobrain-memory config set databaseUrl "postgresql://memory_service:...@127.0.0.1:5432/portable_memory"
mycobrain-memory config set bindings.claude-code.audience mcp.claude
mycobrain-memory config set bindings.claude-code.credentialRef file:~/.config/mycobrain/claude-code.credential
mycobrain-memory config set bindings.codex.audience mcp.codex
mycobrain-memory config set bindings.codex.credentialRef file:~/.config/mycobrain/codex.credential
mycobrain-memory config set ownerName "Rosa"
mycobrain-memory config set primaryHouse verdant-grove   # where lessons land by default
mycobrain-memory health
```

Environment variables take precedence over the file:

| Variable | Overrides |
|---|---|
| `MEMORY_DATABASE_URL` | `databaseUrl` |
| `MEMORY_GATEWAY_CREDENTIAL` | the credential (the value itself) |
| `MEMORY_GATEWAY_AUDIENCE` | the audience |
| `MEMORY_DATABASE_URL_FILE`, `MEMORY_GATEWAY_CREDENTIAL_FILE` | the same, read from a file (the plain variable wins); the MCP server reads these too |
| `MYCOBRAIN_MEMORY_AS` | the default binding (otherwise `binding`, then `claude-code`) |
| `MYCOBRAIN_STATE_DIR` | local state (default `~/.local/state/mycobrain`) |
| `MYCOBRAIN_MEMORY_QUEUE` | the harvest queue file |

The CLI never loads a `.env` file. Hooks run in whatever directory the agent started in, and a project's `.env` should not be able to change where memory goes.

Written by `init`: `databaseUrlRef` (a reference to the gateway connection string; `databaseUrl` wins when both are set), `businessName`, `template` or `templatePath` (the banner then adds the template's "worth remembering" lines and entity kinds), `adminDatabaseUrlRef`, `adminDatabase` and `ownerRole` (the owner connection for `house add` and `entity add`).

Optional keys: `houses` and `entities` (template additions shown in the banner; a store with `0010_catalog_read.sql` already reports every house and entity the binding may read, facts or not, and an older store only the names its facts use), `ollamaUrl`, `embedModel`, `hookSemantic` (rank per-prompt recall on meaning as well as words; off by default so hooks stay fast), `connectTimeoutMs`, `statementTimeoutMs`.

## Wire the hooks

```bash
mycobrain-memory hooks print --runtime claude-code   # merge into ~/.claude/settings.json
mycobrain-memory hooks print --runtime codex         # merge into ~/.codex/hooks.json
```

The command prints the JSON to stdout and the instructions to stderr. It changes no files. For Codex, hooks must also be enabled in `~/.codex/config.toml` with `hooks = true` under `[features]`.

The harvester (`mycobrain-memory worker`) runs its own headless agent sessions. It sets `MYCOBRAIN_MEMORY_HARVEST_CHILD=1` so those sessions do not recall, nudge, or queue themselves for another harvest.

## Commands

```text
recall   -q "<query>" [-n 12] [--house slug] [--entity name] [--fact-type t] [--width 400]
         [--heading text] [--no-semantic] [--match any|all] [--format text|json]
write    --text "..." | --text -   [--ref stable-slug]
         [--fact-type assertion|entity_record|lesson] [--assertion-type t] [--domain d]
         [--house slug] [--entity name] [--entity-kind k] [--relation r] [--lifecycle l]
         [--volatility v] [--sensitivity normal|internal] [--event-date YYYY-MM-DD]
         [--supersedes <assertion id> --supersede-reason "..."]
dossier  "<entity>"         the reviewed standing brief on one entity
history  <assertion-id|ref> [-n 50] [--format text|json]   what a fact replaced or was replaced by, and why
health                      reachability, readable count, newest write, outbox, embedder
outbox   list | drain | dismiss --id N --note "..."
hook     session-start | prompt | session-end      (agent JSON on stdin)
hooks    print --runtime claude-code|codex
config   path | show | set <key> <value>
worker   [--once] [--only harvest,embed,outbox,dream,backup]
dream    [--dry-run] [--kind duplicate,conflict,staleness,relationship,dossier,pattern]
review   list [--kind k] [--status open|approved|rejected|applied|all] | approve <id> [--note text] | reject <id> --note text
backup                      pg_dump of the memory schema, with rotation
service  print | install | uninstall [--platform launchd|systemd]
init     [--database-url-ref ref] [--superuser-url-ref ref] [--business name] [--owner id] [--owner-name name]
         [--template id|file] [--house slug[=Name]]... [--runtime claude-code,codex]
         [--owner-role r] [--service-role r] [--yes] [--dry-run]
template list | show <id|file> | validate <file>... | interview [--business name] [--out file]
house    add <slug> ["Display Name"] | list     [--admin-url-ref ref]
entity   add "<Name>" --kind <kind> --house <slug>   [--admin-url-ref ref]
binding  add <name> --house <slug>... | --all-houses [--read c] [--write c|none] [--capability propose|admin]
         [--print] [--runtime r] | list | revoke <name>   [--admin-url-ref ref] [--owner-role r]
```

`--as <binding>` works with every command, before or after it, and picks which credential and audience to use. `<command> --help` prints that command's usage.

**Sensitivity.** When you do not pass `--sensitivity`, `write` picks it per fact. Money and private matters are `internal`: domain `revenue` or `personal`, assertion type `price`, or fact type `pricing_outcome`. Everything else is `normal`, so an agent scoped to a client (which reads `normal` only) sees the ordinary facts about that client. Anything else you want kept to the owner's agents, such as a margin noted under `delivery` or a confidence, takes `--sensitivity internal`. The owner's hook banner says so. A binding whose config carries `sensitivity: normal` (what `binding add` records for a `normal` write cap) always writes `normal`. The harvester applies the same rule, and it also asks the model to flag money and private matters as sensitive, which makes them `internal`. Give the owner's own agent bindings read and write grants at `internal`, so they recall everything they wrote. See "Sensitivity and agent bindings" in `memory-schema/README.md`.

Facts already in the store keep the sensitivity they were written with; nothing reclassifies them. Before 1.3 every write defaulted to `internal`, so an older store's client facts are invisible to a client's scoped agent. To review that: `binding add` prints how many current facts in its houses the new binding can read and how many are internal. Compare what the scoped agent sees (`mycobrain-memory recall --as maple-agent -q "..."`) with what you see. To share one fact, write it again with `--supersedes <id> --supersede-reason "shared with the client" --sensitivity normal`. The old copy stays in its history. To show the binding everything in its houses, add it again with `--read internal`.

`brain_memory_write` (MCP) uses the same rule when a call leaves `classification.sensitivity` out. An agent can also set `classification.sensitive: true` to mark money or a private matter that the domain and type would not catch. An explicit `sensitivity` always wins. An MCP server whose credential is capped at `normal` (a client's scoped agent) passes `"sensitivity": "normal"` for money facts, or the store refuses them.

**Recall** combines meaning and words when a local Ollama with `nomic-embed-text` answers at `127.0.0.1:11434`. Otherwise it uses words only. A sentence is reduced to its distinctive terms joined with OR, so the most matched terms rank highest and none of them is required. The MCP tool `brain_memory_context` ranks a `query` the same way (hybrid when Ollama answers, using the `ollamaUrl`/`embedModel` in this config; `MEMORY_SEMANTIC=off` turns that off), so an agent in Cursor or Claude Desktop can ask in plain sentences. Pass `match: "all"` to require every word.

**Write** checks the house and entity against the database, using the same resolver the write uses. The CLI keeps no list of valid names. An unknown or ambiguous name is refused, and the message lists the houses and entities this binding can see. When no house is given, a lesson goes to `primaryHouse` and any other fact goes to `unassigned`. The CLI never guesses a house. Dossiers, patterns and pricing outcomes come only from the reviewed derived path, so they cannot be written here.

**History.** Recall shows current facts only. `mycobrain-memory history <ref>` (the `--ref` a fact was written with) or `history <assertion-id>` shows the whole supersession chain, oldest first: each fact, when it was superseded, by which fact and with what `--supersede-reason`, and which one is current. Times are shown in your local time zone with the UTC offset (`2026-10-14 19:24 -07:00`); `--format json` gives them in UTC. It reads through the gateway (`memory.read_authenticated_history`, schema `0011`), so a binding sees only the part of a chain its grants cover. A store older than `0011` gets `init` again to add it.

**Outbox.** A write is saved locally before the first network attempt. If the store cannot be reached, the command exits 75 (queued, not yet stored) and `mycobrain-memory outbox drain` delivers the write later with the same idempotency key, so it is never stored twice. A write the store rejects during a drain is held for review rather than retried. Writes to one `--ref` are delivered in the order they were made. Nothing is deleted. A reviewed write is dismissed with a note and kept as evidence. Only the binding name is stored, never the credential.

Exit codes: 0 ok, 1 refused or failed, 2 usage, 3 outbox unavailable, 75 queued locally. Hooks always exit 0.

## The background worker

`mycobrain-memory worker` is one long-running process for everything memory does on its own. It replaces a set of separately scheduled jobs with one thing to install, one lock and one log.

| Task | What it does | Default |
|---|---|---|
| `outbox` | Delivers writes saved while the store was unreachable. | every 2 minutes |
| `harvest` | Reads finished Claude Code and Codex sessions from the queue the session-end hook fills, asks a small model for the durable facts in each, and writes them through the gateway. | every 5 minutes |
| `embed` | Gives facts that have no vector yet an embedding, so recall can match on meaning. | every 10 minutes |
| `dream` | Proposes duplicate, conflict, staleness and relationship findings, entity dossiers and cross-client patterns. Proposes only. | daily, **off** |
| `backup` | `pg_dump` of the `memory` schema to a local directory, with rotation. | daily, **off** |

`--once` runs each enabled task one time, prints one line per task (outcome and counts), and exits (1 if any task failed). `--only` limits the run to the listed tasks. Only one worker runs at a time (`<stateDir>/worker.lock`); a second one exits at once. SIGTERM or SIGINT finishes the item in hand, releases the lock and exits 0. When the store cannot be reached, that task waits twice as long each time, up to `worker.maxBackoffSeconds`; the others carry on.

The log (`<stateDir>/logs/worker.log`, JSON lines) records task names, counts, durations and error kinds. It never records fact text, transcript text, model output or a credential.

**Harvest.** The session-end hook appends to `harvest-queue.jsonl`; the worker drains it under the same `<queue>.lock` and removes an entry only after its facts are written, so a session that ends mid-run is never lost. A finished transcript is recorded in a ledger and not read twice; a transcript that fails three times is quarantined. Finished Codex sessions are also found in `~/.codex/sessions` when a `codex` binding is configured, because Codex does not always fire its session-end hook. The prompt lists the houses and entities the binding can actually see, so the model cannot invent one; an entity fact takes the house the store already files that entity under, and a name the store refuses is dropped from the fact (the text still names it) rather than guessed. Facts are written as the binding of the runtime that produced the transcript, and the gateway assigns attestation, authority and confidence as it does for any agent write. Secret-shaped text is dropped. The transcript is the model's prompt, so the model runs isolated from your own setup: `claude` with `--setting-sources project` in an empty directory, `model-cwd` under the state directory (none of your user or project settings, hooks, plugins or permissions load). Claude Code keeps a folder in `~/.claude/projects` for each directory it runs in; after each run, the harvester removes the one for `model-cwd` if it holds nothing, and leaves every other folder alone, `--settings '{"disableAllHooks":true}'`, `--strict-mcp-config` with an empty `--mcp-config`, no tools, no skills and no saved session; `codex exec` with `--ignore-user-config`, `--ignore-rules`, `-c features.hooks=false`, read-only and ephemeral. It also sets `MEMORY_HARVEST_CHILD=1`, so Myco's own hooks do nothing in it. `--bare` is not used because it drops subscription auth.

A transcript is skipped only when it has no text from the user, is under 80 characters of dialogue, or is one of the harvester's own sessions; a short session that records one decision is still read. Each run's summary counts skips by reason (`skipped_too_short`, `skipped_no_user_text`, `skipped_harvest_child`, `skipped_already_harvested`, `skipped_duplicate_entry`), and `worker --once` prints that summary per task; neither ever includes transcript text.

**Model providers** (`harvest.provider`, reused by Dream unless `dream.provider` is set):

| Provider | Runs | Needs |
|---|---|---|
| `claude-cli` (default) | `claude -p --model haiku` | your Claude subscription; no key |
| `codex-cli` | `codex exec --sandbox read-only --ephemeral` | your Codex subscription; no key |
| `anthropic-api` | Messages API | `harvest.apiKeyRef`, default `env:ANTHROPIC_API_KEY` |
| `openai-api` | Chat Completions | `harvest.apiKeyRef`, default `env:OPENAI_API_KEY` |
| `none` | nothing; harvest is off | |

**Embeddings** (`embed.provider`): `ollama` with `nomic-embed-text` at `127.0.0.1:11434` (default, local, keyless), `openai` with `text-embedding-3-small`, or `none`. An embedder that does not answer is skipped quietly; recall still works on words. The embed binding needs `write`. Per-prompt and `recall` queries still embed through Ollama, so choose `ollama` if you want hybrid recall today.

**Dream** is off until `dream.enabled` is true. It runs as `dream.binding` (default `dream`, which needs `read`, `write` and `propose`) and every finding becomes a proposal through the 0006 gateway functions. Nothing applies on its own, dossiers included. Proposals are keyed on their inputs, so a pass over unchanged facts writes nothing new and a rejected finding is not raised again. Each kind is capped per run (`dream.maxPerKind`) and skipped while its open queue is full (`dream.queueCeiling`). Patterns need `dream.patternScope` (the entity and house that cross-client patterns are filed under, usually the business itself), at least two entities of evidence, and no entity or house named in the text. `mycobrain-memory dream --dry-run` shows what a pass would propose and writes nothing.

**Review** runs as `dream.reviewBinding` (default `review`), which needs `admin`; the proposing binding does not have it, so an agent cannot approve its own work. Approving a dossier or pattern records the review and writes the derived record in one transaction, exactly as proposed, at authority 1, below every fact it came from. Approving a conflict, staleness or relationship finding records the decision only. An approved duplicate is merged by the worker once the schema provides `apply_dream_merge`; until then approval is recorded and nothing is merged. A rejection needs `--note`, which stays on record.

**Backup** needs a role that can read the `memory` schema (the agents' service login cannot). Point `backup.databaseUrlRef` at its connection string with `env:NAME` or `file:/path`, or set `MEMORY_BACKUP_DATABASE_URL` for one run. The password reaches `pg_dump` through its environment, not its arguments. Each dump is checked with `pg_restore --list`, written 0600, and the newest `backup.keep` are kept. Without `pg_dump` on PATH the command says so and does nothing.

**Health** now includes a `worker` section: whether it is running, its heartbeat, the last run, outcome and counts per task, the harvest queue depth and the outbox depth.

### Run it as a service

```bash
mycobrain-memory service print      # shows the launchd plist (macOS) or systemd user unit (Linux)
mycobrain-memory service install    # writes it and starts it
mycobrain-memory service uninstall
```

One service runs `mycobrain-memory worker`: `~/Library/LaunchAgents/dev.mycobrain.memory-worker.plist`, or `~/.config/systemd/user/mycobrain-memory-worker.service`. Its PATH includes `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin` so it can find `claude`, `codex` and `pg_dump`. It carries no credential; the worker reads the same config file as the CLI.

### Worker settings

All optional. Set nested keys with `mycobrain-memory config set <section>.<key> <value>`; numbers, booleans, arrays and objects are given as JSON.

| Key | Default |
|---|---|
| `worker.intervals.{outbox,harvest,embed,dream,backup}` | 120, 300, 600, 86400, 86400 (seconds) |
| `worker.maxBackoffSeconds` | 1800 |
| `worker.logFile` | `<stateDir>/logs/worker.log` (`-` for stderr) |
| `harvest.provider` / `.model` / `.command` / `.apiKeyRef` / `.timeoutSeconds` | `claude-cli` / provider default / found on PATH / provider default / 300 |
| `harvest.binding` | the default binding, used when a transcript's runtime has no binding of its own |
| `harvest.maxSessionsPerRun` / `.maxFacts` / `.sourceKind` | 25 / 5 / `manual` |
| `harvest.discoverCodexSessions` | true (only acts when a `codex` binding exists) |
| `embed.provider` / `.model` / `.url` / `.apiKeyRef` / `.binding` / `.batch` / `.maxPerRun` | `ollama` / `nomic-embed-text` / `http://127.0.0.1:11434` / `env:OPENAI_API_KEY` / default binding / 64 / 2000 |
| `dream.enabled` | false |
| `dream.binding` / `.reviewBinding` | `dream` / `review` |
| `dream.kinds` | all six |
| `dream.minAtoms` / `.maxPerKind` / `.queueCeiling` / `.maxPatterns` | 5 / 8 / 12 / 3 |
| `dream.staleDays` | `{"deal_clock": 21, "perishable": 14}` |
| `dream.patternScope` | unset (patterns skipped): `{"entity": "...", "entityKind": "...", "house": "..."}` |
| `dream.applyApprovedMerges` | false (hook point; no effect until the schema has `apply_dream_merge`) |
| `backup.enabled` / `.dir` / `.keep` / `.databaseUrlRef` | false / `<stateDir>/backups` / 14 / unset |

Keys that would hold a secret (`*apiKey`, `*password`, `*token`, `backup.databaseUrl`) are refused; use the `Ref` form.

## Testing

```bash
npm test                                   # unit tests, no database needed
node --test memory-schema/*.test.mjs       # schema contract checks, no database needed
cd memory-schema && PGHOST=127.0.0.1 PGPORT=5432 KEEP_DATABASE=1 ./verify.sh && cd ..
# export the PORTABLE_MEMORY_E2E_* values it prints, then:
MYCOBRAIN_INIT_E2E_SUPERUSER_URL=postgresql://postgres@127.0.0.1:5432/postgres npm run test:e2e:memory-cli
```

`MYCOBRAIN_INIT_E2E_SUPERUSER_URL` enables the `init` suite: it creates databases named `init_test_*` on that (local, throwaway) cluster, runs `init` for the architecture-firm and agency templates, a managed-Postgres login that is not a superuser, and a dry run, checks the banner and a write/recall round trip, and drops everything it created.

The `AGENT` pair is the owner's own agent (reads and writes `internal`) and drives the default-sensitivity recall test; the `SCOPED` pair is an agent capped to one client house and drives the scoped-banner test. Both tests are skipped when their pair is unset.

The end-to-end suites refuse any database whose name does not contain `verify`. The worker suite also provisions a dream and a review binding as the schema owner, through `PORTABLE_MEMORY_E2E_ADMIN_URL` or the verifier's fixed owner role on the same database. Every model in the tests is a fake: no test runs `claude` or `codex`, calls an API, or installs a service.
