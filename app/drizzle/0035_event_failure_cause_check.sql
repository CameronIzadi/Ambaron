-- Why an event's latest failed try failed (AGENTS.md rule 7, docs/owner.md): the CHECK on the
-- column the generated migration before this one (event_retry_at_and_failure_cause) adds. Hand-written, as 0001_row_security.sql
-- is: drizzle-kit does not manage these.
--
-- - failure_cause holds only a cause from the closed list of the model adapter's seam
--   (MODEL_FAILURE_CAUSES in src/agent/model.ts), or nothing: never a provider's word.
-- - events.retry_at and failure_cause are written by the owner role alone, in
--   the runner's writes fenced by a run's claim, so the run role is granted no UPDATE on either.
--   It reads both through its existing SELECT on events (0001_row_security.sql), under the
--   table's row security, which is what Runner.processWaiting reads retry_at with.
-- - Both columns are nullable with no default, so the server still running during a deploy, which
--   neither reads nor writes them, keeps working (AGENTS.md, "Schema change").

ALTER TABLE events ADD CONSTRAINT events_failure_cause_check
  CHECK (failure_cause IS NULL OR failure_cause IN (
    'key_refused', 'quota_spent', 'model_unknown', 'rate_limited', 'provider_down',
    'timed_out', 'not_completed', 'other'));
