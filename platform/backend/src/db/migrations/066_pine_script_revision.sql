-- Keep 064 immutable and leave 065 reserved for SAFE-01.
-- A revision counts every edit to a row, including rename and same-source saves.
-- Pair it with the immutable script ID to distinguish deletion/recreation.
ALTER TABLE pine_scripts ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
