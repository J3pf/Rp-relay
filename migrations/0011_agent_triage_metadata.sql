-- Triage metadata for agents: last error message (cleared on new turn, suppressed when redacted)
-- and monotonic sequence of the latest non-aborted completion for DoneUnseen tracking.
ALTER TABLE agents ADD COLUMN last_error TEXT;
ALTER TABLE agents ADD COLUMN last_done_seq INTEGER;
