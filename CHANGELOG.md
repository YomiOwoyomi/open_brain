# Changelog

Each release has one entry. The newest entry is first.

## Unreleased

### Breaking changes

- `capture_thought`, `search_brain` and `list_recent` require `scope`. The values are `house`, `work`, `career`, `personal` and `general`. Search and list also accept `all`. A call with no `scope` fails with a message that lists the values.
- Each tool rejects an unknown key, for example a misspelled one. Before, the server removed the key with no message.
- `content` has a maximum of 800 words. The error for a longer note tells the client to save it as a Google Doc and to capture a short summary with the link. See "Long notes" in the README.
- `content` and `query` have 1 to 8192 characters, and `source` has a maximum of 64 characters. `limit` and `days` must be whole numbers, and `days` has a maximum of 3650.
- `EMBEDDING_PROVIDER=stub` needs `OPEN_BRAIN_TEST=1`.
- `EMBEDDING_PROVIDER` rejects an unknown value with `OB_CONFIG_INVALID`. Before, an unknown value used OpenAI with no message.
- The server needs Node.js 22 or later (`engines >=22`).
- The database needs migrations 1 and 2. Run `npm run build`, then `npm run migrate`. `npm run migrate` needs `EMBEDDING_PROVIDER` in `.env`.

What to do after the update:

1. Run `npm run build`.
2. If the database has notes, make a backup. See "Migrations" in the README.
3. Run `npm run migrate`. Migration 1 gives `scope = general` to each row that has no scope. Migration 2 changes no row.
4. Update the instructions of each client with the 5 scopes, so that each call gives `scope`. Then restart the client.
5. Review each `general` row, and move private facts to `personal`, `career` or `work`. A later release opens a public door that can read `house` and `general`.

To go back to an earlier version, see "Roll back to an earlier version" in the README. A migration is not undone.

### Added

- `npm run migrate` and the table `schema_migrations`. The command applies only the migrations that are not recorded.
- The columns `scope`, `embedding_model`, `content_tsv` and `superseded_by`.
- The scopes `career` (job search) and `personal` (private facts such as family and health), with migration 2. The public door profiles do not permit them.
- Error codes (`OB_...`) at the start of each tool error. See `docs/errors.md`.
- Text that looks like an API key (`sk-...`, `AIza...`, `Bearer ...`) becomes `[redacted]` in the errors and the logs of the server.
- A 15-second timeout for each embedding call. The OpenAI call retries one time (before, two times).
- The `stub` embedding provider for tests.
- `supersedes` on `capture_thought` (private door and stdio): the new fact replaces an old fact in one transaction. The errors are `OB_SUPERSEDE_NOT_FOUND`, `OB_SUPERSEDE_INVALID` and `OB_SUPERSEDE_CONFLICT`.
- A `source` that starts with `public:` is rejected on the private door and in stdio. Only the public door stores it.
- The HTTP mode (`OPEN_BRAIN_MODE=http`): the private door on `PRIVATE_PORT` (default 8787) with all 5 tools at `/mcp`. Each request gets a new server, so the door keeps no session.
- `GET /healthz` (the version from `package.json`, no database call) and `GET /readyz` (the database and schema version, one embedding call and the count of rows of another model). `/readyz` keeps the result of the embedding check for 30 seconds.
- A JSON request log on stderr: one line for each request, with `request_id`, the method, the tool name, the status, `is_error`, `error_code`, `degraded` and the time. A line never has the note content, the query, the source or a token.
- A configuration check at start in the HTTP mode. It writes one line for each problem, with names and no values, and exits with code 78. The start tries a database that is not ready again for 60 seconds, and it refuses a vector column of another size than the provider makes.
- New variables: `PRIVATE_ALLOWED_HOSTS` (required in the HTTP mode, host names with no port), `PRIVATE_LISTEN_HOST` (default `127.0.0.1`) and, for Docker Compose only, `POSTGRES_PASSWORD`.
- `Dockerfile` (two stages, runs as the `node` user), `compose.yaml` (Postgres, Ollama and the server; the private port is published on `TAILNET_IP` only) and `deploy/` (a systemd unit example and a nightly backup example).
- README section "Private door on a home server": first five minutes, client blocks, checks when the door does not connect, deploy and rollback steps, backups and the test commands.

### Changed

- The vector search uses only the rows of the active embedding model. Each run of `npm run migrate` gives the model of the active provider to each row that has no model and the vector size of that provider. A row with another vector size keeps no model, and the vector search does not see it.
- A search uses at most 8 part tokens (the longest) and 16 word tokens of the query.
- A database error shows the SQLSTATE and the constraint name only, never the database message.
- A capture error after a lost connection or a database error (`OB_DB_UNAVAILABLE`, `OB_INTERNAL`) says that the result is unknown, not "Nothing was stored."
- `brain_stats` counts only the scopes of the door.
- The tool descriptions tell the client when to use each scope, and name only the scopes of the door.
- The description of `search_brain` tells the client to open a linked Google Doc when it needs the full text.
- The published schema of `content` has no `maxLength`. The description of the field gives the two limits.
- A `supersedes` id of a fact in another scope still fails. The message now tells the client how to move the fact to another scope.

### Security

- The private door has no sign-in. Add a Tailscale ACL that permits port 8787 only from your own devices.
- The private door refuses each request with an `Origin` header (403), so a web page in a browser on a tailnet device can not use the tools. If a client of yours gets 403, its log line has `rejected_origin`.
- `POST /mcp` accepts only a body with the media type `application/json` (else 415). Without this check, a body with a content type such as `text/plain; x=application/json` would skip the 100 kb limit and the batch check.
- `PUBLIC_DOOR=on` is refused with `OB_CONFIG_INVALID` until a later release adds the public door with its sign-in.

### Fixed

- A database connection that ends during a query (for example, when Postgres restarts) no longer stops the server process.
- A connection whose ROLLBACK failed is closed, not given back to the pool.
- A capture on a database with no `vector` type gives `OB_SCHEMA_OLD`; before, it could stop the server process.
