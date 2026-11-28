-- Migration 001: scope, embedding model, full-text search and supersede link.
--
-- Run it with `npm run migrate`, never by hand. The migrate command records
-- the version in schema_migrations and does not run this file again. Each
-- statement is also idempotent, so a second run by hand makes no change.

-- scope: house, work or general. A row from before this migration gets general.
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'general';

-- ADD CONSTRAINT has no IF NOT EXISTS, so a guard checks the catalog first.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'thoughts_scope_check' AND conrelid = 'thoughts'::regclass
  ) THEN
    ALTER TABLE thoughts ADD CONSTRAINT thoughts_scope_check CHECK (scope IN ('house', 'work', 'general'));
  END IF;
END
$$;

-- embedding_model: the model that made the vector of the row. The vector
-- search uses only the rows of the active model.
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS embedding_model TEXT;

-- content_tsv: the full-text form of content. The simple configuration does
-- not change words (no stemming), so part numbers stay as they are.
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS content_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED;

-- superseded_by: the id of the row that replaced this row. A link for history
-- only, with no foreign key.
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS superseded_by UUID;

-- The GIN index serves the full-text match. The substring match (ILIKE)
-- reads the table in sequence, which is acceptable at this size.
CREATE INDEX IF NOT EXISTS thoughts_content_tsv_idx ON thoughts USING gin (content_tsv);

-- No backfill here: the vector size does not name the model (Google and
-- Ollama both make 768 values). npm run migrate labels the rows with no
-- model with the model of the active provider (applyMigrations, src/migrate.ts).
