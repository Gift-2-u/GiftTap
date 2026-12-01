-- Permanent activity log. Replaces the old VIEW over economy_events
-- (that view disappeared when economy_events was pruned ~5d).
-- This TABLE is never pruned.
--
-- Re-runnable: safe to paste into Supabase SQL editor again.
-- Dropped the tight kind CHECK so new spend kinds never fail inserts silently.

DROP VIEW IF EXISTS public.player_activity;

CREATE TABLE IF NOT EXISTS public.player_activity (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  player_id text NOT NULL,
  username text,
  item_id text,
  amount_g2u numeric,
  fee_sol numeric,
  currency text,
  days integer,
  signature text,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- If an older CHECK still blocks inserts (premium_boost|hud_boost|milestone_claim|mystery_gift only), drop it.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'player_activity'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE public.player_activity DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

-- Ensure columns exist if table was created earlier with a different shape
ALTER TABLE public.player_activity
  ADD COLUMN IF NOT EXISTS username text,
  ADD COLUMN IF NOT EXISTS item_id text,
  ADD COLUMN IF NOT EXISTS amount_g2u numeric,
  ADD COLUMN IF NOT EXISTS fee_sol numeric,
  ADD COLUMN IF NOT EXISTS currency text,
  ADD COLUMN IF NOT EXISTS days integer,
  ADD COLUMN IF NOT EXISTS signature text,
  ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_player_activity_created
  ON public.player_activity (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_player_activity_kind_time
  ON public.player_activity (kind, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_player_activity_player
  ON public.player_activity (player_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_player_activity_signature
  ON public.player_activity (signature)
  WHERE signature IS NOT NULL AND length(signature) >= 32;

COMMENT ON TABLE public.player_activity IS
  'Durable spend/earn log (SOL / $G2U / fees). Never prune. Kinds: premium_boost, hud_boost, milestone_claim, mystery_gift, durability_topup, elf_level_up, star_level_up, badge_market_buy, nft_market_buy, nft_mint, …';

GRANT SELECT ON public.player_activity TO anon, authenticated, service_role;
REVOKE INSERT, UPDATE, DELETE ON public.player_activity FROM anon, authenticated;
GRANT ALL ON public.player_activity TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.player_activity_id_seq TO service_role;
