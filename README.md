# Open Brain – MCP server

One shared memory layer for Cursor, Claude, and any MCP client: thoughts stored in **Postgres + pgvector**, exposed via an **MCP server** with semantic search and capture.

- **Capture**: Save thoughts from any client; each is embedded and stored with its row id.
- **Retrieve**: Semantic search by meaning, list recent thoughts, or view stats. Results include the row id.
- **Invalidate**: Soft-delete a thought by id — it stops appearing in search and counts but is never hard-deleted.
- **Same brain everywhere**: One Postgres DB and one MCP server; point Cursor, Claude Desktop, and other clients at it.
- **Private door**: Run the server on a home server in Docker, and connect each client over your tailnet. See [Private door on a home server](#4-private-door-on-a-home-server-http-mode).

## Prerequisites

- **Node.js** 22+
- **Postgres** 15+ with the **pgvector** extension (e.g. [Supabase](https://supabase.com) free tier, or self‑hosted).
- **OpenAI API key** (for embeddings), **Google AI Studio API key** (see [Using Google AI Studio](#using-google-ai-studio)), or **Ollama** for free local embeddings (see [Using Ollama](#using-ollama-free-embeddings) below).

## Finish setup on this machine

1. **Build** (in a terminal where Node/npm are available):
   ```bash
   cd open_brain
   npm install
   npm run build
   ```
2. **Env**: Edit `.env` in the project root and set `DATABASE_URL` and your embedding provider key (`OPENAI_API_KEY`, `GOOGLE_API_KEY`, or use `EMBEDDING_PROVIDER=ollama`).
3. **Database**: If you don’t have a DB yet, follow [Database setup](#1-database-setup) below (Supabase free tier is the easiest). Then run [schema.sql](schema.sql) once.
4. **Client**: Add the Open Brain MCP server in your MCP client (see [Connect clients](#3-connect-clients) below), then reload.

---

## Using Ollama (free embeddings)

To avoid paying for OpenAI, you can use **Ollama** with **nomic-embed-text** (runs locally, no API key).

1. **Install Ollama** from [ollama.com](https://ollama.com) and start it.
2. **Pull the embedding model:**  
   `ollama pull nomic-embed-text`
3. **In `.env`:** set `EMBEDDING_PROVIDER=ollama`. Optionally set `OLLAMA_HOST=http://localhost:11434` if Ollama runs elsewhere. You do **not** need `OPENAI_API_KEY`.
4. **Database:** The Ollama model uses **768 dimensions** (not 1536). If you already have a `thoughts` table from the OpenAI schema, drop it and re-run the Ollama schema:  
   In Supabase SQL Editor, run `DROP TABLE IF EXISTS thoughts;` then paste and run the contents of [schema-ollama.sql](schema-ollama.sql).
5. **Cursor MCP:** In the Open Brain server env, include `EMBEDDING_PROVIDER=ollama` (and optionally `OLLAMA_HOST`). No `OPENAI_API_KEY` needed.
6. Restart Cursor (or reload the window).

After that, capture and search use your local Ollama embeddings. You cannot mix OpenAI (1536) and Ollama (768) in the same table.

---

## Using Google AI Studio

To use **Google AI Studio (Gemini)** for embeddings instead of OpenAI:

1. **Get an API key** at [Google AI Studio](https://aistudio.google.com/app/apikey). Sign in, create or select a project, and create an API key.
2. **In `.env`:** set `EMBEDDING_PROVIDER=google` and `GOOGLE_API_KEY=your-key`. You do **not** need `OPENAI_API_KEY`.
3. **Database:** Google embeddings use **768 dimensions** (same as Ollama). Use the same schema: if you don’t already have a 768-dim table, run [schema-ollama.sql](schema-ollama.sql) (or run `DROP TABLE IF EXISTS thoughts;` then the contents of schema-ollama.sql).
4. **Cursor MCP:** In the Open Brain server env, include `EMBEDDING_PROVIDER=google` and `GOOGLE_API_KEY`. No `OPENAI_API_KEY` needed.
5. Restart Cursor (or reload the window).

You cannot mix different embedding dimensions in the same table (OpenAI 1536 vs Ollama/Google 768).

---

## 1. Database setup

Open Brain needs **Postgres 15+** with the **pgvector** extension. The easiest way is [Supabase](https://supabase.com) (free tier, pgvector included).

### Option A: Supabase (recommended, free)

1. **Create an account**  
   Go to [supabase.com](https://supabase.com) and sign up (GitHub or email).

2. **Create a project**  
   - Click **New project**.  
   - Choose your **organization** (or create one).  
   - Set **Name** (e.g. `open-brain`), **Database password** (save it somewhere safe), and **Region**.  
   - Click **Create new project** and wait until it’s ready.

3. **Get the connection string**  
   - In the left sidebar: **Project Settings** (gear) → **Database**.  
   - Under **Connection string** choose **URI**.  
   - Copy the URI. It looks like:  
     `postgresql://postgres.[ref]:[YOUR-PASSWORD]@aws-0-[region].pooler.supabase.com:6543/postgres`  
   - Replace `[YOUR-PASSWORD]` with the database password you set in step 2.  
   - **If your password has special characters** (`@`, `#`, `/`, `%`, etc.), they must be URL-encoded in the URI. Run:  
     `node scripts/encode-password.mjs "YourPassword"`  
     and use the output in place of the password in the URL.  
   - Put this full URI in your `.env` as `DATABASE_URL`.

4. **Run the schema**  
   - In the left sidebar: **SQL Editor**.  
   - Click **New query**.  
   - Open [schema.sql](schema.sql) in this repo, copy its **entire** contents, paste into the editor, and click **Run** (or Ctrl+Enter).  
   - You should see “Success. No rows returned.” The `thoughts` table and vector index are now created.

5. **Use the same `DATABASE_URL`** in your `.env` and in Cursor’s MCP config for the Open Brain server.

### Option B: Other Postgres (with pgvector)

If you use another host (e.g. Neon, Railway, or your own server):

- Ensure **pgvector** is enabled (run `CREATE EXTENSION IF NOT EXISTS vector;` if needed).
- Connection string format: `postgresql://USER:PASSWORD@HOST:PORT/DATABASE`.
- Run the contents of [schema.sql](schema.sql) once (e.g. via `psql $DATABASE_URL -f schema.sql` or your host’s SQL runner).

## 2. Install and run the MCP server

```bash
cd open-brain
npm install
npm run build
```

Set environment variables (or use a `.env` file with something like `dotenv` if you add it):

- **`DATABASE_URL`** – Postgres connection string (e.g. `postgresql://user:pass@host:5432/dbname`).
- **`OPENAI_API_KEY`** – OpenAI API key for embeddings (default provider).
- **`GOOGLE_API_KEY`** – Google AI Studio API key when `EMBEDDING_PROVIDER=google` (get one at [Google AI Studio](https://aistudio.google.com/app/apikey)).
- **`EMBEDDING_PROVIDER`** – Optional. Set to `ollama`, `google`, or `gemini` to use that provider instead of OpenAI.

Run the server (stdio; clients will start it as a subprocess):

```bash
npm start
# or for development: npm run dev
```

## 3. Connect clients

Any MCP client (Cursor, Claude Desktop, etc.) can connect to Open Brain. Add a server entry that runs the built server and passes the required env.

**Server entry shape:** `command`: `"node"`, `args`: path to `dist/index.js` (absolute path, or relative to the workspace if your client uses this repo as the working directory). Include `env` with `DATABASE_URL` and your embedding provider key (`OPENAI_API_KEY`, or `GOOGLE_API_KEY` + `EMBEDDING_PROVIDER=google`, or use Ollama and set `EMBEDDING_PROVIDER=ollama`).

Example (replace the path and env values with your own):

```json
{
  "mcpServers": {
    "open-brain": {
      "command": "node",
      "args": ["/path/to/open_brain/dist/index.js"],
      "env": {
        "DATABASE_URL": "postgresql://user:password@host:5432/database",
        "GOOGLE_API_KEY": "your-key",
        "EMBEDDING_PROVIDER": "google"
      }
    }
  }
}
```

- **Cursor:** Settings → MCP, or project-level `.cursor/mcp.json` (see your client’s docs for config location).
- **Claude Desktop:** e.g. `%APPDATA%\\Claude\\claude_desktop_config.json` on Windows.
- **Abacus AI Deep Agent:** [MCP Servers How-to](https://abacus.ai/help/chatllm-ai-super-assistant/mcp-servers). Go to **Configure MCP** → paste the JSON below into **MCP JSON Config** (paste only the inner object; do not wrap in `mcpServers`). Replace `DATABASE_URL` and `OPENAI_API_KEY` with your values. The server runs in Abacus’s environment and needs no local files—only env vars.

**Abacus AI — copy this into MCP JSON Config:**  
Replace `@yourusername` with your npm scope if you published the package (or use the maintainer's published package name).

```json
{
  "open_brain": {
    "command": "npx",
    "args": ["-y", "@yourusername/open-brain"],
    "env": {
      "DATABASE_URL": "postgresql://user:password@host:5432/database",
      "OPENAI_API_KEY": "your-key"
    }
  }
}
```

For **Google** or **Ollama** embeddings, add `EMBEDDING_PROVIDER` and the matching key to `env` (see [Using Google AI Studio](#using-google-ai-studio), [Using Ollama](#using-ollama-free-embeddings)).

**Cursor / Claude Desktop** — use the same block but nest it under `mcpServers`: `{ "mcpServers": { "open_brain": { ... } } }`.

Restart the client after changing the config.

## 4. Private door on a home server (HTTP mode)

The private door is one HTTP server on your tailnet. All your clients use the same server and the same database, so you do not need a copy of the server on each machine. The door has all 5 tools at `http://<tailnet-ip>:8787/mcp`.

**WARNING:** The private door has no sign-in. Each device on your tailnet can read and change your notes. Add a Tailscale ACL that permits port 8787 only from your own devices.

**CAUTION:** Outside Docker, do not set `PRIVATE_LISTEN_HOST` to an address that another network can reach. The door has no sign-in, and the host check is not access control. The default `127.0.0.1` opens the door to this machine only. In Docker, the Compose file sets `0.0.0.0` in the container and publishes the port on `TAILNET_IP` only.

### First five minutes

You need Docker with Compose, and Tailscale on the home server.

1. Copy the example file: `cp .env.example .env`.
2. In `.env`, set these values:
   - `TAILNET_IP`: the tailnet address of the home server (`tailscale ip -4`).
   - `PRIVATE_ALLOWED_HOSTS`: the same address, with no port. If your clients use a MagicDNS name, add the name too, separated by a comma.
   - `POSTGRES_PASSWORD`: a long password of letters and digits only.
   - `EMBEDDING_PROVIDER=ollama`.
3. Start the database: `docker compose up -d postgres`.
4. Apply the schema: `docker compose run --rm open_brain npm run migrate`. The output starts with `OK: applied migration 1, 2`.
5. Start the stack: `docker compose up -d`.
6. Pull the embedding model: `docker compose exec ollama ollama pull nomic-embed-text`.
7. Make sure that the door is ready: `curl http://<tailnet-ip>:8787/readyz`. The result is `{"status":"ready",...}`.
8. Connect one client (see the blocks below).
9. In the first client, ask: "Remember in scope house: the furnace filter size is 20x25x1."
10. In a second client, ask: "Search scope house: what is the size of the furnace filter?" The fact with `20x25x1` comes first.

### Client blocks

Replace `<tailnet-ip>` with the tailnet address of the home server.

**Claude Code** (also the Code tab of Claude Desktop, which uses the same settings):

```bash
claude mcp add --transport http --scope user open-brain http://<tailnet-ip>:8787/mcp
```

**Cursor** (`.cursor/mcp.json` or the global MCP settings):

```json
{
  "mcpServers": {
    "open-brain": { "url": "http://<tailnet-ip>:8787/mcp" }
  }
}
```

**Claude Desktop chat** (not tested yet): Claude Desktop chat reads local servers from its configuration file. A bridge such as `mcp-remote` can connect it to the door. If it does not work, use the public door through the cloud connector when a later release adds it.

```json
{
  "mcpServers": {
    "open-brain": { "command": "npx", "args": ["-y", "mcp-remote", "http://<tailnet-ip>:8787/mcp", "--allow-http"] }
  }
}
```

**Phone:** the phone app connects through the Anthropic cloud, which can not reach the tailnet. A later release adds a public door for the phone.

Each client must give `scope` in `capture_thought`, `search_brain` and `list_recent`. Add this text to the instructions of each client, then restart the client:

> Use scope house for home facts, work for project facts, career for the job search, personal for private facts such as family and health, and general for other facts that are not private. Use all only when I ask across topics.

### If the private door does not connect

Do these checks in order:

1. Run `curl http://<tailnet-ip>:8787/healthz`. If you get `403`, read the log line of the request:
   - `rejected_host`: the host name that the client uses is not in `PRIVATE_ALLOWED_HOSTS`. Add that name with no port.
   - `rejected_origin`: the client sent an `Origin` header, as a browser does. The private door refuses each browser request, so that a web page can not use your notes.
2. If you get no connection, make sure that `TAILNET_IP` is the address of `tailscale ip -4`, and that the device is on the tailnet. A request to the LAN address gets no connection, as designed.
3. If the client refuses the address, it can refuse plain HTTP for an address that is not localhost. Claude Code and Cursor accept it.
4. Run `curl http://<tailnet-ip>:8787/readyz`. The door keeps the result of the embedding check for 30 seconds, so after a fix, wait 30 seconds before you check again. The body names the failed check:
   - `embedding`: the model is not pulled. Run `docker compose exec ollama ollama pull nomic-embed-text`.
   - `schema`: the migration is not applied. Run `docker compose run --rm open_brain npm run migrate`.
   - `database`: Postgres does not run. Run `docker compose ps` and `docker compose logs postgres`. Make sure that `POSTGRES_PASSWORD` has letters and digits only.
5. Read the log: `docker compose logs open_brain`. Each request has one JSON line. A start error has a code: see [docs/errors.md](docs/errors.md).

### Deploy a new version

1. Run `git pull`.
2. Stop the server: `docker compose stop open_brain`. An old server process can hold a lock on the table, and `npm run migrate` stops after a 10-second lock wait.
3. Build the image: `docker compose build open_brain`.
4. If the database has notes and the new version has a new migration, make a backup (see below).
5. Apply the migrations: `docker compose run --rm open_brain npm run migrate`. A run also labels the rows that an old process stored with no model.
6. Start the server: `docker compose up -d`.
7. If the scopes changed, update the instructions of each MCP client. Then restart each client.
8. Check the door:
   1. `curl http://<tailnet-ip>:8787/healthz` shows the version of `package.json`. If the update did not change that number, read `scopes` in the start line of `docker compose logs open_brain`.
   2. `curl http://<tailnet-ip>:8787/readyz` shows `ready`.
   3. `brain_stats` in a client shows the count that you expect.
   4. A search for a known part number (for example `20x25x1`) returns the fact first.

**Backup before a migration.** Use a folder outside the repository, because a dump contains your notes:

```bash
umask 077
docker compose exec -T postgres pg_dump -U open_brain -d open_brain -Fc > /path/to/dumps/before-002.dump
ls -l /path/to/dumps/before-002.dump
```

Make sure that the file is not empty.

### Roll back to an earlier version

A migration is not undone. The earlier version can still use the table.

**CAUTION:** Do not run `git pull` in this procedure. It can bring the new code back.

With Docker Compose:

1. Stop the server: `docker compose stop open_brain`.
2. Check out the earlier commit: `git checkout <commit>`. The last version with 3 scopes is `472756a`.
3. Build the image: `docker compose build open_brain`.
4. Start the server: `docker compose up -d`.
5. Read the start line in `docker compose logs open_brain`. If `scopes` has 3 values, the version with 3 scopes runs. `/healthz` can not show this, because the version number is the same.
6. Before the next update, run `git checkout main`.

Without Docker (stdio mode):

1. Stop each MCP client that runs the server.
2. Check out the earlier commit: `git checkout <commit>`.
3. Install its packages: `npm ci`. This command also builds `dist/`.
4. Start the clients. Ask one client to search with scope `career`. If the error lists `house, work, general`, the version with 3 scopes runs.
5. Before the next update, run `git checkout main`.

After a rollback to 3 scopes:

- The rows with `career` and `personal` stay in the database, but the server does not show them. They show again after the next update.
- A client can store a private fact in `general`, because `personal` does not exist. Review the `general` rows again (see the caution in [MCP tools](#mcp-tools)).

**CAUTION:** Do not put the old scope check back while `career` or `personal` rows exist. The command fails until each such row has another scope.

### Start at boot and backups

- `deploy/open-brain.service.example` is a systemd unit. It waits for Docker and for the tailnet address, then runs `docker compose up -d`. The file has the install steps.
- `deploy/backup.example.sh` writes one dump each night with mode 600 and removes dumps that are older than 14 days. The file has the weekly copy step and a restore test in a scratch container.
- After you install the unit, do one power cycle of the home server. The private door must answer with no manual work.

### Run the tests

1. Start a throwaway test database: `npm run test:db:up`.
2. Set `TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:54329/open_brain_test` in the shell.
3. Run `npm test`. The tests use the stub embedder and never read `.env`.
4. Stop the test database: `npm run test:db:down`.

See "Tests" in [AGENTS.md](AGENTS.md) for the rules.

## MCP tools

> **Breaking change (unreleased).** `capture_thought`, `search_brain` and `list_recent` now require `scope`. A call with no `scope` fails. Each tool also rejects an unknown key, for example a misspelled one. The server needs Node.js 22 or later (`engines >=22`). After you update, run `npm run build`, then `npm run migrate`, and update the capture instructions of each client. See [CHANGELOG.md](CHANGELOG.md).

| Tool | Purpose |
|------|--------|
| **capture_thought** | Save a thought (`content` of 800 words or less, required `scope`, optional `source`). For a longer note, see [Long notes](#long-notes). It is embedded and stored. Returns the row id and the scope. Optional `supersedes` (private door and stdio only): the id of a fact that the new fact replaces. The old fact becomes invalid in the same transaction. If the id is unknown or already invalid, the call fails and stores nothing. |
| **search_brain** | Hybrid search in one scope: by meaning (vector) and by text (e.g. “furnace filter size”, “What size is 20x25x1?”). A row that contains a part number of the query comes first. If the embedding fails, the result has the text matches only, with a note on the first line. Each result includes its scope and its row id. |
| **list_recent** | List recent thoughts of one scope (optional: last N days). Each result includes its scope and its row id. |
| **brain_stats** | Count of thoughts and activity in the last 7 and 30 days. |
| **invalidate_thought** | Soft-delete a thought by id. It stops appearing in `search_brain`, `list_recent`, and `brain_stats`. The row is hidden, not deleted — reversible in SQL if needed. |

`scope` has one of these values:

| Value | Use |
|---|---|
| `house` | Home facts, for example filter sizes and part numbers. |
| `work` | Project facts. |
| `career` | Job search, applications, interviews, skills and career goals. |
| `personal` | Family, health and other private facts of life. |
| `general` | Each other fact that is not private. A row from before migration 1 has `general`. |
| `all` | Search and list only: each scope. Use it only when the user asks across topics. |

To move a fact to another scope, capture it again with the new scope and with no `supersedes`. Then call `invalidate_thought` with the old id.

**CAUTION: Review each `general` row before a later version opens the public door.** The public door (a later phase) can read `house` and `general`, so a private note in `general` could show on the phone. Review each valid `general` row, not only the old ones, because a client can store a private fact there at any time. Move each private row to `personal`, `career` or `work`.

Limits: `content` has a maximum of 800 words. `content` and `query` have 1 to 8192 characters, and `source` has a maximum of 64 characters. A word is a piece of text between white space. The character limit counts UTF-16 units, as JavaScript does.

### Long notes

A note of more than 800 words goes into a Google Doc, and Open Brain stores a short note that points to it.

1. The client calls `capture_thought` with the long note. The server refuses it, stores nothing, and gives the next step in the error. A client that reads the tool description can skip this step.
2. The client saves the full note as a Google Doc in the Drive folder `Open Brain Notes`. If the folder does not exist, the client makes it.
3. The client calls `capture_thought` with a pointer note: a title, a summary of 2 to 5 sentences with the exact values, and the link of the document.

An example of a pointer note:

```text
Furnace replacement notes. The new furnace uses a 20x25x1 filter and has a 10-year warranty.
The installer comes back in October for the first service.
Full note: https://docs.google.com/document/d/<document-id>
```

The server does not connect to Google. The client makes the document, so the client needs a Google Drive connector.

Know these limits:

- `search_brain` searches the pointer note only, not the text of the document. Put each value that you want to find into the summary.
- If the client has no Google Drive connector, it can not save the long note. It must tell you, and must not cut or split the note.
- If the document is made but the capture of the pointer note fails, no search finds the document. Tell the client to capture the pointer note again.
- A note of 800 words or less can still have more than 8192 characters. The server refuses it, and the same steps apply.
- In the HTTP mode, a request above 100 kb gets HTTP 413 before the word check. Nothing is stored.
- The rule applies to new notes only. Existing rows do not change.

**CAUTION:** Do not share the folder by link. The scope of the pointer note does not protect the document, because Google Drive controls the access to it. Google stores the full text of each long note, also of a `personal` note.

**CAUTION:** The database backup does not include the documents. Make a separate copy of the folder if you need one.

An error starts with a stable code, for example `OB_EMBEDDING_UNAVAILABLE`. See [docs/errors.md](docs/errors.md) for each code and its fix.

All tools return plain text so any model can interpret the results. `search_brain`, `list_recent`, and `brain_stats` automatically exclude invalidated thoughts. To invalidate, pass the id from any result to `invalidate_thought`.

## Embedding model

By default the server uses **OpenAI `text-embedding-3-small`** (1536 dimensions). If `EMBEDDING_PROVIDER=ollama` (or `OPENAI_API_KEY` is unset and `OLLAMA_HOST` is set), it uses **Ollama `nomic-embed-text`** (768 dimensions). If `EMBEDDING_PROVIDER=google` or `gemini`, it uses **Google Gemini text-embedding** (768 dimensions via `outputDimensionality`). Use the matching schema: [schema.sql](schema.sql) for OpenAI (1536 dims), [schema-ollama.sql](schema-ollama.sql) for Ollama or Google (768 dims). Do not change the embedding model without re-embedding existing rows. Each row records its model in `embedding_model`. The vector search uses only the rows of the active model; a row of another model (or with no model) is still in `list_recent`. `EMBEDDING_PROVIDER` rejects an unknown value with `OB_CONFIG_INVALID`. The value `stub` is for tests only: it needs `OPEN_BRAIN_TEST=1`.

### Migrations

`npm run migrate` applies the schema file of the provider and each file in `migrations/` that the table `schema_migrations` does not record. It is safe to run again. Run `npm run build` first, because the script uses `dist/`. If an old server process holds a lock on the table, the run stops after 10 seconds: stop the old process, then run it again.

1. Make sure that `DATABASE_URL` in `.env` names the correct database, and that `EMBEDDING_PROVIDER` is set (`openai`, `google` or `ollama`). The command refuses to run with no provider, because the provider selects the vector size of a new table.
2. If the database has notes, make a backup. With Docker Compose, use the command in [Deploy a new version](#deploy-a-new-version). With another database, use `pg_dump`. Its version must be the same as the server version or newer:

   ```bash
   umask 077
   pg_dump "postgresql://USER@HOST:PORT/DATABASE" -Fc -f /path/to/dumps/before-002.dump
   ```

   `umask 077` lets only you read the file on Linux and macOS. On Windows, leave that line out and use a folder that only you can open. `pg_dump` asks for the password. The folder must be outside the repository, because a dump contains your notes. Make sure that the file is not empty. With Supabase, use the direct connection or the session pooler (port 5432), not the transaction pooler (port 6543).
3. Run `npm run build`.
4. Run `npm run migrate`. The output starts with `OK: applied migration 1, 2` on a new database, `OK: applied migration 2` on a database with migration 1, and `OK: the database is current` after that.
5. Restart each MCP client that runs the server (for example Claude Desktop). An old server process stores rows with no model, and the vector search does not see them. A second run of `npm run migrate` labels such rows.

Each run of `npm run migrate` gives a model to each row that has none, if the vector size of the row is the size of the active provider. It uses the model of the active provider (`EMBEDDING_PROVIDER`), so run it with the provider that made the old rows. A row of another vector size keeps no model.

## Project layout

- `schema.sql` – Postgres + pgvector schema for OpenAI (1536 dims). `schema-ollama.sql` for Ollama/Google (768 dims). Both include `updated_at` and `invalidated_at` for soft-delete support.
- `src/index.ts` – Start file: starts stdio, or the private door when `OPEN_BRAIN_MODE=http`.
- `src/http.ts` – The door app: host check, `/healthz`, `/readyz`, the request log and the stateless `/mcp` route.
- `src/config.ts` – The configuration check and the start checks of the HTTP mode.
- `Dockerfile`, `compose.yaml` – The image and the stack (Postgres, Ollama, the server).
- `deploy/` – The systemd unit example and the backup example.
- `src/tools.ts` – The 5 tools (capture, search, list, stats, invalidate), the door profiles and the one error wrapper.
- `src/errors.ts` – The `OB_` error codes. `docs/errors.md` explains each code.
- `src/migrate.ts` and `migrations/` – The migrations that `npm run migrate` applies.
- `src/db.ts` – Postgres queries: insert, semantic search, recent list, stats, and soft-delete (all reads filter `WHERE invalidated_at IS NULL`).
- `src/embeddings.ts` – Embedding calls (OpenAI, Google Gemini, or Ollama, env-driven).
- `scripts/` – `init-db.mjs` (create schema), `migrate.mjs` (apply the migrations), `test-env.mjs` (validate config), `test-save.mjs` (insert test thought), `encode-password.mjs` (URL-encode a DB password with special chars), `check-no-secrets.mjs` and `secret-scan.mjs` (secret scan of the tracked files).
- `test/` – Tests for `npm test`. The pure tests need no database. For the database tests, see "Tests" in `AGENTS.md`.

## Publishing to npm

npm rejects unscoped `open-brain` as too similar to an existing package. To publish so clients can use `npx @yourusername/open-brain` (e.g. Abacus AI):

1. In [package.json](package.json), set `"name": "@yourusername/open-brain"` (replace `yourusername` with your npm scope).
2. Log in: `npm login` (username, password, email, OTP if 2FA enabled).
3. From the repo root: `npm publish --access=public`.

The `prepublishOnly` script builds before publish; the package includes only `dist/`. A pre-built package may also be available on npm; see the npx config above and use that package name if you prefer not to build from source.

## Optional: metadata extraction

The plan mentioned optional metadata (people, topics, type, action items) via an LLM call. The current schema and table support these columns; the server currently only stores `content`, `embedding`, and `source`. You can extend `capture_thought` to call an LLM, parse the response, and fill `people`, `topics`, `type`, and `action_items` in `insertThought`.
