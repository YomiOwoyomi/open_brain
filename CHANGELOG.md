# Changelog

Each release has one entry. The newest entry is first.

## Unreleased

### Breaking changes

- `capture_thought`, `search_brain` and `list_recent` require `scope`. The values are `house`, `work` and `general`. Search and list also accept `all`. A call with no `scope` fails with a message that lists the values.
- Each tool rejects an unknown key, for example a misspelled one. Before, the server removed the key with no message.
- `content` and `query` have 1 to 8192 characters, and `source` has a maximum of 64 characters. `limit` and `days` must be whole numbers, and `days` has a maximum of 3650.
- `EMBEDDING_PROVIDER=stub` needs `OPEN_BRAIN_TEST=1`.
- `EMBEDDING_PROVIDER` rejects an unknown value with `OB_CONFIG_INVALID`. Before, an unknown value used OpenAI with no message.
- The server needs Node.js 22 or later (`engines >=22`).
- The database needs migration 1. Run `npm run build`, then `npm run migrate`. `npm run migrate` needs `EMBEDDING_PROVIDER` in `.env`.

What to do after the update:

1. Run `npm run build`.
2. Run `npm run migrate`. Each existing row gets `scope = general`.
3. Update the capture instructions of each client, so that each call gives `scope`.

### Added

- `npm run migrate` and the table `schema_migrations`. The command applies only the migrations that are not recorded.
- The columns `scope`, `embedding_model`, `content_tsv` and `superseded_by`.
- Error codes (`OB_...`) at the start of each tool error. See `docs/errors.md`.
- A 15-second timeout for each embedding call. The OpenAI call retries one time (before, two times).
- The `stub` embedding provider for tests.
- `supersedes` on `capture_thought` (private door and stdio): the new fact replaces an old fact in one transaction. The errors are `OB_SUPERSEDE_NOT_FOUND`, `OB_SUPERSEDE_INVALID` and `OB_SUPERSEDE_CONFLICT`.
- A `source` that starts with `public:` is rejected on the private door and in stdio. Only the public door stores it.

### Changed

- The vector search uses only the rows of the active embedding model. Each run of `npm run migrate` gives the model of the active provider to each row that has no model and the vector size of that provider. A row with another vector size keeps no model, and the vector search does not see it.
- A search uses at most 8 part tokens (the longest) and 16 word tokens of the query.
- A database error shows the SQLSTATE and the constraint name only, never the database message.
- A capture error after a lost connection or a database error (`OB_DB_UNAVAILABLE`, `OB_INTERNAL`) says that the result is unknown, not "Nothing was stored."
- `brain_stats` counts only the scopes of the door.

### Fixed

- A database connection that ends during a query (for example, when Postgres restarts) no longer stops the server process.
- A connection whose ROLLBACK failed is closed, not given back to the pool.
- A capture on a database with no `vector` type gives `OB_SCHEMA_OLD`; before, it could stop the server process.
