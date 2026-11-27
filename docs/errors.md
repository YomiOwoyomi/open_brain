# Error codes

Each tool error and each start error of Open Brain starts with one of the codes below. A tool error has this form:

```text
<code>: <operation> failed. <cause>. [Nothing was stored.] [<next step>] See docs/errors.md#<code>
```

On the public door, a tool error shows only `Error: the request failed.`. The detail goes to the server log (stderr), with the code and the message only. The log never has row content, a query or a token.

A validation error comes from the MCP SDK, so its text starts with `Input validation error`. Each custom validation message ends with `(OB_VALIDATION)`.

## OB_CONFIG_MISSING

A required environment variable is not set. The message names the variable, never a value.

Fix: add the variable to `.env`. See `.env.example` for each variable.

## OB_CONFIG_INVALID

An environment variable has a value that the server does not accept, for example an unknown `EMBEDDING_PROVIDER`.

Fix: use one of the values that `.env.example` lists for the variable.

## OB_SCHEMA_OLD

The database schema is older than the code. For example, the `scope` column does not exist, or the `schema_migrations` table has a lower version than the code needs.

Fix: run `npm run migrate`. The command is safe to run again: it applies only the migrations that are not recorded.

## OB_VALIDATION

The tool input is not correct. For example, `scope` is missing or has a value that the door does not permit, or a text is too long.

Fix: correct the input as the message tells you, then call the tool again. Nothing was stored.

## OB_EMBEDDING_UNAVAILABLE

The embedding call failed or took more than 15 seconds. The message names the provider and the model.

Fix:
- Ollama: make sure that Ollama runs and that `OLLAMA_HOST` is correct. If the status is `404`, pull the model: `docker compose exec ollama ollama pull nomic-embed-text`.
- OpenAI: make sure that `OPENAI_API_KEY` is set and valid.
- Google: make sure that `GOOGLE_API_KEY` is set and valid.

A capture stores nothing when the embedding fails. A search still returns the text matches, with a note that the vector search is not available.

## OB_DB_UNAVAILABLE

The server can not reach the database.

Fix: make sure that Postgres runs and that `DATABASE_URL` is correct.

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

An error that has no other code. The message names the cause, for example the name of a database constraint.

Fix: read the server log (stderr) for the full line. If the cause is not clear, open an issue with the code and the message.
