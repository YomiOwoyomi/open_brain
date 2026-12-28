-- Migration 002: the scopes career and personal.
--
-- Run it with `npm run migrate`, never by hand. No row changes: the new check
-- permits the 3 old values and the 2 new ones.
--
-- The two actions are in one statement, so the table always has a scope check.
-- The name of the check stays the same: migration 001 looks for this name, so
-- a second run of 001 by hand does not put the old list back.
--
-- The same list is in SCOPES (src/tools.ts). A test compares the two lists.
ALTER TABLE thoughts
  DROP CONSTRAINT IF EXISTS thoughts_scope_check,
  ADD CONSTRAINT thoughts_scope_check
    CHECK (scope IN ('house', 'work', 'career', 'personal', 'general'));
