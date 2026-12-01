/**
 * Shared economy helpers for hard-security Edge Functions.
 */
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-gift-session, x-session-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function adminClient(): SupabaseClient {
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );
}

export async function logEconomy(
  sb: SupabaseClient,
  row: {
    player_id: string;
    kind: string;
    delta?: number | null;
    balance_after?: number | null;
    ref?: string | null;
    meta?: Record<string, unknown>;
  },
) {
  try {
    await sb.from("economy_events").insert({
      player_id: row.player_id,
      kind: row.kind,
      delta: row.delta ?? null,
      balance_after: row.balance_after ?? null,
      ref: row.ref ?? null,
      meta: row.meta ?? {},
    });
  } catch {
    /* quiet — hot path */
  }
}

/**
 * NFT sales → public.nft_sales (own table, not economy_events).
 * Open in Supabase → Table Editor → nft_sales (newest first).
 */
export async function logNftMintSale(
  sb: SupabaseClient,
  opts: {
    playerId: string;
    elf: string;
    rarity: string;
    priceSol?: number | null;
    assetId: string;
    signature?: string | null;
    promo?: boolean;
    username?: string | null;
  },
) {
  const assetId = String(opts.assetId || "").trim();
  if (!assetId) return;
  try {
    const { error } = await sb.from("nft_sales").upsert(
      {
        player_id: opts.playerId,
        username: opts.username ? String(opts.username) : null,
        elf: String(opts.elf || "").toLowerCase(),
        rarity: String(opts.rarity || "").toLowerCase(),
        price_sol: opts.priceSol != null ? Number(opts.priceSol) : null,
        asset_id: assetId,
        signature: opts.signature ? String(opts.signature) : null,
        promo: !!opts.promo,
      },
      { onConflict: "asset_id", ignoreDuplicates: true },
    );
    if (error) console.warn("nft_sales insert failed", error.message || error);
    const price = opts.priceSol != null ? Number(opts.priceSol) : null;
    if (price != null && Number.isFinite(price) && price > 0) {
      await logPlayerActivity(sb, {
        kind: "nft_mint",
        playerId: opts.playerId,
        username: opts.username,
        itemId: `${opts.elf}_${opts.rarity}`,
        amountG2u: null,
        feeSol: price,
        currency: "sol",
        signature: opts.signature || null,
        meta: {
          elf: opts.elf,
          rarity: opts.rarity,
          asset_id: assetId,
          promo: !!opts.promo,
        },
      });
    }
  } catch (e) {
    console.warn("nft_sales log failed", e);
  }
}

/** Spend/earn kinds for durable player_activity (open string — no DB CHECK). */
export type PlayerActivityKind =
  | "premium_boost"
  | "hud_boost"
  | "milestone_claim"
  | "mystery_gift"
  | "durability_topup"
  | "elf_level_up"
  | "star_level_up"
  | "badge_market_buy"
  | "nft_market_buy"
  | "nft_mint"
  | string;

/**
 * Durable player_activity table (never pruned — unlike economy_events).
 * Supabase → Table Editor → player_activity.
 * Logs every SOL / $G2U spend (and key earns). Failures warn only — never block the buy.
 */
export async function logPlayerActivity(
  sb: SupabaseClient,
  opts: {
    kind: PlayerActivityKind;
    playerId: string;
    username?: string | null;
    itemId?: string | null;
    amountG2u?: number | null;
    feeSol?: number | null;
    currency?: string | null;
    days?: number | null;
    signature?: string | null;
    meta?: Record<string, unknown>;
  },
) {
  const playerId = String(opts.playerId || "").trim();
  const kind = String(opts.kind || "").trim();
  if (!playerId || !kind) return;
  try {
    let username = opts.username ? String(opts.username) : null;
    if (!username) {
      const { data: p } = await sb
        .from("players")
        .select("username")
        .eq("telegram_id", playerId)
        .maybeSingle();
      if (p?.username) username = String(p.username);
    }
    const row: Record<string, unknown> = {
      kind,
      player_id: playerId,
      username,
      item_id: opts.itemId != null ? String(opts.itemId) : null,
      amount_g2u: opts.amountG2u != null ? Number(opts.amountG2u) : null,
      fee_sol: opts.feeSol != null ? Number(opts.feeSol) : null,
      currency: opts.currency != null ? String(opts.currency) : null,
      days: opts.days != null ? Math.floor(Number(opts.days)) : null,
      signature: opts.signature ? String(opts.signature) : null,
      meta: opts.meta && typeof opts.meta === "object" ? opts.meta : {},
    };
    const sig = row.signature ? String(row.signature) : "";
    if (sig.length >= 32) {
      const { data: prior } = await sb
        .from("player_activity")
        .select("id")
        .eq("signature", sig)
        .maybeSingle();
      if (prior?.id) return;
    }
    const { error } = await sb.from("player_activity").insert(row);
    if (error && !/duplicate|unique/i.test(String(error.message || ""))) {
      console.warn("player_activity insert failed", error.message || error);
    }
  } catch (e) {
    console.warn("player_activity log failed", e);
  }
}

/** Max invitees that can credit one referrer (anti multi-account farm). */
export const MAX_REFERRALS = 5;

/** Referral milestone amounts (same as referral-credit Edge). */
const REFERRAL_AMOUNTS: Record<
  string,
  { amount: number; flag: string; needTaps?: number; needMaxUnlocked?: number }
> = {
  taps1000: { amount: 500, flag: "referral_taps1000_paid", needTaps: 1000 },
  lvl1: { amount: 1000, flag: "referral_lvl1_paid", needTaps: 10000 },
  wall5: { amount: 3000, flag: "referral_wall5_paid", needMaxUnlocked: 9 },
};

/**
 * True if invitee is within the referrer's first MAX_REFERRALS slots
 * (oldest first by created_at, else telegram_id).
 */
async function inviteeWithinReferralCap(
  sb: SupabaseClient,
  referrerId: string,
  inviteeId: string,
): Promise<boolean> {
  let rows: { telegram_id: string }[] | null = null;
  const withCreated = await sb
    .from("players")
    .select("telegram_id, created_at")
    .eq("referred_by", referrerId)
    .order("created_at", { ascending: true })
    .limit(MAX_REFERRALS);
  if (!withCreated.error && withCreated.data) {
    rows = withCreated.data as { telegram_id: string }[];
  } else {
    const fallback = await sb
      .from("players")
      .select("telegram_id")
      .eq("referred_by", referrerId)
      .order("telegram_id", { ascending: true })
      .limit(MAX_REFERRALS);
    if (fallback.error) {
      console.warn("referral cap list", fallback.error.message || fallback.error);
      return true; // fail open on query error so real referrals are not bricked
    }
    rows = fallback.data as { telegram_id: string }[];
  }
  return (rows || []).some((r) => String(r.telegram_id) === String(inviteeId));
}

/**
 * Pay referrer once per invitee milestone (service_role).
 * Used by referral-credit, commit-taps, wall-climb.
 */
export async function runReferralCredit(
  sb: SupabaseClient,
  inviteeId: string,
  kind: string,
): Promise<Record<string, unknown>> {
  const meta = REFERRAL_AMOUNTS[String(kind || "").toLowerCase()];
  if (!meta) throw new Error("kind must be taps1000|lvl1|wall5");

  const id = String(inviteeId || "").trim();
  if (!id) throw new Error("Player not found");

  const { data: invitee, error: invErr } = await sb
    .from("players")
    .select(
      `telegram_id, referred_by, lifetime_taps, max_unlocked_level, ${meta.flag}`,
    )
    .eq("telegram_id", id)
    .maybeSingle();
  if (invErr) throw invErr;
  if (!invitee) throw new Error("Player not found");
  if (!invitee.referred_by) {
    return { success: true, skipped: "no_referrer" };
  }
  if (String(invitee.referred_by) === id) {
    return { success: true, skipped: "self_ref" };
  }
  if ((invitee as Record<string, unknown>)[meta.flag] === true) {
    return { success: true, already: true };
  }
  if (meta.needTaps && (Number(invitee.lifetime_taps) || 0) < meta.needTaps) {
    return { success: true, skipped: "not_reached" };
  }
  if (
    meta.needMaxUnlocked != null &&
    (Number(invitee.max_unlocked_level) || 0) < meta.needMaxUnlocked
  ) {
    return { success: true, skipped: "not_reached" };
  }

  const referrerPreview = String(invitee.referred_by);
  const inCap = await inviteeWithinReferralCap(sb, referrerPreview, id);
  if (!inCap) {
    return { success: true, skipped: "referral_cap", max: MAX_REFERRALS };
  }

  const { data: claimed, error: claimErr } = await sb
    .from("players")
    .update({
      [meta.flag]: true,
      last_updated: new Date().toISOString(),
    })
    .eq("telegram_id", id)
    .or(`${meta.flag}.is.null,${meta.flag}.eq.false`)
    .select("referred_by")
    .maybeSingle();
  if (claimErr) throw claimErr;
  if (!claimed?.referred_by) {
    return { success: true, already: true };
  }

  const referrerId = String(claimed.referred_by);
  const { data: ref, error: refErr } = await sb
    .from("players")
    .select("shard_balance")
    .eq("telegram_id", referrerId)
    .maybeSingle();
  if (refErr || !ref) throw new Error("Referrer not found");

  const next =
    Math.round(((Number(ref.shard_balance) || 0) + meta.amount) * 1000) / 1000;
  const { error: upErr } = await sb
    .from("players")
    .update({
      shard_balance: next,
      last_updated: new Date().toISOString(),
    })
    .eq("telegram_id", referrerId);
  if (upErr) throw upErr;

  await logEconomy(sb, {
    player_id: referrerId,
    kind: `referral_${String(kind).toLowerCase()}`,
    delta: meta.amount,
    balance_after: next,
    ref: id,
  });

  return {
    success: true,
    kind: String(kind).toLowerCase(),
    amount: meta.amount,
    referrer_id: referrerId,
    balance_after: next,
  };
}

/** ISO week id UTC e.g. 2026-W33 */
export function utcIsoWeekId(d = new Date()): string {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function previousUtcIsoWeekId(d = new Date()): string {
  const x = new Date(d.getTime());
  x.setUTCDate(x.getUTCDate() - 7);
  return utcIsoWeekId(x);
}

export const BADGE_ITEM: Record<string, string> = {
  bronze: "badge_bronze",
  silver: "badge_silver",
  gold: "badge_gold",
  diamond: "badge_diamond",
  /** Fate socket asset — tradeable, not a weekly prize */
  shard: "shard_badge",
};

/** First week with %-based badges (W34 and earlier = legacy top-10). */
export const WEEKLY_PERCENT_BADGES_FROM_WEEK = "2026-W35";

/** Tighter cuts: 5% D / 10% G / 15% S. W35 keeps 10/15/25. */
export const WEEKLY_TIGHTER_BADGE_CUTS_FROM_WEEK = "2026-W36";

export function weekUsesPercentBadges(weekId: string | null | undefined): boolean {
  const w = String(weekId || "");
  return /^\d{4}-W\d{2}$/.test(w) && w >= WEEKLY_PERCENT_BADGES_FROM_WEEK;
}

export function weekUsesTighterBadgeCuts(weekId: string | null | undefined): boolean {
  const w = String(weekId || "");
  // Unknown week → current (tighter) cuts. Only W35 keeps the old band.
  if (!/^\d{4}-W\d{2}$/.test(w)) return true;
  return w >= WEEKLY_TIGHTER_BADGE_CUTS_FROM_WEEK;
}

/**
 * Legacy: #1 D · #2 G · #3 S · #4–10 B
 * 2026-W35: top 10% D, next 15% G, next 25% S, rest eligible Bronze
 * 2026-W36+: top 5% D, next 10% G, next 15% S, rest eligible Bronze
 */
export function tierFromRank(
  rank: number,
  totalEligible = 0,
  weekId: string | null = null,
): string | null {
  const r = Math.floor(Number(rank) || 0);
  if (r < 1) return null;

  if (!weekUsesPercentBadges(weekId)) {
    if (r === 1) return "diamond";
    if (r === 2) return "gold";
    if (r === 3) return "silver";
    if (r >= 4 && r <= 10) return "bronze";
    return null;
  }

  const n = Math.max(0, Math.floor(Number(totalEligible) || 0));
  if (n < 1 || r > n) return null;
  /** Top 100 get D/G/S/B %-cuts; rank 101+ eligible → bronze only (no weekly G2U pot). */
  const TOP_N = 100;
  if (r > TOP_N) return "bronze";
  const paidN = Math.min(TOP_N, n);
  const tighter = weekUsesTighterBadgeCuts(weekId);
  const dPct = tighter ? 0.05 : 0.1;
  const gPct = tighter ? 0.1 : 0.15;
  const sPct = tighter ? 0.15 : 0.25;
  let diamond = Math.max(paidN >= 1 ? 1 : 0, Math.round(paidN * dPct));
  let gold = Math.max(paidN >= 2 ? 1 : 0, Math.round(paidN * gPct));
  let silver = Math.max(paidN >= 3 ? 1 : 0, Math.round(paidN * sPct));
  let over = diamond + gold + silver - paidN;
  if (over > 0) {
    const cut = (v: number) => {
      const take = Math.min(v, over);
      over -= take;
      return v - take;
    };
    silver = cut(silver);
    gold = cut(gold);
    diamond = cut(diamond);
  }
  if (r <= diamond) return "diamond";
  if (r <= diamond + gold) return "gold";
  if (r <= diamond + gold + silver) return "silver";
  return "bronze";
}

export const MYSTERY_COSTS: Record<string, number> = {
  diamond: 2,
  gold: 3,
  silver: 4,
  bronze: 5,
};

/**
 * Drop rates by burn tier (sum 100).
 * Prizes: premium boost / free boost / G2Ushards only (no $G2U, no NFT).
 */
export const MYSTERY_ODDS: Record<string, Record<string, number>> = {
  bronze: {
    premium_boost: 25,
    free_boost: 35,
    shards_bulk: 40,
  },
  silver: {
    premium_boost: 40,
    free_boost: 35,
    shards_bulk: 25,
  },
  gold: {
    premium_boost:65,
    free_boost: 30,
    shards_bulk: 5,
  },
  diamond: {
    premium_boost: 85,
    free_boost: 13,
    shards_bulk: 2,
  },
};

/** G2Ushards bulk → shard_balance only */
export const MYSTERY_SHARD_AMOUNTS: Record<string, Record<string, number>> = {
  bronze: { shards_bulk: 10000 },
  silver: { shards_bulk: 25000 },
  gold: { shards_bulk: 50000 },
  diamond: { shards_bulk: 75000 },
};

/** Free Boost sub-roll (~33.3% each) — Frenzy is Free, not Premium */
export const MYSTERY_FREE_ITEMS: Array<{ itemId: string; label: string; weight: number }> = [
  { itemId: "frenzy", label: "Frenzy Mode", weight: 1 },
  { itemId: "battery", label: "Expanded Battery", weight: 1 },
  { itemId: "refill", label: "Instant Refill", weight: 1 },
];

/**
 * Premium Boost sub-roll (weights = %, sum 100).
 * Timed items include days (1/3/7) → premium_duration_queue on grant.
 */
export const MYSTERY_PREMIUM_ITEMS: Array<{
  itemId: string;
  label: string;
  weight: number;
  days?: 1 | 3 | 7;
}> = [
  { itemId: "bot", label: "Weekend Bot", weight: 2.5 },
  { itemId: "grinder", label: "+2K Daily Energy", weight: 9.5, days: 1 },
  { itemId: "grinder", label: "+2K Daily Energy", weight: 3.5, days: 3 },
  { itemId: "grinder", label: "+2K Daily Energy", weight: 2, days: 7 },
  { itemId: "whale", label: "+5K Daily Energy", weight: 5, days: 1 },
  { itemId: "whale", label: "+5K Daily Energy", weight: 1, days: 3 },
  { itemId: "whale", label: "+5K Daily Energy", weight: 0.5, days: 7 },
  { itemId: "x2_boost", label: "Double Power", weight: 8, days: 1 },
  { itemId: "x2_boost", label: "Double Power", weight: 2, days: 3 },
  { itemId: "x2_boost", label: "Double Power", weight: 0.5, days: 7 },
  { itemId: "x3_boost", label: "Triple Power", weight: 4.75, days: 1 },
  { itemId: "x3_boost", label: "Triple Power", weight: 1, days: 3 },
  { itemId: "x3_boost", label: "Triple Power", weight: 0.25, days: 7 },
  { itemId: "expanded_energy", label: "Expanded Energy", weight: 16, days: 1 },
  { itemId: "expanded_energy", label: "Expanded Energy", weight: 10, days: 3 },
  { itemId: "expanded_energy", label: "Expanded Energy", weight: 7, days: 7 },
  { itemId: "frenzy", label: "Frenzy Mode", weight: 11 },
  { itemId: "daily_plus_1000", label: "+1000 Max Daily", weight: 16 },
];

function weightedPick<T extends { weight: number }>(
  rows: T[],
  rng: () => number = Math.random,
): T {
  const total = rows.reduce((s, r) => s + (Number(r.weight) || 0), 0) || 1;
  let x = rng() * total;
  for (const r of rows) {
    x -= Number(r.weight) || 0;
    if (x <= 0) return r;
  }
  return rows[0];
}

export type MysteryReward = {
  prizeId: string;
  label: string;
  type: string;
  dest: string;
  itemId?: string;
  amount?: number;
  days?: 1 | 3 | 7;
};

/**
 * Top roll by badge burn tier, then sub-roll for free / premium.
 * shards_bulk → immediate G2Ushards. No $G2U or NFT prizes.
 */
export function rollMystery(
  tier: string,
  rng: () => number = Math.random,
): MysteryReward {
  const odds = MYSTERY_ODDS[tier] || MYSTERY_ODDS.bronze;
  const amounts = MYSTERY_SHARD_AMOUNTS[tier] || MYSTERY_SHARD_AMOUNTS.bronze;
  const entries = Object.entries(odds).filter(([, w]) => w > 0);
  const top = weightedPick(
    entries.map(([prizeId, weight]) => ({ prizeId, weight })),
    rng,
  );
  const prizeId = top.prizeId;

  if (prizeId === "free_boost") {
    const pick = weightedPick(MYSTERY_FREE_ITEMS, rng);
    return {
      prizeId: "free_boost",
      label: `Free Boost: ${pick.label} → Backpack`,
      type: "item",
      itemId: pick.itemId,
      dest: "backpack",
    };
  }
  if (prizeId === "premium_boost") {
    const pick = weightedPick(MYSTERY_PREMIUM_ITEMS, rng);
    const days = pick.days;
    const dayBit = days ? ` (${days}d)` : "";
    return {
      prizeId: "premium_boost",
      label: `Premium Boost: ${pick.label}${dayBit} → Backpack`,
      type: "item",
      itemId: pick.itemId,
      ...(days ? { days } : {}),
      dest: "backpack",
    };
  }
  // shards_bulk — immediate mining shards
  const amount = amounts.shards_bulk || 0;
  return {
    prizeId: "shards_bulk",
    label: `G2Ushards (Bulk) (+${amount.toLocaleString()}) → Balance`,
    type: "shards",
    amount,
    dest: "balance",
  };
}

/**
 * Free-boost rebalance (fair cutover): starts next UTC day after 2026-09-10.
 * Before: 30s Frenzy, Battery +500 (old prices).
 * After: 15s Frenzy, Battery +250 for 200 shards.
 */
export const FREE_BOOST_V2_AT_MS = Date.parse("2026-09-11T00:00:00.000Z");

export function freeBoostV2Active(nowMs: number = Date.now()): boolean {
  return nowMs >= FREE_BOOST_V2_AT_MS;
}

/**
 * Free Frenzy/Battery/Refill shop ended at this UTC instant.
 * Badges-only Free shop stays open. Mystery Free Boost unchanged.
 */
export const FREE_BOOST_SHOP_REMOVED_AT_MS = Date.parse(
  "2026-09-13T00:00:00.000Z",
);

/** @deprecated Free boost buys closed; badges use shardShopCatalog. */
export function freeBoostShopOpen(nowMs: number = Date.now()): boolean {
  return nowMs < FREE_BOOST_SHOP_REMOVED_AT_MS;
}

/** Free Frenzy duration ms (leftover / Mystery activate). */
export function freeFrenzyDurationMs(nowMs: number = Date.now()): number {
  return freeBoostV2Active(nowMs) ? 15_000 : 30_000;
}

/** Expanded Battery daily-tap bonus while energy_boost_expires is active. */
export function batteryDailyTapBonus(nowMs: number = Date.now()): number {
  return freeBoostV2Active(nowMs) ? 250 : 500;
}

/** Shard shop catalog — badges only (Bronze→Diamond). No Frenzy/Battery/Refill. */
export function shardShopCatalog(
  _nowMs: number = Date.now(),
): Record<string, { name: string; cost: number }> {
  return {
    badge_bronze: { name: "Bronze Badge", cost: 10000 },
    badge_silver: { name: "Silver Badge", cost: 30000 },
    badge_gold: { name: "Gold Badge", cost: 50000 },
    badge_diamond: { name: "Diamond Badge", cost: 75000 },
  };
}

/** @deprecated use shardShopCatalog() — kept for any leftover imports */
export const SHARD_SHOP: Record<string, { name: string; cost: number }> =
  shardShopCatalog();

/** Shared stop-buy for badge shop (any tier). */
export const BADGE_SHOP_DAY_CAP = 1;
export const BADGE_SHOP_WEEK_CAP = 3;
export const BADGE_SHOP_ITEM_IDS = new Set([
  "badge_bronze",
  "badge_silver",
  "badge_gold",
  "badge_diamond",
]);

export function invObj(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

/**
 * Effective daily tap CAP for today (what max_daily_limit column should store).
 * Base = Rush cap or 1000 — never use stored max_daily_limit as base (avoids double-count).
 * Adds: Expanded Battery +1000, limit_boost, task_limit_boost, ad_energy_boost.
 */
export function taskLimitBoostFromInv(
  inv: Record<string, unknown>,
  now: Date = new Date(),
): number {
  const b = inv?.task_limit_boost as { amount?: number; expires?: string } | undefined;
  if (!b?.expires) return 0;
  if (new Date(String(b.expires)).getTime() <= now.getTime()) return 0;
  return Math.max(0, Number(b.amount) || 0);
}

export function effectiveDailyLimit(
  row: {
    max_daily_limit?: unknown;
    energy_boost_expires?: unknown;
    limit_boost_amount?: unknown;
    limit_boost_expires?: unknown;
    ad_energy_boost?: unknown;
    ad_energy_expires?: unknown;
    inventory?: unknown;
  },
  now: Date = new Date(),
): number {
  const inv = invObj(row.inventory);
  const rushCap = rushDailyLimitFromInv(inv);
  let n = rushCap > 0 ? rushCap : 1000;
  if (
    row.energy_boost_expires &&
    now < new Date(String(row.energy_boost_expires))
  ) {
    // Expanded Battery — +500 until FREE_BOOST_V2_AT, then +250
    n += batteryDailyTapBonus(now.getTime());
  }
  if (
    row.limit_boost_expires &&
    now < new Date(String(row.limit_boost_expires))
  ) {
    n += Number(row.limit_boost_amount) || 0;
  }
  n += taskLimitBoostFromInv(inv, now);
  if (
    row.ad_energy_expires &&
    now < new Date(String(row.ad_energy_expires))
  ) {
    n += Math.max(0, Number(row.ad_energy_boost) || 0);
  }
  // Premium shop: +1000 max daily until UTC midnight (daily_plus_1000)
  const pdb = inv?.premium_daily_boost as { amount?: number; expires?: string } | undefined;
  if (pdb?.expires && new Date(String(pdb.expires)).getTime() > now.getTime()) {
    n += Math.max(0, Number(pdb.amount) || 0);
  }
  return Math.max(1000, Math.floor(n));
}

/** Echo (Power) tap multipliers — level 1..5 per rarity (keep in sync with src/echo.js) */
export const ECHO_MULTI: Record<string, number[]> = {
  common: [1.2, 1.4, 1.6, 1.8, 2.0],
  rare: [2.2, 2.4, 2.6, 2.8, 3.0],
  epic: [3.2, 3.4, 3.6, 3.8, 4.0],
  legendary: [4.2, 4.4, 4.6, 4.8, 5.0],
};

export function echoMultiplier(rarityKey: string, level = 1): number {
  const ladder = ECHO_MULTI[String(rarityKey || "").toLowerCase()] || ECHO_MULTI.common;
  const idx = Math.min(5, Math.max(1, Math.floor(Number(level) || 1))) - 1;
  return ladder[idx] || 1;
}

/** Additive tap power stack (same as commit-taps / GiftTap). */
export function stackPayoutMultis(...multis: number[]): number {
  let total = 1;
  for (const raw of multis) {
    const m = Number(raw);
    if (!Number.isFinite(m) || m <= 0) continue;
    total += m - 1;
  }
  return Math.round(Math.max(0, total) * 1000) / 1000;
}

/** Level multi from lifetime taps + max_unlocked (wall floor), same as commit-taps. */
export function levelMultiplierFromProgress(
  lifetimeTaps: number,
  maxUnlockedLevel: number,
): number {
  const maxUnlocked = Math.max(0, Math.floor(Number(maxUnlockedLevel) || 4));
  const t = Number(lifetimeTaps) || 0;
  let level = 0;
  if (t < 50000) level = Math.floor(t / 10000);
  else if (t < 125000) level = 5 + Math.floor((t - 50000) / 15000);
  else if (t < 625000) level = 10 + Math.floor((t - 125000) / 50000);
  else if (t < 2125000) level = 20 + Math.floor((t - 625000) / 150000);
  else if (t < 9125000) level = 30 + Math.floor((t - 2125000) / 350000);
  else if (t < 34125000) level = 50 + Math.floor((t - 9125000) / 1000000);
  else if (t < 109125000) level = 75 + Math.floor((t - 34125000) / 3000000);
  else level = 100;
  const walls: Record<number, number> = {
    4: 5,
    9: 10,
    19: 20,
    29: 30,
    49: 50,
    74: 75,
    99: 100,
  };
  let floor = 0;
  for (const [k, target] of Object.entries(walls)) {
    if (maxUnlocked > Number(k)) floor = Math.max(floor, target);
  }
  level = Math.min(maxUnlocked, Math.max(level, floor));
  if (level >= 100) return 2.0;
  if (level >= 75) return 1.75;
  if (level >= 50) return 1.5;
  if (level >= 30) return 1.4;
  if (level >= 20) return 1.3;
  if (level >= 10) return 1.2;
  if (level >= 5) return 1.15;
  return 1.0;
}

/** Instant tap_power for Echo activate / elf level-up (no wait for commit-taps). */
export function computeTapPowerForPlayer(row: {
  lifetime_taps?: unknown;
  max_unlocked_level?: unknown;
  premium_multiplier?: unknown;
  premium_multiplier_expires?: unknown;
  inventory?: unknown;
}, now: Date = new Date()): number {
  const inv = invObj(row.inventory);
  const premiumMulti =
    row.premium_multiplier_expires &&
    now < new Date(String(row.premium_multiplier_expires))
      ? Number(row.premium_multiplier) || 1
      : 1;
  const echoMulti = echoMultiplierFromInv(inv);
  // Level + Echo stay additive; premium x2/x3 multiplies that base (1.15 × 2 = 2.30).
  const base = stackPayoutMultis(
    levelMultiplierFromProgress(
      Number(row.lifetime_taps) || 0,
      Number(row.max_unlocked_level) || 4,
    ),
    echoMulti > 1 ? echoMulti : 1,
  );
  const pm = premiumMulti > 1 ? premiumMulti : 1;
  return Math.round(base * pm * 1000) / 1000;
}

/** Columns needed to recompute tap_power + daily cap on any NFT activate/level-up. */
export const PLAYER_ECONOMY_SELECT =
  "inventory, lifetime_taps, max_unlocked_level, premium_multiplier, premium_multiplier_expires, energy_boost_expires, limit_boost_amount, limit_boost_expires, ad_energy_boost, ad_energy_expires";

/** $G2U token launch (UTC) — premium + NFT level-up can debit gft_token_balance after this. */
export const TOKEN_LAUNCH_AT_MS = Date.parse("2026-09-01T00:00:00Z");

/** LP default: 20 SOL / 100M G2U. Override with env G2U_PER_SOL. */
export function g2uPerSol(): number {
  const n = Number(Deno.env.get("G2U_PER_SOL") || 5_000_000);
  return Number.isFinite(n) && n > 0 ? n : 5_000_000;
}

/**
 * Post-launch $G2U shop path.
 * Env G2U_PREMIUM_ENABLED=true/false forces on/off; otherwise auto after TOKEN_LAUNCH_AT.
 */
export function g2uShopEnabled(nowMs = Date.now()): boolean {
  const v = String(Deno.env.get("G2U_PREMIUM_ENABLED") || "")
    .trim()
    .toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return nowMs >= TOKEN_LAUNCH_AT_MS;
}

export function solToG2u(costSol: number, rate = g2uPerSol()): number {
  return Math.round(Math.max(0, Number(costSol) || 0) * rate);
}

/** Persist inventory + live tap_power + max_daily_limit in one Edge update. */
export function instantEconomyPatch(
  row: Record<string, unknown>,
  inv: Record<string, unknown>,
  now: Date = new Date(),
): {
  inventory: Record<string, unknown>;
  tap_power: number;
  max_daily_limit: number;
  last_updated: string;
} {
  const tap_power = computeTapPowerForPlayer({ ...row, inventory: inv }, now);
  const max_daily_limit = effectiveDailyLimit(
    {
      inventory: inv,
      energy_boost_expires: row.energy_boost_expires,
      limit_boost_amount: row.limit_boost_amount,
      limit_boost_expires: row.limit_boost_expires,
      ad_energy_boost: row.ad_energy_boost,
      ad_energy_expires: row.ad_energy_expires,
    },
    now,
  );
  return {
    inventory: inv,
    tap_power,
    max_daily_limit,
    last_updated: now.toISOString(),
  };
}

/** Read inventory.echo_active → multiplier (1 if none or durability 0).
 * Level: max(echo_active.level, elf_levels[asset_id]) so L2+ applies after level-up
 * for common / rare / epic / legendary (ECHO_MULTI ladders L1–5).
 */
export function echoMultiplierFromInv(inv: Record<string, unknown>): number {
  const raw = inv?.echo_active;
  if (!raw || typeof raw !== "object") return 1;
  const row = raw as Record<string, unknown>;
  // Lazy import avoid circular — inline durability check
  const dur =
    row.durability === undefined || row.durability === null
      ? 100
      : Math.max(0, Number(row.durability) || 0);
  if (dur <= 0) return 1;
  const rarity = String(row.rarity || row.rarityKey || "").toLowerCase();
  if (!ECHO_MULTI[rarity]) return 1;
  let level = Math.max(1, Math.floor(Number(row.level) || 1));
  const assetId = String(row.asset_id || row.assetId || "").trim();
  const map = inv?.elf_levels;
  if (assetId && map && typeof map === "object") {
    const fromMap = Math.floor(
      Number((map as Record<string, unknown>)[assetId]) || 0,
    );
    if (fromMap >= 1) level = Math.max(level, Math.min(5, fromMap));
  }
  return echoMultiplier(rarity, level);
}

/** Fate (Luck) jackpot ladders — level N unlocks rungs 1..N. Chance is percent. */
export const FATE_JACKPOT: Record<string, Array<{ chance: number; multi: number }>> = {
  common: [
    { chance: 2, multi: 4 },
    { chance: 2, multi: 6 },
    { chance: 2, multi: 8 },
    { chance: 1.5, multi: 12 },
    { chance: 1.5, multi: 15 },
  ],
  rare: [
    { chance: 2, multi: 8 },
    { chance: 2, multi: 12 },
    { chance: 2, multi: 16 },
    { chance: 1.5, multi: 22 },
    { chance: 1.5, multi: 30 },
  ],
  epic: [
    { chance: 2.5, multi: 12 },
    { chance: 2, multi: 18 },
    { chance: 2, multi: 25 },
    { chance: 1.5, multi: 35 },
    { chance: 0.3, multi: 60 },
  ],
  legendary: [
    { chance: 3, multi: 15 },
    { chance: 2.5, multi: 25 },
    { chance: 2, multi: 35 },
    { chance: 0.5, multi: 60 },
    { chance: 0.15, multi: 100 },
  ],
};

/**
 * Roll one Fate jackpot for a tap.
 * Checks highest unlocked rung first → first hit wins. Max 1 jackpot per tap.
 */
export function rollFateJackpot(
  inv: Record<string, unknown>,
  rng: () => number = Math.random,
): { multi: number; rung: number; rarity: string } | null {
  const raw = inv?.fate_power;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const dur =
    row.durability === undefined || row.durability === null
      ? 100
      : Math.max(0, Number(row.durability) || 0);
  if (dur <= 0) return null;
  const rarity = String(row.rarity || row.rarityKey || "").toLowerCase();
  const ladder = FATE_JACKPOT[rarity];
  if (!ladder) return null;
  const level = Math.min(5, Math.max(1, Math.floor(Number(row.level) || 1)));
  for (let i = level - 1; i >= 0; i--) {
    const rung = ladder[i];
    if (!rung) continue;
    if (rng() * 100 < rung.chance) {
      return { multi: rung.multi, rung: i + 1, rarity };
    }
  }
  return null;
}

/** Rush (Energy) max daily taps — level 1..5 per rarity. Base without Rush = 1000. (sync src/rush.js) */
export const RUSH_DAILY_LIMIT: Record<string, number[]> = {
  common: [1200, 1400, 1600, 1800, 2000],
  rare: [2200, 2200, 2400, 2800, 3000],
  epic: [3200, 3400, 3600, 3800, 4000],
  legendary: [4200, 4400, 4600, 4800, 5000],
};

export function rushDailyLimit(rarityKey: string, level = 1): number {
  const ladder = RUSH_DAILY_LIMIT[String(rarityKey || "").toLowerCase()];
  if (!ladder) return 1000;
  const idx = Math.min(5, Math.max(1, Math.floor(Number(level) || 1))) - 1;
  return ladder[idx] || 1000;
}

/** Rush active → daily base cap; 0 if none or durability 0.
 * Level: max(rush_active.level, elf_levels[asset_id]) — same as Echo.
 */
export function rushDailyLimitFromInv(inv: Record<string, unknown>): number {
  const raw = inv?.rush_active;
  if (!raw || typeof raw !== "object") return 0;
  const row = raw as Record<string, unknown>;
  const dur =
    row.durability === undefined || row.durability === null
      ? 100
      : Math.max(0, Number(row.durability) || 0);
  if (dur <= 0) return 0;
  const rarity = String(row.rarity || row.rarityKey || "").toLowerCase();
  if (!RUSH_DAILY_LIMIT[rarity]) return 0;
  let level = Math.max(1, Math.floor(Number(row.level) || 1));
  const assetId = String(row.asset_id || row.assetId || "").trim();
  const map = inv?.elf_levels;
  if (assetId && map && typeof map === "object") {
    const fromMap = Math.floor(
      Number((map as Record<string, unknown>)[assetId]) || 0,
    );
    if (fromMap >= 1) level = Math.max(level, Math.min(5, fromMap));
  }
  return rushDailyLimit(rarity, level);
}

/** Shadow (Night) AFK hours — level 1..5. 24h = full claim cap. */
export const SHADOW_HOURS: Record<string, number[]> = {
  common: [2, 3, 4, 5, 6],
  rare: [8, 9, 10, 11, 12],
  epic: [14, 15, 16, 17, 18],
  legendary: [20, 21, 22, 23, 24],
};

export function shadowHours(rarityKey: string, level = 1): number {
  const ladder = SHADOW_HOURS[String(rarityKey || "").toLowerCase()];
  if (!ladder) return 0;
  const idx = Math.min(5, Math.max(1, Math.floor(Number(level) || 1))) - 1;
  return ladder[idx] || 0;
}

export function shadowYield(hours: number, baseDailyCap: number): number {
  const h = Math.max(0, Number(hours) || 0);
  const cap = Math.max(0, Math.floor(Number(baseDailyCap) || 0));
  return Math.floor((h / 24) * cap);
}

/**
 * Shadow claim cap = Rush (or 1000) + premium shop daily boosts only.
 * Includes: Rush NFT, limit_boost, premium_daily_boost.
 * Excludes: quest task_limit_boost, Free Energy ads, Expanded Battery.
 */
export function shadowBaseDailyCap(
  inv: Record<string, unknown>,
  row?: {
    limit_boost_amount?: unknown;
    limit_boost_expires?: unknown;
  },
  now: Date = new Date(),
): number {
  const rush = rushDailyLimitFromInv(inv);
  let n = rush > 0 ? rush : 1000;
  if (
    row?.limit_boost_expires &&
    now < new Date(String(row.limit_boost_expires))
  ) {
    n += Number(row.limit_boost_amount) || 0;
  }
  const pdb = inv?.premium_daily_boost as
    | { amount?: number; expires?: string }
    | undefined;
  if (
    pdb?.expires &&
    new Date(String(pdb.expires)).getTime() > now.getTime()
  ) {
    n += Math.max(0, Number(pdb.amount) || 0);
  }
  return Math.max(1000, Math.floor(n));
}

/** Common elf 60% off voucher — once at personal Milestone 1 (10k taps / L1). */
export const NFT_VOUCHER_MS1_TEMPLATE = {
  id: "common60_v1",
  discount_bps: 6000,
  applies_to: ["fate", "echo", "rush", "shadow"],
  rarity: "common",
  uses_left: 1,
  source: "milestone_1",
};

/**
 * One-time MS1 voucher. Returns { inv, granted }.
 * Trigger: crossed level 1, claimed_level >= 1, or lifetime >= 10_000.
 */
export function maybeGrantMs1NftVoucher(
  invIn: Record<string, unknown>,
  opts: { lifetimeTaps: number; milestoneLevels?: number[] },
): { inv: Record<string, unknown>; granted: boolean } {
  const inv = { ...invIn };
  if (inv.nft_voucher_ms1_granted === true) {
    return { inv, granted: false };
  }
  const levels = Array.isArray(opts.milestoneLevels)
    ? opts.milestoneLevels.map((n) => Number(n))
    : [];
  const claimedLvl = Math.floor(
    Number(inv.personal_milestone_claimed_level) || 0,
  );
  const life = Math.max(0, Math.floor(Number(opts.lifetimeTaps) || 0));
  const hitMs1 = levels.includes(1) || claimedLvl >= 1 || life >= 10000;
  if (!hitMs1) return { inv, granted: false };

  inv.nft_voucher = {
    ...NFT_VOUCHER_MS1_TEMPLATE,
    granted_at: new Date().toISOString(),
  };
  inv.nft_voucher_ms1_granted = true;
  return { inv, granted: true };
}

/** Per-isolate hit counter — caps claim spam on a warm Edge instance. */
const weeklyClaimHitMap = new Map<string, { n: number; resetAt: number }>();

/**
 * Rate-limit weekly claim Edge hits per player (and optional quest id).
 * Default: 6 calls / 10 minutes. Throws a soft error for 429 mapping.
 */
export function assertWeeklyClaimRateLimit(
  playerId: string,
  scope: string,
  max = 6,
  windowMs = 10 * 60 * 1000,
): void {
  const id = String(playerId || "").trim();
  if (!id) return;
  const key = `${id}:${String(scope || "claim")}`;
  const now = Date.now();
  let entry = weeklyClaimHitMap.get(key);
  if (!entry || now >= entry.resetAt) {
    entry = { n: 0, resetAt: now + windowMs };
    weeklyClaimHitMap.set(key, entry);
  }
  entry.n += 1;
  if (entry.n > max) {
    throw new Error("Too many claim attempts. Try again later.");
  }
}

function asInvObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function textInJsonArray(arr: unknown, needle: string): boolean {
  if (!Array.isArray(arr)) return false;
  const n = String(needle || "");
  for (const x of arr) {
    if (String(x) === n) return true;
  }
  return false;
}

/**
 * True when this UTC week already has the quest/prize claimed in inventory.
 * Used to skip RPC + last_updated bump on repeat hits.
 */
export function inventoryHasWeeklyClaim(
  inventory: unknown,
  questId: string,
  weekId = utcIsoWeekId(),
): boolean {
  const inv = asInvObject(inventory);
  const qid = String(questId || "").trim();
  if (!qid) return false;
  const week = String(weekId || utcIsoWeekId());
  const wq = asInvObject(inv.weekly_quests);
  const wqWeek = String(wq.weekId || wq.week_id || "");
  if (wqWeek === week && textInJsonArray(wq.claimed, qid)) return true;
  const claimKey = `${week}:${qid}`;
  if (textInJsonArray(inv.weekly_claim_keys, claimKey)) return true;
  const globalClaim = `weekly:${week}:${qid}`;
  if (textInJsonArray(inv.claim_log, globalClaim)) return true;
  return false;
}
