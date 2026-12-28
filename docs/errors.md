# Error codes

Each tool error and each start error of Open Brain starts with one of the codes below. A tool error has this form:

```text
<code>: <operation> failed. <cause>. [Nothing was stored.] [<next step>] See docs/errors.md#<code>
```

On the public door, a tool error shows only `Error: the request failed.`. The detail goes to the server log (stderr), with the code and the message only. The log never has row content, a query or a token.

A validation error comes from the MCP SDK, so its text starts with `Input validation error`. Each custom validation message ends with `(OB_VALIDATION)`.

In the HTTP mode, a start error stops the server with an exit code:

| Exit code | Cause |
|---|---|
| 78 | `OB_CONFIG_MISSING`, `OB_CONFIG_INVALID` or `OB_SCHEMA_OLD`. The server writes one line for each configuration problem. |
| 1 | `OB_DB_UNAVAILABLE` after 60 seconds of retries, or another database error (for example a wrong password). Only `OB_DB_UNAVAILABLE` is tried again. |

On the private door, the error detail line in the log is JSON with a `request_id`. The request log line of the same request has the same `request_id`.

## OB_CONFIG_MISSING

A required environment variable is not set. The message names the variable, never a value.

Fix: add the variable to `.env`. See `.env.example` for each variable.

## OB_CONFIG_INVALID

An environment variable has a value that the server does not accept, for example an unknown `EMBEDDING_PROVIDER`, a host name with a port in `PRIVATE_ALLOWED_HOSTS`, or `PUBLIC_DOOR=on` in a version with no public door.

At start, the HTTP mode also gives this code when the vector column of the database has another size than the provider makes (for example a 1536-value table with `EMBEDDING_PROVIDER=ollama`).

Fix: use one of the values that `.env.example` lists for the variable. For a vector size fault, set the provider that made the database.

## OB_SCHEMA_OLD

The database schema is older than the code. For example, the `thoughts` table, the `vector` type or the `scope` column does not exist, or the `schema_migrations` table has a lower version than the code needs.

Fix: run `npm run migrate`. The command is safe to run again: it applies only the migrations that are not recorded.

## OB_VALIDATION

The tool input is not correct. For example, `scope` is missing or has a value that the door does not permit, a text is too long, or `supersedes` names a fact of another scope.

Fix: correct the input as the message tells you, then call the tool again. Nothing was stored.

A note of more than 800 words, or of more than 8192 characters, gives this message:

```text
content is too long: 950 words. The limit is 800. Save the full note as a Google Doc in the Drive folder 'Open Brain Notes'. Then capture a short summary with the link of the document (OB_VALIDATION)
```

Fix: do not cut or split the note. Save it as a Google Doc, then capture a pointer note with the link. See "Long notes" in the README. If a note is above both limits, the message gives the word count only.

## OB_EMBEDDING_UNAVAILABLE

The embedding call failed or took more than 15 seconds. The message names the provider and the model. If the provider quotes your API key, the message shows `[redacted]` in its place.

Fix:
- Ollama: make sure that Ollama runs and that `OLLAMA_HOST` is correct. If the status is `404`, pull the model: `docker compose exec ollama ollama pull nomic-embed-text`.
- OpenAI: make sure that `OPENAI_API_KEY` is set and valid.
- Google: make sure that `GOOGLE_API_KEY` is set and valid.

A capture stores nothing when the embedding fails. A search still returns the text matches, with a note that the vector search is not available.

## OB_DB_UNAVAILABLE

The server can not reach the database.

Fix: make sure that Postgres runs and that `DATABASE_URL` is correct.

With Docker Compose, `POSTGRES_PASSWORD` must have letters and digits only. The Compose file puts it into `DATABASE_URL` as it is, so a character such as `@`, `/` or `:` breaks the address, and the start stops with a misleading error. `POSTGRES_PASSWORD` applies only when the `pgdata` volume is made the first time.

For a capture, the result is unknown: the connection can break after the row was stored. Run `list_recent` before you try again, so that the fact is not stored two times.

## OB_SUPERSEDE_NOT_FOUND

The `supersedes` id of a capture names no stored fact. Nothing was stored.

Fix: run `search_brain` to find the current fact, then try again with its id.

## OB_SUPERSEDE_INVALID

The `supersedes` id of a capture names a fact that is already invalid. The message names the fact that replaced it, if one exists. Nothing was stored.

Fix: run `search_brain` to find the current fact, then try again with its id.

## OB_SUPERSEDE_CONFLICT

Another capture replaced the same fact at the same time. Nothing was stored.

Fix: read the current fact first. Do not try again with the same id.

## OB_INTERNAL

An error that has no other code. For a database error, the message has the SQLSTATE and the constraint name only, for example `Database error 23514 (constraint thoughts_scope_check).`. The database message is not shown, because it can quote an input value.

If the constraint is `thoughts_scope_check`, the database can have an old schema. Run `npm run migrate`. The stdio mode has no schema check at start, so this error can occur there.

Fix for another error: look up the SQLSTATE in the Postgres documentation. If the cause is not clear, open an issue with the code and the message.

For a capture, the result is unknown. Run `list_recent` before you try again.
