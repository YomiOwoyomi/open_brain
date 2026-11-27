# Changelog

Each release has one entry. The newest entry is first.

## Unreleased

### Breaking changes

- `capture_thought`, `search_brain` and `list_recent` require `scope`. The values are `house`, `work` and `general`. Search and list also accept `all`. A call with no `scope` fails with a message that lists the values.
- Each tool rejects an unknown key, for example a misspelled one. Before, the server removed the key with no message.
- `content` and `query` have 1 to 8192 characters, and `source` has a maximum of 64 characters.
- `EMBEDDING_PROVIDER` rejects an unknown value with `OB_CONFIG_INVALID`. Before, an unknown value used OpenAI with no message.
- The server needs Node.js 22 or later (`engines >=22`).
- The database needs migration 1. Run `npm run build`, then `npm run migrate`.

What to do after the update:

1. Run `npm run build`.
2. Run `npm run migrate`. Each existing row gets `scope = general`.
3. Update the capture instructions of each client, so that each call gives `scope`.

### Added

- `npm run migrate` and the table `schema_migrations`. The command applies only the migrations that are not recorded.
- The columns `scope`, `embedding_model`, `content_tsv` and `superseded_by`.
- Error codes (`OB_...`) at the start of each tool error. See `docs/errors.md`.
- A 15-second timeout for each embedding call.
- The `stub` embedding provider for tests.
- `supersedes` on `capture_thought` (private door and stdio): the new fact replaces an old fact in one transaction. The errors are `OB_SUPERSEDE_NOT_FOUND`, `OB_SUPERSEDE_INVALID` and `OB_SUPERSEDE_CONFLICT`.
- A `source` that starts with `public:` is rejected on the private door and in stdio. Only the public door stores it.

### Changed

- The vector search uses only the rows of the active embedding model. The migration sets `nomic-embed-text` on each row with 768 values. A row with another vector size keeps no model, and the vector search does not see it.
- `brain_stats` counts only the scopes of the door.
