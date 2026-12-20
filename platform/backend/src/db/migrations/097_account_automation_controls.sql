-- 097: R21 item 8 (owner decision 2026-12-20) — an account's own controls for
-- its OWN automations' external deliveries (3Commas, custom webhooks; and, at
-- the same chokepoint, its paper/off automations).
--
-- The account's personal "Halt" and "Pause new entries" (set from Trading
-- Scene, beside the same switches at the Bot) are kept here so the live
-- runner can apply them without asking the Bot on every emission:
--
--   deliveries_halted   no delivery of any kind for that account's
--                       automations (entries and exits). Nothing is closed or
--                       changed at the external provider.
--   entries_paused      no ENTRY delivery for that account's automations;
--                       exits and protective deliveries are still sent.
--
-- Additive only; one row per account, created the first time it sets either
-- switch (no row = neither switch on, exactly as before this migration).
-- Deleting the account deletes its row. Every change is also an admin_audit row.
CREATE TABLE IF NOT EXISTS account_automation_controls (
  user_id               uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  deliveries_halted     boolean     NOT NULL DEFAULT false,
  halted_reason         text,
  halted_at             timestamptz,
  -- The account that set it (its uuid), never a name.
  halted_by             text,
  entries_paused        boolean     NOT NULL DEFAULT false,
  entries_paused_reason text,
  entries_paused_at     timestamptz,
  entries_paused_by     text,
  updated_at            timestamptz NOT NULL DEFAULT now()
);
