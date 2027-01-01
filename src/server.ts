import { Address, beginCell } from "@ton/core";
import crypto from "crypto";
import express, { NextFunction, Request, Response } from "express";
import path from "path";
import { config } from "./config";
import { dbReady, execute, getUserRiskReport, pool, query, queryOne, REF_FREE_BONUS, tryAwardFreeReferralBonus } from "./db";

declare global {
  namespace Express {
    interface Request {
      telegramUser?: { id: number; username?: string; first_name?: string };
    }
  }
}

const VERIFY_AMOUNT_NANO = "50000000";
const VERIFY_BONUS = 100;
const REF_VERIFY_BONUS = 100;
const REF_PROMO_START = Math.floor(new Date("2026-12-13T09:05:00Z").getTime() / 1000);
const REF_V2_START = Math.floor(new Date("2026-12-14T08:19:00Z").getTime() / 1000);
const PROMO_REF_WALLET_BONUS = 250;
const PROMO_REF_VERIFY_BONUS = 250;
const NEW_REF_WALLET_BONUS = 150;
const NEW_REF_VERIFY_BONUS = 150;
const AD_REWARD = 10;
const AD_DAILY_LIMIT = 10;
const AD_STREAK_3_BONUS = 15;
const AD_STREAK_7_SPINS = 1;
const WHEEL_AD_DAILY_LIMIT = 3;
const MIN_WITHDRAW = 7000;
const RARE_OFFER_LIMIT = 20;
const VIP5_OFFER_LIMIT = 5;
const VIP5_DURATION_SEC = 86400;
const TOKEN_CONTRACT = process.env.JETTON_MASTER_ADDRESS || "EQC3EbQyeUPx0zpS4W_bGNR333kUpg7Sw8-gwgpzOUMVXXDx";
const STREAK_REWARDS = [5, 10, 15, 25, 40, 60, 100];
const REF_MILESTONES: Record<number, number> = { 50: 1500, 100: 3500, 250: 10000, 500: 25000, 1000: 60000 };

// === إعدادات GRAM والألعاب (قابلة للتعديل بسهولة من هنا) ===
const MIN_GRAM_WITHDRAW = 10;
const MIN_GRAM_DEPOSIT = 0.1;
const MIN_GRAM_WITHDRAW_NANO = BigInt(Math.round(MIN_GRAM_WITHDRAW * 1e9));
const MIN_GRAM_DEPOSIT_NANO = BigInt(Math.round(MIN_GRAM_DEPOSIT * 1e9));
const HOUSE_EDGE = 0.05; // 5%
const PVP_FEE_PCT = 5;   // 5% عمولة من مجموع الرهانين
const MIN_BET_PYRO = BigInt(10);
const MAX_BET_PYRO = BigInt(10000);
const MIN_BET_GRAM_NANO = BigInt("100000000");    // 0.1 GRAM
const MAX_BET_GRAM_NANO = BigInt("50000000000");  // 50 GRAM
const MAX_PAYOUT_PYRO = BigInt(200000);
const MAX_PAYOUT_GRAM_NANO = BigInt("250000000000"); // 250 GRAM

const PLINKO_MULTS: Record<"low" | "medium" | "high", number[]> = {
  low: [5.0, 2.0, 1.1, 0.9, 0.55, 0.9, 1.1, 2.0, 5.0],
  medium: [12.0, 2.75, 1.25, 0.7, 0.4, 0.7, 1.25, 2.75, 12.0],
  high: [27.0, 3.8, 1.45, 0.3, 0.2, 0.3, 1.45, 3.8, 27.0],
};

const SHOP_PACKS = [
  { id: "p_start", ton: 0.1, nano: "100000000", pyro: 100, tier: "bronze" },
  { id: "p_mini", ton: 0.25, nano: "250000000", pyro: 260, tier: "bronze" },
  { id: "p1", ton: 0.5, nano: "500000000", pyro: 500, tier: "bronze" },
  { id: "p2", ton: 1, nano: "1000000000", pyro: 1050, tier: "bronze" },
  { id: "p3", ton: 2, nano: "2000000000", pyro: 2200, tier: "silver" },
  { id: "p4", ton: 5, nano: "5000000000", pyro: 5750, tier: "silver" },
  { id: "p5", ton: 10, nano: "10000000000", pyro: 12000, tier: "gold" },
  { id: "p6", ton: 15, nano: "15000000000", pyro: 18750, tier: "gold" },
  { id: "p7", ton: 25, nano: "25000000000", pyro: 32500, tier: "ruby" },
  { id: "p8", ton: 50, nano: "50000000000", pyro: 67500, tier: "ruby" },
  { id: "p9", ton: 75, nano: "75000000000", pyro: 105000, tier: "diamond" },
  { id: "p10", ton: 100, nano: "100000000000", pyro: 150000, tier: "diamond" },
];

const OFFER_PACKS = [
  { id: "o_starter_plus", ton: 0.35, nano: "350000000", pyro: 380, spins: 2, tier: "emerald" },
  { id: "o_spins3", ton: 0.25, nano: "250000000", pyro: 0, spins: 3, tier: "purple" },
  { id: "o_double", ton: 1, nano: "1000000000", pyro: 2100, oldPyro: 1050, tier: "gold" },
  { id: "o_withdraw", ton: 2.5, nano: "2500000000", pyro: 3200, tier: "emerald" },
  { id: "o_box", ton: 0.5, nano: "500000000", pyro: 550, pyroMin: 550, pyroMax: 2000, tier: "purple" },
  { id: "o_rare", ton: 3, nano: "3000000000", pyro: 4500, limit: RARE_OFFER_LIMIT, tier: "crimson" },
];

const SPIN_PACKS = [
  { id: "w_spin1", ton: 0.1, nano: "100000000", tickets: 1 },
  { id: "w_spin5", ton: 0.45, nano: "450000000", tickets: 5 },
];

const WHEEL_SECTORS = [
  { type: "pyro", value: 15, weight: 32, label: "15", color: "#dc2626" },
  { type: "pyro", value: 30, weight: 25, label: "30", color: "#d97706" },
  { type: "pyro", value: 50, weight: 18, label: "50", color: "#059669" },
  { type: "pyro", value: 100, weight: 10, label: "100", color: "#2563eb" },
  { type: "free_spin", value: 1, weight: 8, label: "🎡 +1", color: "#7c3aed" },
  { type: "pyro", value: 250, weight: 4.5, label: "250", color: "#db2777" },
  { type: "pyro", value: 500, weight: 2, label: "500", color: "#0891b2" },
  { type: "pyro", value: 1000, weight: 0.5, label: "1000", color: "#eab308" },
];

function pickWheelIndex(): number {
  const total = WHEEL_SECTORS.reduce((s, x) => s + x.weight, 0);
  let r = Math.random() * total;
  for (let i = 0; i < WHEEL_SECTORS.length; i++) {
    r -= WHEEL_SECTORS[i].weight;
    if (r <= 0) return i;
  }
  return 0;
}

function rollMysteryBox(): number {
  const r = Math.random();
  if (r < 0.70) return 550 + Math.floor(Math.random() * 251);
  if (r < 0.92) return 801 + Math.floor(Math.random() * 450);
  return 1251 + Math.floor(Math.random() * 750);
}

// === دوال حساب الألعاب الآمنة ===
function parseGramToNano(raw: any): bigint | null {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const nano = Math.round(num * 1e9);
  if (!Number.isFinite(nano) || nano <= 0) return null;
  return BigInt(nano);
}

function nanoToGramNum(raw: string | bigint | number): number {
  return Number(BigInt(raw || 0)) / 1e9;
}

function parseBet(currency: string, rawAmount: any): { isGram: boolean; bet: bigint } | null {
  if (currency === "pyro") {
    const n = Math.floor(Number(rawAmount));
    if (!Number.isFinite(n)) return null;
    const bet = BigInt(n);
    if (bet < MIN_BET_PYRO || bet > MAX_BET_PYRO) return null;
    return { isGram: false, bet };
  }
  if (currency === "gram") {
    const bet = parseGramToNano(rawAmount);
    if (!bet || bet < MIN_BET_GRAM_NANO || bet > MAX_BET_GRAM_NANO) return null;
    return { isGram: true, bet };
  }
  return null;
}

function calcPayout(bet: bigint, mult: number, isGram: boolean): bigint {
  const scaled = Math.round(mult * 10000);
  let payout = (bet * BigInt(scaled)) / BigInt(10000);
  const cap = isGram ? MAX_PAYOUT_GRAM_NANO : MAX_PAYOUT_PYRO;
  if (payout > cap) payout = cap;
  return payout;
}

function generateCrashPoint(): number {
  const buf = crypto.randomBytes(4);
  const u = buf.readUInt32BE(0) / 0x100000000;
  if (u < HOUSE_EDGE) return 1.0;
  const raw = (1 - HOUSE_EDGE) / Math.max(1e-9, 1 - u);
  return Math.min(100, Math.max(1.01, Math.floor(raw * 100) / 100));
}

function generateMines(minesCount: number): number[] {
  const set = new Set<number>();
  while (set.size < minesCount) {
    set.add(crypto.randomInt(0, 25));
  }
  return Array.from(set).sort((a, b) => a - b);
}

function calcMinesMultiplier(minesCount: number, safePicks: number): number {
  if (safePicks <= 0) return 1;
  let prob = 1;
  for (let i = 0; i < safePicks; i++) {
    prob *= (25 - minesCount - i) / (25 - i);
  }
  if (prob <= 0) return 1;
  return Math.max(1.01, Math.floor(((1 - HOUSE_EDGE) / prob) * 100) / 100);
}

function rpsOutcome(a: string, b: string): "draw" | "a" | "b" {
  if (a === b) return "draw";
  if ((a === "rock" && b === "scissors") || (a === "paper" && b === "rock") || (a === "scissors" && b === "paper")) {
    return "a";
  }
  return "b";
}

function isValidRpsMove(m: any): m is "rock" | "paper" | "scissors" {
  return m === "rock" || m === "paper" || m === "scissors";
}

// === جلب أيقونات القنوات والبوتات العامة تلقائياً مع Cache ===
const taskIconCache = new Map<string, { img: string | null; exp: number }>();
const TASK_ICON_OK_TTL = 6 * 60 * 60 * 1000;
const TASK_ICON_MISS_TTL = 30 * 60 * 1000;

function extractTgUsername(rawUrl?: string | null): string | null {
  const s = String(rawUrl || "").trim();
  if (!s) return null;
  const m = s.match(/t\.me\/([A-Za-z0-9_]{3,32})(?:[/?#]|$)/i);
  if (!m || !m[1]) return null;
  const u = m[1];
  if (["joinchat", "addlist", "share", "proxy", "socks", "iv", "s", "c"].includes(u.toLowerCase())) return null;
  return u;
}

async function resolveTelegramAvatarUrl(username: string): Promise<string | null> {
  const key = username.toLowerCase();
  const now = Date.now();
  const cached = taskIconCache.get(key);
  if (cached && cached.exp > now) return cached.img;

  let img: string | null = null;
  try {
    const r = await fetch(`https://t.me/${encodeURIComponent(username)}`, {
      signal: AbortSignal.timeout(3500),
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (r.ok) {
      const html = await r.text();
      const m =
        html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
        html.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:image["']/i);
      if (m && m[1]) {
        const candidate = m[1].trim();
        if (
          /^https:\/\//i.test(candidate) &&
          !candidate.includes("telegram.org/img/t_logo") &&
          !candidate.includes("t_logo_2x")
        ) {
          img = candidate;
        }
      }
    }
  } catch {}

  if (taskIconCache.size > 500) taskIconCache.clear();
  taskIconCache.set(key, { img, exp: now + (img ? TASK_ICON_OK_TTL : TASK_ICON_MISS_TTL) });
  return img;
}

const LEVELS = [
  { level: 1, min: 0, mult: 1 },
  { level: 2, min: 100, mult: 1.25 },
  { level: 3, min: 250, mult: 1.5 },
  { level: 4, min: 450, mult: 1.8 },
  { level: 5, min: 700, mult: 2.1 },
  { level: 6, min: 1000, mult: 2.4 },
  { level: 7, min: 1300, mult: 2.8 },
  { level: 8, min: 1600, mult: 3.2 },
  { level: 9, min: 1900, mult: 3.6 },
  { level: 10, min: 2200, mult: 4 },
  { level: 11, min: 2600, mult: 4.4 },
  { level: 12, min: 3000, mult: 4.8 },
  { level: 13, min: 3500, mult: 5.2 },
  { level: 14, min: 4100, mult: 5.6 },
  { level: 15, min: 4800, mult: 6 },
  { level: 16, min: 5600, mult: 6.4 },
  { level: 17, min: 6500, mult: 6.8 },
  { level: 18, min: 7500, mult: 7.2 },
  { level: 19, min: 8600, mult: 7.6 },
  { level: 20, min: 9800, mult: 8 },
  { level: 21, min: 11200, mult: 8.5 },
  { level: 22, min: 12800, mult: 9 },
  { level: 23, min: 14500, mult: 9.5 },
  { level: 24, min: 16500, mult: 10 },
  { level: 25, min: 18500, mult: 10.5 },
  { level: 26, min: 21000, mult: 11 },
  { level: 27, min: 23500, mult: 12 },
  { level: 28, min: 26500, mult: 13 },
  { level: 29, min: 29500, mult: 14 },
  { level: 30, min: 33000, mult: 15 },
  { level: 31, min: 37000, mult: 16 },
  { level: 32, min: 41000, mult: 17 },
  { level: 33, min: 45000, mult: 18 },
  { level: 34, min: 50000, mult: 19 },
  { level: 35, min: 55000, mult: 20 },
  { level: 36, min: 61000, mult: 21 },
  { level: 37, min: 67000, mult: 22 },
  { level: 38, min: 74000, mult: 23 },
  { level: 39, min: 81000, mult: 24 },
  { level: 40, min: 89000, mult: 25 },
  { level: 41, min: 97000, mult: 26.5 },
  { level: 42, min: 106000, mult: 28 },
  { level: 43, min: 115000, mult: 29.5 },
  { level: 44, min: 125000, mult: 31 },
  { level: 45, min: 135000, mult: 32.5 },
  { level: 46, min: 146000, mult: 34 },
  { level: 47, min: 158000, mult: 35.5 },
  { level: 48, min: 171000, mult: 37 },
  { level: 49, min: 185000, mult: 38.5 },
  { level: 50, min: 200000, mult: 40 },
];

function sameTonAddress(a: string, rawB: string, ufB?: string): boolean {
  const s = String(a || "").trim();
  if (!s) return false;
  try {
    return Address.parse(s).toRawString() === rawB;
  } catch {
    return Boolean(ufB && s === ufB);
  }
}

function getReferralRewards(createdAt: any): { wallet: number; verify: number } {
  if (!createdAt) return { wallet: config.referralBonusInviter, verify: REF_VERIFY_BONUS };
  let sec = 0;
  if (createdAt instanceof Date) {
    sec = Math.floor(createdAt.getTime() / 1000);
  } else if (typeof createdAt === "number" || /^\d+$/.test(String(createdAt).trim())) {
    const num = Number(createdAt);
    sec = num > 1e12 ? Math.floor(num / 1000) : num;
  } else {
    const parsed = new Date(createdAt).getTime();
    sec = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
  }
  if (sec >= REF_V2_START) return { wallet: NEW_REF_WALLET_BONUS, verify: NEW_REF_VERIFY_BONUS };
  if (sec >= REF_PROMO_START) return { wallet: PROMO_REF_WALLET_BONUS, verify: PROMO_REF_VERIFY_BONUS };
  return { wallet: config.referralBonusInviter, verify: REF_VERIFY_BONUS };
}

const wrap = (fn: (req: Request, res: Response, next: NextFunction) => Promise<any>) =>
  (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res, next)).catch(next);

let schemaReady = false;
async function ensureExtraSchema() {
  if (schemaReady) return;
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS checkin_streak INTEGER DEFAULT 0");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_checkin_day TEXT");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS spin_tickets INTEGER DEFAULT 0");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS is_banned INTEGER NOT NULL DEFAULT 0");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS ad_streak_3_day TEXT");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS ad_streak_7_day TEXT");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS checkin_2x_day TEXT");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_free_bonus_paid INTEGER NOT NULL DEFAULT 0");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS gram_balance_nano BIGINT NOT NULL DEFAULT 0");
  await execute("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS icon_url TEXT");
  await execute(`CREATE TABLE IF NOT EXISTS withdrawals (
    id SERIAL PRIMARY KEY,
    telegram_id BIGINT NOT NULL,
    wallet_address TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at BIGINT NOT NULL,
    processed_at BIGINT
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS shop_orders (
    id SERIAL PRIMARY KEY,
    telegram_id BIGINT NOT NULL,
    pack_id TEXT NOT NULL,
    ton_amount TEXT NOT NULL,
    pyro_amount INTEGER NOT NULL,
    memo TEXT NOT NULL UNIQUE,
    tx_hash TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at BIGINT NOT NULL,
    paid_at BIGINT
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS spin_history (
    id SERIAL PRIMARY KEY,
    telegram_id BIGINT NOT NULL,
    prize_type TEXT NOT NULL,
    prize_value INTEGER NOT NULL,
    label TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS promo_codes (
    code TEXT PRIMARY KEY,
    reward_type TEXT NOT NULL DEFAULT 'pyro',
    reward_amount INTEGER NOT NULL,
    max_uses INTEGER NOT NULL DEFAULT 100,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at BIGINT,
    require_ad INTEGER NOT NULL DEFAULT 1,
    created_by BIGINT,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS promo_redemptions (
    telegram_id BIGINT NOT NULL,
    code TEXT NOT NULL,
    reward_type TEXT NOT NULL DEFAULT 'pyro',
    reward_amount INTEGER NOT NULL,
    redeemed_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
    PRIMARY KEY (telegram_id, code)
  )`);
  await execute("CREATE INDEX IF NOT EXISTS idx_users_referrer_id ON users(referrer_id)");
  await execute("CREATE INDEX IF NOT EXISTS idx_user_tasks_uid_day ON user_tasks(telegram_id, day_key)");
  await execute("CREATE INDEX IF NOT EXISTS idx_withdrawals_uid ON withdrawals(telegram_id)");
  await execute("CREATE INDEX IF NOT EXISTS idx_shop_orders_uid_pack ON shop_orders(telegram_id, pack_id, status)");
  await execute("CREATE INDEX IF NOT EXISTS idx_spin_history_uid ON spin_history(telegram_id)");
  await execute("CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code ON promo_redemptions(code)");
  schemaReady = true;
}

const knownUsers = new Set<number>();

const PROMO_CACHE_TTL = 30000;
type CachedPromo = {
  code: string;
  reward_type: string;
  reward_amount: number;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  require_ad: number;
  is_active: number;
};
let promoCache: { exp: number; map: Map<string, CachedPromo> } | null = null;
const promoRateLimit = new Map<number, number>();

export function clearPromoCache() {
  promoCache = null;
}

async function getPromoMap() {
  const now = Date.now();
  if (promoCache && promoCache.exp > now) return promoCache.map;
  const rows = await query<any>(
    "SELECT code, reward_type, reward_amount, max_uses, used_count, expires_at, require_ad, is_active FROM promo_codes WHERE is_active = 1"
  );
  const map = new Map<string, CachedPromo>();
  for (const r of rows) {
    map.set(String(r.code).toUpperCase(), {
      code: String(r.code).toUpperCase(),
      reward_type: r.reward_type || "pyro",
      reward_amount: Number(r.reward_amount || 0),
      max_uses: Number(r.max_uses || 0),
      used_count: Number(r.used_count || 0),
      expires_at: r.expires_at ? Number(r.expires_at) : null,
      require_ad: Number(r.require_ad ?? 1),
      is_active: Number(r.is_active ?? 1),
    });
  }
  promoCache = { exp: now + PROMO_CACHE_TTL, map };
  return map;
}

function checkPromoRate(uid: number): boolean {
  const now = Date.now();
  const last = promoRateLimit.get(uid) || 0;
  if (now - last < 1500) return false;
  if (promoRateLimit.size > 10000) promoRateLimit.clear();
  promoRateLimit.set(uid, now);
  return true;
}

const SHARED_TTL = 60000;
let sharedMetaCache: {
  exp: number;
  announcements: { id: number; title: string; body: string; created_at: number }[];
  launchDate: string;
  rareSold: number;
  vip5Sold: number;
  vip5ExpiresAt: number;
} | null = null;

async function getSharedMeta() {
  const now = Date.now();
  if (sharedMetaCache && sharedMetaCache.exp > now) return sharedMetaCache;
  const nowSec = Math.floor(now / 1000);
  const [announcements, settingsRows, rareRow, vip5Row] = await Promise.all([
    query<{ id: number; title: string; body: string; created_at: number }>(
      "SELECT id, title, body, created_at FROM announcements ORDER BY id DESC LIMIT 15"
    ),
    query<{ key: string; value: string }>(
      "SELECT key, value FROM app_settings WHERE key IN ('launch_date', 'flash_vip5_start')"
    ),
    queryOne<{ total: number }>("SELECT COUNT(*)::int AS total FROM shop_orders WHERE pack_id = 'o_rare' AND status = 'paid'"),
    queryOne<{ total: number }>("SELECT COUNT(*)::int AS total FROM shop_orders WHERE pack_id = 'o_vip5' AND status = 'paid'"),
  ]);
  const launchDate = settingsRows.find((s) => s.key === "launch_date")?.value || "soon";
  let vip5Start = Number(settingsRows.find((s) => s.key === "flash_vip5_start")?.value || 0);
  if (!vip5Start) {
    vip5Start = nowSec;
    await execute(
      "INSERT INTO app_settings (key, value) VALUES ('flash_vip5_start', $1) ON CONFLICT (key) DO NOTHING",
      [String(vip5Start)]
    );
    const saved = await queryOne<{ value: string }>("SELECT value FROM app_settings WHERE key = 'flash_vip5_start'");
    vip5Start = Number(saved?.value || vip5Start);
  }
  sharedMetaCache = {
    exp: now + SHARED_TTL,
    announcements: announcements.map((a) => ({ ...a, created_at: Number(a.created_at) })),
    launchDate,
    rareSold: rareRow?.total ?? 0,
    vip5Sold: vip5Row?.total ?? 0,
    vip5ExpiresAt: vip5Start + VIP5_DURATION_SEC,
  };
  return sharedMetaCache;
}

let tasksCache: { exp: number; rows: any[] } | null = null;
async function getCachedTasks() {
  const now = Date.now();
  if (tasksCache && tasksCache.exp > now) return tasksCache.rows;
  const rows = await query<any>("SELECT * FROM tasks");
  tasksCache = { exp: now + SHARED_TTL, rows };
  return rows;
}

const jettonCache = new Map<string, { val: number; exp: number }>();
async function getWalletPyroBalance(wallet?: string | null): Promise<number> {
  const w = String(wallet || "").trim();
  if (!w) return 0;
  const now = Date.now();
  const cached = jettonCache.get(w);
  if (cached && cached.exp > now) return cached.val;
  try {
    const url = `https://tonapi.io/v2/accounts/${encodeURIComponent(w)}/jettons/${encodeURIComponent(TOKEN_CONTRACT)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) {
      jettonCache.set(w, { val: cached?.val || 0, exp: now + 30000 });
      return cached?.val || 0;
    }
    const d = (await r.json()) as { balance?: string; jetton?: { decimals?: number } };
    const dec = Number(d?.jetton?.decimals ?? 9);
    const val = Math.floor(Number(d?.balance || 0) / Math.pow(10, dec));
    const safeVal = Number.isFinite(val) && val > 0 ? val : 0;
    jettonCache.set(w, { val: safeVal, exp: now + 60000 });
    return safeVal;
  } catch {
    return cached?.val || 0;
  }
}

function getCheckinInfo(user: any) {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const last = user?.last_checkin_day || "";
  const rawStreak = Number(user?.checkin_streak || 0);
  const claimedToday = last === today;
  let streak = 0;
  if (claimedToday) streak = Math.min(7, Math.max(1, rawStreak));
  else if (last === yesterday) streak = rawStreak >= 7 ? 0 : rawStreak;
  const nextDay = claimedToday ? streak : streak + 1;
  return {
    streak,
    claimedToday,
    doubleClaimedToday: user?.checkin_2x_day === today,
    nextDay,
    nextReward: STREAK_REWARDS[nextDay - 1] || STREAK_REWARDS[0],
    rewards: STREAK_REWARDS,
  };
}

function getLevelInfo(balance: number, baseReward: number) {
  let idx = 0;
  for (let i = 0; i < LEVELS.length; i++) if (balance >= LEVELS[i].min) idx = i;
  const cur = LEVELS[idx];
  const next = LEVELS[idx + 1] || null;
  return { level: cur.level, multiplier: cur.mult, reward: Math.round(baseReward * cur.mult), currentMin: cur.min, nextMin: next ? next.min : null };
}

let cachedBotUsername = "";
async function getBotUsername(): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.botToken}/getMe`);
    const d = (await r.json()) as { ok: boolean; result?: { username?: string } };
    if (d.ok && d.result?.username) cachedBotUsername = d.result.username;
  } catch {}
  return cachedBotUsername;
}

function escapeHtml(text: string) {
  return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sendTgMsg(chatId: number | string, text: string, extra: Record<string, any> = {}) {
  if (!chatId) return;
  fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", ...extra }),
  }).catch(() => {});
}

async function notifyFreeRefBonus(telegramId: number | string) {
  try {
    const awarded = await tryAwardFreeReferralBonus(telegramId);
    if (!awarded) return;
    const u = await queryOne<{ referrer_id: string | null; first_name: string | null }>(
      "SELECT referrer_id, first_name FROM users WHERE telegram_id = $1",
      [telegramId]
    );
    if (!u?.referrer_id) return;
    sendTgMsg(
      String(u.referrer_id),
      `✅ <b>إحالة نشطة ومكتملة!</b>\nأكمل صديقك <b>${escapeHtml(u.first_name || "صديقك")}</b> أول تعدين ومهمتي القناة والمجموعة.\n🎁 تم إضافة <b>+${REF_FREE_BONUS} ${escapeHtml(config.tokenSymbol)}</b> إلى رصيدك!`
    );
  } catch {}
}

async function notifyAdminWithdraw(w: { id: number; uid: number; name: string; username?: string | null; wallet: string; amount: number }) {
  const adminId = (process.env.ADMIN_TELEGRAM_ID || "").trim();
  if (!adminId) return;
  let riskBlock = "";
  try {
    const risk = await getUserRiskReport(w.uid);
    const reasonText = risk.reasons.length ? `\n• الأسباب: ${escapeHtml(risk.reasons.join("، "))}` : "";
    riskBlock =
      `\n\n📊 <b>مؤشر الخطر:</b> ${risk.level} (${risk.score}/100)` +
      `\n• الإحالات: ${risk.total} | خاملة: ${risk.zeroMine} | موثقة: ${risk.verified}` +
      `\n• أقصى رشقة/10د: ${risk.maxIn10m}${reasonText}`;
  } catch {}
  const userTag = w.username ? `@${escapeHtml(w.username)}` : `ID: ${w.uid}`;
  const text =
    `💸 <b>طلب سحب جديد #${w.id}</b>\n\n` +
    `👤 المستخدم: ${escapeHtml(w.name)} (${userTag})\n` +
    `💰 الكمية: <b>${w.amount.toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b>\n` +
    `👛 المحفظة:\n<code>${escapeHtml(w.wallet)}</code>${riskBlock}`;
  sendTgMsg(adminId, text, {
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ تم الدفع", callback_data: `w_paid_${w.id}` },
        { text: "❌ رفض وإرجاع", callback_data: `w_reject_${w.id}` },
      ]],
    },
  });
}

function verifyTelegramInitData(initData: string, botToken: string): { user: { id: number; username?: string; first_name?: string }; startParam: string | null } | null {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheckString = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  if (expectedHash !== hash) return null;
  const userJson = params.get("user");
  const user = userJson ? JSON.parse(userJson) : null;
  if (!user) return null;
  return { user, startParam: params.get("start_param") || null };
}

function extractTaskChannel(task: { id: string; url?: string | null }): string | null {
  if (task.url) {
    const m = task.url.match(/t\.me\/([A-Za-z0-9_]+)/i);
    if (m && m[1]) return m[1];
  }
  if (task.id === "join_channel" && config.channelUsername) return config.channelUsername.replace(/^@/, "");
  return null;
}

async function isUserInChannel(userId: number, channel: string): Promise<boolean> {
  const clean = channel.replace(/^@/, "");
  const url = `https://api.telegram.org/bot${config.botToken}/getChatMember?chat_id=${encodeURIComponent("@" + clean)}&user_id=${userId}`;
  try {
    const resp = await fetch(url);
    const data = (await resp.json()) as { ok: boolean; result?: { status?: string } };
    return Boolean(data.ok && data.result?.status && ["member", "administrator", "creator"].includes(data.result.status));
  } catch {
    return false;
  }
}

export function createServer() {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(process.cwd(), "public")));

  // مسار عام لجلب صور القنوات والبوتات بدون كشف التوكن
  app.get("/task-icon", wrap(async (req, res) => {
    const raw = String(req.query.u || "").trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{3,32}$/.test(raw)) return res.status(400).end();
    const imgUrl = await resolveTelegramAvatarUrl(raw);
    if (!imgUrl) return res.status(404).end();
    res.setHeader("Cache-Control", "public, max-age=21600");
    return res.redirect(302, imgUrl);
  }));

  app.use("/api", wrap(async (req, res, next) => {
    const initData = req.header("x-telegram-init-data") || "";
    const verified = verifyTelegramInitData(initData, config.botToken);
    if (!verified) return res.status(401).json({ error: "Unauthorized Telegram session" });
    const { user, startParam } = verified;
    req.telegramUser = user;
    await ensureExtraSchema();
    if (!knownUsers.has(user.id)) {
      let refId: number | null = null;
      if (startParam && startParam.startsWith("ref_")) {
        const parsed = Number(startParam.slice(4));
        if (Number.isInteger(parsed) && parsed > 0 && parsed !== user.id) refId = parsed;
      }
      const initialBalance = refId ? config.referralBonusInvitee : 0;
      const inserted = await queryOne<{ telegram_id: string }>(
        `INSERT INTO users (telegram_id, username, first_name, balance, referrer_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (telegram_id) DO NOTHING RETURNING telegram_id`,
        [user.id, user.username || null, user.first_name || "مستخدم", initialBalance, refId]
      );
      if (inserted && refId) {
        const refName = escapeHtml(user.first_name || "مستخدم");
        const refTag = user.username ? ` (@${escapeHtml(user.username)})` : "";
        sendTgMsg(
          refId,
          `🎉 <b>إحالة جديدة!</b>\nانضم <b>${refName}</b>${refTag} إلى البوت عبر رابط الإحالة الخاص بك.\n` +
            `💡 ستحصل على <b>+${REF_FREE_BONUS} ${escapeHtml(config.tokenSymbol)}</b> بعد إكمال صديقك أول تعدين + الانضمام للقناة والمجموعة، و<b>+${NEW_REF_VERIFY_BONUS} ${escapeHtml(config.tokenSymbol)}</b> عند توثيق محفظته!`
        );
      }
      if (knownUsers.size > 10000) knownUsers.clear();
      knownUsers.add(user.id);
    }
    next();
  }));

  app.get("/api/me", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const [
      user,
      refUsers,
      userTasksRows,
      withdrawRows,
      paidOfferRows,
      sharedMeta,
      botUsername,
    ] = await Promise.all([
      queryOne<any>("SELECT * FROM users WHERE telegram_id = $1", [uid]),
      query<{ first_name: string; username: string | null; ton_wallet: string | null; is_verified: number; ref_free_bonus_paid: number; created_at: any }>(
        "SELECT first_name, username, ton_wallet, is_verified, COALESCE(ref_free_bonus_paid, 0) AS ref_free_bonus_paid, created_at FROM users WHERE referrer_id = $1 ORDER BY created_at DESC",
        [uid]
      ),
      query<{ task_id: string; day_key: string }>(
        "SELECT task_id, day_key FROM user_tasks WHERE telegram_id = $1 AND (task_id LIKE 'ref_m_%' OR day_key = $2)",
        [uid, today]
      ),
      query<{ id: number; amount: number; status: string; wallet_address: string; created_at: number }>(
        "SELECT id, amount, status, wallet_address, created_at FROM withdrawals WHERE telegram_id = $1 ORDER BY id DESC LIMIT 20",
        [uid]
      ),
      query<{ pack_id: string }>(
        "SELECT DISTINCT pack_id FROM shop_orders WHERE telegram_id = $1 AND pack_id IN ('o_double', 'o_vip5') AND status = 'paid'",
        [uid]
      ),
      getSharedMeta(),
      getBotUsername(),
    ]);

    if (user?.is_banned) {
      return res.status(403).json({ error: "حسابك محظور من استخدام التطبيق.", banned: true });
    }

    const walletPyroBalance = await getWalletPyroBalance(user.ton_wallet);
    const hasWallet = (u: { ton_wallet: string | null }) => Boolean(u.ton_wallet && String(u.ton_wallet).trim());
    const activeRefs = refUsers.filter(hasWallet).length;
    const qualifiedRefs = refUsers.filter((u) => Number(u.ref_free_bonus_paid || 0) === 1).length;
    const verifiedRefs = refUsers.filter((u) => hasWallet(u) && Boolean(u.is_verified)).length;
    const refEarned = refUsers.reduce((sum, u) => {
      const rw = getReferralRewards(u.created_at);
      const wBonus = hasWallet(u) ? rw.wallet : 0;
      const vBonus = hasWallet(u) && Boolean(u.is_verified) ? rw.verify : 0;
      return sum + wBonus + vBonus;
    }, 0);

    const claimedM = userTasksRows.filter((r) => r.task_id.startsWith("ref_m_"));
    const adsToday = userTasksRows.filter((r) => r.day_key === today && r.task_id.startsWith("ad_")).length;
    const wheelAdsToday = userTasksRows.filter((r) => r.day_key === today && r.task_id.startsWith("wad_")).length;

    const totalWithdrawn = withdrawRows.filter((w) => w.status === "paid").reduce((s, w) => s + Number(w.amount), 0);
    const pendingWithdrawn = withdrawRows.filter((w) => w.status === "pending").reduce((s, w) => s + Number(w.amount), 0);

    const paidOfferSet = new Set(paidOfferRows.map((r) => r.pack_id));
    const rareSold = sharedMeta.rareSold;
    const vip5Sold = sharedMeta.vip5Sold;
    const offers = OFFER_PACKS.map((o) => ({
      ...o,
      claimed: o.id === "o_double" || o.id === "o_vip5" ? paidOfferSet.has(o.id) : false,
      sold: o.id === "o_rare" ? rareSold : (o.id === "o_vip5" ? vip5Sold : undefined),
      remaining: o.id === "o_rare"
        ? Math.max(0, RARE_OFFER_LIMIT - rareSold)
        : (o.id === "o_vip5" ? Math.max(0, VIP5_OFFER_LIMIT - vip5Sold) : undefined),
      expiresAt: o.id === "o_vip5" ? sharedMeta.vip5ExpiresAt : undefined,
    }));

    const now = Math.floor(Date.now() / 1000);
    const balance = Number(user.balance || 0);
    const gramBalanceNano = String(user.gram_balance_nano || 0);
    const levelBalance = balance + walletPyroBalance;
    const cool = config.miningCooldownSeconds;
    const lastMine = Number(user.last_mine_at || 0);
    const elapsed = lastMine > 0 ? Math.min(cool, Math.max(0, now - lastMine)) : cool;
    const levelInfo = getLevelInfo(levelBalance, config.miningReward);
    const minedNow = Math.floor((elapsed / cool) * levelInfo.reward);

    res.json({
      tokenName: config.tokenName,
      tokenSymbol: config.tokenSymbol,
      tokenContract: TOKEN_CONTRACT,
      minWithdraw: MIN_WITHDRAW,
      minGramWithdraw: MIN_GRAM_WITHDRAW,
      minGramDeposit: MIN_GRAM_DEPOSIT,
      pvpFeePct: PVP_FEE_PCT,
      verifyTon: "0.05",
      baseReward: config.miningReward,
      miningReward: levelInfo.reward,
      miningCooldownSeconds: cool,
      referralBonusInviter: REF_FREE_BONUS,
      referralVerifyBonus: NEW_REF_VERIFY_BONUS,
      referralBonusInvitee: config.referralBonusInvitee,
      verifyBonus: VERIFY_BONUS,
      adReward: AD_REWARD,
      adDailyLimit: AD_DAILY_LIMIT,
      adStreak3Bonus: AD_STREAK_3_BONUS,
      adStreak7Spins: AD_STREAK_7_SPINS,
      wheelAdDailyLimit: WHEEL_AD_DAILY_LIMIT,
      wheelSectors: WHEEL_SECTORS.map(({ type, value, label, color }) => ({ type, value, label, color })),
      spinPacks: SPIN_PACKS,
      adsGramBlockId: (process.env.ADSGRAM_BLOCK_ID || "").trim(),
      shopPacks: SHOP_PACKS,
      offers,
      botUsername,
      launchDate: sharedMeta.launchDate,
      announcements: sharedMeta.announcements,
      level: levelInfo,
      levels: LEVELS,
      checkin: getCheckinInfo(user),
      milestones: Object.entries(REF_MILESTONES).map(([target, reward]) => ({
        target: Number(target),
        reward,
        claimed: claimedM.some((c) => c.task_id === `ref_m_${target}`),
      })),
      user: {
        id: Number(user.telegram_id),
        firstName: user.first_name,
        balance,
        gramBalanceNano,
        gramBalance: nanoToGramNum(gramBalanceNano),
        spinTickets: Number(user.spin_tickets || 0),
        wheelAdsToday,
        walletPyroBalance,
        levelBalance,
        tonWallet: user.ton_wallet,
        isVerified: Boolean(user.is_verified),
        walletLocked: Boolean(user.is_verified) || withdrawRows.length > 0,
        totalWithdrawn,
        pendingWithdrawn,
        withdrawals: withdrawRows.slice(0, 10).map((w) => ({ ...w, created_at: Number(w.created_at) })),
        referrals: refUsers.length,
        activeReferrals: activeRefs,
        qualifiedReferrals: qualifiedRefs,
        verifiedReferrals: verifiedRefs,
        inactiveReferrals: refUsers.length - activeRefs,
        refEarned,
        adsWatchedToday: adsToday,
        adStreak3Claimed: user.ad_streak_3_day === today,
        adStreak7Claimed: user.ad_streak_7_day === today,
        checkin2xClaimed: user.checkin_2x_day === today,
        network: refUsers.slice(0, 20).map((u) => ({ name: u.first_name, username: u.username, active: hasWallet(u), verified: Boolean(u.is_verified), qualified: Number(u.ref_free_bonus_paid || 0) === 1 })),
        elapsedSeconds: elapsed,
        minedNow,
        canMine: minedNow >= 1,
        secondsUntilNextMine: Math.max(0, cool - elapsed),
      },
    });
  }));

  // === إيداع وسحب GRAM (عملة TON الأصلية) ===
  app.post("/api/gram/deposit/start", wrap(async (req, res) => {
    const receiver = (process.env.RECEIVER_WALLET || "").trim();
    if (!receiver) return res.status(500).json({ error: "RECEIVER_WALLET is not configured on server" });
    const uid = req.telegramUser!.id;
    const amountNano = parseGramToNano((req.body as { amount?: number })?.amount);
    if (!amountNano || amountNano < MIN_GRAM_DEPOSIT_NANO) {
      return res.status(400).json({ error: `الحد الأدنى للإيداع هو ${MIN_GRAM_DEPOSIT} GRAM` });
    }
    const now = Math.floor(Date.now() / 1000);
    const rand = crypto.randomBytes(3).toString("hex");
    const memo = `gd_${uid}_${now}_${rand}`;
    const row = await queryOne<{ id: number }>(
      `INSERT INTO gram_deposits (telegram_id, amount_nano, memo_code, status, created_at)
       VALUES ($1, $2, $3, 'pending', $4) RETURNING id`,
      [uid, amountNano.toString(), memo, now]
    );
    const payload = beginCell().storeUint(0, 32).storeStringTail(memo).endCell().toBoc().toString("base64");
    res.json({
      depositId: Number(row?.id),
      receiver,
      amount: amountNano.toString(),
      amountGram: nanoToGramNum(amountNano),
      payload,
      memo,
    });
  }));

  app.post("/api/gram/deposit/check", wrap(async (req, res) => {
    const receiver = (process.env.RECEIVER_WALLET || "").trim();
    if (!receiver) return res.status(500).json({ error: "RECEIVER_WALLET is not configured on server" });
    const uid = req.telegramUser!.id;
    const depositId = Number((req.body as { depositId?: number })?.depositId);
    const dep = await queryOne<any>(
      depositId
        ? "SELECT * FROM gram_deposits WHERE id = $1 AND telegram_id = $2"
        : "SELECT * FROM gram_deposits WHERE telegram_id = $1 AND status = 'pending' ORDER BY id DESC LIMIT 1",
      depositId ? [depositId, uid] : [uid]
    );
    if (!dep) return res.status(404).json({ error: "Deposit order not found" });
    if (dep.status === "paid") {
      const u = await queryOne<{ gram_balance_nano: string }>("SELECT gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
      return res.json({ paid: true, already: true, amountGram: nanoToGramNum(dep.amount_nano), gramBalance: nanoToGramNum(u?.gram_balance_nano || 0) });
    }

    const headers: Record<string, string> = {};
    if (process.env.TONCENTER_API_KEY) headers["X-API-Key"] = process.env.TONCENTER_API_KEY;
    const resp = await fetch(`https://toncenter.com/api/v2/getTransactions?address=${encodeURIComponent(receiver)}&limit=35`, { headers });
    const data = (await resp.json()) as { ok: boolean; result?: any[] };
    if (!data.ok || !Array.isArray(data.result)) return res.json({ paid: false, pending: true });

    const reqNano = BigInt(dep.amount_nano);
    for (const tx of data.result) {
      const valNano = BigInt(tx?.in_msg?.value || 0);
      const msg = String(tx?.in_msg?.message || "").trim();
      const txHash = String(tx?.transaction_id?.hash || "");
      if (valNano >= reqNano && msg === dep.memo_code && txHash) {
        const client = await pool.connect();
        let credited = false;
        let newGramNano = "0";
        try {
          await client.query("BEGIN");
          const used = await client.query("SELECT id FROM gram_deposits WHERE tx_hash = $1", [txHash]);
          if (used.rowCount && used.rowCount > 0) {
            await client.query("ROLLBACK");
            continue;
          }
          const upd = await client.query(
            "UPDATE gram_deposits SET status = 'paid', tx_hash = $1, paid_at = $2 WHERE id = $3 AND status = 'pending'",
            [txHash, Math.floor(Date.now() / 1000), dep.id]
          );
          if (upd.rowCount && upd.rowCount > 0) {
            const uUpd = await client.query(
              "UPDATE users SET gram_balance_nano = COALESCE(gram_balance_nano, 0) + $1 WHERE telegram_id = $2 RETURNING gram_balance_nano",
              [reqNano.toString(), uid]
            );
            newGramNano = String(uUpd.rows[0]?.gram_balance_nano || 0);
            credited = true;
          }
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        } finally {
          client.release();
        }
        if (credited) {
          const adminId = (process.env.ADMIN_TELEGRAM_ID || "").trim();
          if (adminId) {
            sendTgMsg(adminId, `💎 <b>إيداع GRAM جديد!</b>\n👤 ID: <code>${uid}</code>\n💰 المبلغ: <b>${nanoToGramNum(reqNano)} GRAM</b>\n🔖 الكود: <code>${escapeHtml(dep.memo_code)}</code>`);
          }
          return res.json({ paid: true, amountGram: nanoToGramNum(reqNano), gramBalance: nanoToGramNum(newGramNano), gramBalanceNano: newGramNano });
        }
      }
    }
    res.json({ paid: false, pending: true });
  }));

  app.post("/api/gram/withdraw", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const reqNano = parseGramToNano((req.body as { amount?: number })?.amount);
    if (!reqNano || reqNano < MIN_GRAM_WITHDRAW_NANO) {
      return res.status(400).json({ error: `الحد الأدنى لسحب GRAM هو ${MIN_GRAM_WITHDRAW} GRAM` });
    }
    await dbReady;
    const client = await pool.connect();
    let wdId = 0, wallet = "", userName = "مستخدم", username: string | null = null, newGramNano = "0";
    try {
      await client.query("BEGIN");
      const uRes = await client.query(
        "SELECT gram_balance_nano, is_verified, is_banned, ton_wallet, first_name, username FROM users WHERE telegram_id = $1 FOR UPDATE",
        [uid]
      );
      const u = uRes.rows[0];
      if (!u || u.is_banned) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور من السحب" }); }
      if (!u.is_verified) { await client.query("ROLLBACK"); return res.status(403).json({ error: "سحب GRAM متاح للمحافظ الموثّقة فقط" }); }
      wallet = String(u.ton_wallet || "").trim();
      if (!wallet) { await client.query("ROLLBACK"); return res.status(400).json({ error: "يرجى ربط محفظة TON أولاً" }); }
      let ufAddr: string;
      try {
        ufAddr = Address.parse(wallet).toString({ urlSafe: true, bounceable: false });
      } catch {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "عنوان المحفظة غير صالح" });
      }
      const pend = await client.query("SELECT id FROM gram_withdrawals WHERE telegram_id = $1 AND status = 'pending' LIMIT 1", [uid]);
      if (pend.rowCount && pend.rowCount > 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "لديك طلب سحب GRAM قيد المراجعة بالفعل" });
      }
      const curNano = BigInt(u.gram_balance_nano || 0);
      if (reqNano > curNano) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "رصيد GRAM غير كافٍ" });
      }
      const upd = await client.query(
        "UPDATE users SET gram_balance_nano = gram_balance_nano - $1 WHERE telegram_id = $2 RETURNING gram_balance_nano",
        [reqNano.toString(), uid]
      );
      newGramNano = String(upd.rows[0]?.gram_balance_nano || 0);
      const ins = await client.query(
        "INSERT INTO gram_withdrawals (telegram_id, amount_nano, wallet, status, created_at) VALUES ($1, $2, $3, 'pending', $4) RETURNING id",
        [uid, reqNano.toString(), ufAddr, Math.floor(Date.now() / 1000)]
      );
      wdId = Number(ins.rows[0].id);
      wallet = ufAddr;
      userName = u.first_name || "مستخدم";
      username = u.username || null;
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }

    const adminId = (process.env.ADMIN_TELEGRAM_ID || "").trim();
    if (adminId) {
      const userTag = username ? `@${escapeHtml(username)}` : `ID: ${uid}`;
      sendTgMsg(
        adminId,
        `💎 <b>طلب سحب GRAM جديد #${wdId}</b>\n\n` +
          `👤 المستخدم: ${escapeHtml(userName)} (${userTag})\n` +
          `💰 الكمية: <b>${nanoToGramNum(reqNano)} GRAM</b>\n` +
          `👛 المحفظة:\n<code>${escapeHtml(wallet)}</code>`,
        {
          reply_markup: {
            inline_keyboard: [[
              { text: "✅ تم دفع GRAM", callback_data: `gw_paid_${wdId}` },
              { text: "❌ رفض وإرجاع", callback_data: `gw_reject_${wdId}` },
            ]],
          },
        }
      );
    }
    res.json({ requested: true, id: wdId, amountGram: nanoToGramNum(reqNano), gramBalance: nanoToGramNum(newGramNano), gramBalanceNano: newGramNano });
  }));

  app.get("/api/gram/history", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const [deps, wds] = await Promise.all([
      query<any>("SELECT id, amount_nano, memo_code, status, created_at FROM gram_deposits WHERE telegram_id = $1 ORDER BY id DESC LIMIT 10", [uid]),
      query<any>("SELECT id, amount_nano, wallet, status, created_at FROM gram_withdrawals WHERE telegram_id = $1 ORDER BY id DESC LIMIT 10", [uid]),
    ]);
    res.json({
      deposits: deps.map((d) => ({ id: d.id, amountGram: nanoToGramNum(d.amount_nano), memo: d.memo_code, status: d.status, createdAt: Number(d.created_at) })),
      withdrawals: wds.map((w) => ({ id: w.id, amountGram: nanoToGramNum(w.amount_nano), wallet: w.wallet, status: w.status, createdAt: Number(w.created_at) })),
    });
  }));

  // === قسم الألعاب (Rocket + Mines + Coinflip + Plinko + PvP RPS) ===
  app.get("/api/games/state", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const [u, activeRounds, rooms, history] = await Promise.all([
      queryOne<{ balance: number; gram_balance_nano: string }>("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]),
      query<any>("SELECT id, game, currency, bet_amount, state_json, created_at FROM game_rounds WHERE telegram_id = $1 AND status = 'active' ORDER BY id DESC", [uid]),
      query<any>(
        `SELECT r.id, r.currency, r.bet_amount, r.creator_id, r.created_at, u.first_name AS creator_name, u.username AS creator_username
         FROM pvp_rooms r
         LEFT JOIN users u ON u.telegram_id = r.creator_id
         WHERE r.status = 'open'
         ORDER BY r.id DESC LIMIT 20`
      ),
      query<any>(
        "SELECT id, game, currency, bet_amount, payout_amount, multiplier, status, created_at FROM game_rounds WHERE telegram_id = $1 AND status <> 'active' ORDER BY id DESC LIMIT 15",
        [uid]
      ),
    ]);

    const minesActiveRaw = activeRounds.find((r) => r.game === "mines");
    let minesActive: any = null;
    if (minesActiveRaw) {
      const st = JSON.parse(minesActiveRaw.state_json || "{}");
      const revealed: number[] = Array.isArray(st.revealed) ? st.revealed : [];
      const minesCount = Number(st.minesCount || 3);
      const mult = calcMinesMultiplier(minesCount, revealed.length);
      minesActive = {
        roundId: minesActiveRaw.id,
        currency: minesActiveRaw.currency,
        bet: minesActiveRaw.currency === "gram" ? nanoToGramNum(minesActiveRaw.bet_amount) : Number(minesActiveRaw.bet_amount),
        minesCount,
        revealed,
        multiplier: revealed.length > 0 ? mult : 1,
      };
    }

    const rocketActiveRaw = activeRounds.find((r) => r.game === "rocket");
    const rocketActive = rocketActiveRaw
      ? {
          roundId: rocketActiveRaw.id,
          currency: rocketActiveRaw.currency,
          bet: rocketActiveRaw.currency === "gram" ? nanoToGramNum(rocketActiveRaw.bet_amount) : Number(rocketActiveRaw.bet_amount),
          createdAt: Number(rocketActiveRaw.created_at),
        }
      : null;

    res.json({
      pyroBalance: Number(u?.balance || 0),
      gramBalance: nanoToGramNum(u?.gram_balance_nano || 0),
      limits: {
        minPyro: Number(MIN_BET_PYRO),
        maxPyro: Number(MAX_BET_PYRO),
        minGram: nanoToGramNum(MIN_BET_GRAM_NANO),
        maxGram: nanoToGramNum(MAX_BET_GRAM_NANO),
        pvpFeePct: PVP_FEE_PCT,
      },
      minesActive,
      rocketActive,
      pvpRooms: rooms.map((r) => ({
        id: r.id,
        currency: r.currency,
        bet: r.currency === "gram" ? nanoToGramNum(r.bet_amount) : Number(r.bet_amount),
        creatorId: Number(r.creator_id),
        creatorName: r.creator_name || "لاعب",
        isMine: Number(r.creator_id) === uid,
        createdAt: Number(r.created_at),
      })),
      history: history.map((h) => ({
        id: h.id,
        game: h.game,
        currency: h.currency,
        bet: h.currency === "gram" ? nanoToGramNum(h.bet_amount) : Number(h.bet_amount),
        payout: h.currency === "gram" ? nanoToGramNum(h.payout_amount) : Number(h.payout_amount),
        multiplier: Number(h.multiplier || 0),
        status: h.status,
        createdAt: Number(h.created_at),
      })),
    });
  }));

  // 1) الصاروخ (Solo Crash)
  app.post("/api/games/rocket/start", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { currency, amount } = req.body as { currency?: string; amount?: number };
    const parsed = parseBet(String(currency || ""), amount);
    if (!parsed) return res.status(400).json({ error: "قيمة الرهان أو العملة غير صالحة" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ban = await client.query("SELECT COALESCE(is_banned, 0) AS b FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      if (ban.rows[0]?.b) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور" }); }

      const active = await client.query("SELECT id FROM game_rounds WHERE telegram_id = $1 AND game = 'rocket' AND status = 'active' LIMIT 1", [uid]);
      if (active.rowCount && active.rowCount > 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "لديك جولة صاروخ نشطة بالفعل" });
      }

      const col = parsed.isGram ? "gram_balance_nano" : "balance";
      const deb = await client.query(
        `UPDATE users SET ${col} = ${col} - $1 WHERE telegram_id = $2 AND ${col} >= $1 RETURNING balance, gram_balance_nano`,
        [parsed.bet.toString(), uid]
      );
      if (!deb.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }

      const crashPoint = generateCrashPoint();
      const ins = await client.query(
        `INSERT INTO game_rounds (telegram_id, game, currency, bet_amount, status, state_json, created_at)
         VALUES ($1, 'rocket', $2, $3, 'active', $4, $5) RETURNING id`,
        [uid, parsed.isGram ? "gram" : "pyro", parsed.bet.toString(), JSON.stringify({ crashPoint }), Math.floor(Date.now() / 1000)]
      );
      await client.query("COMMIT");
      res.json({
        roundId: Number(ins.rows[0].id),
        pyroBalance: Number(deb.rows[0].balance || 0),
        gramBalance: nanoToGramNum(deb.rows[0].gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/games/rocket/cashout", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const roundId = Number((req.body as { roundId?: number })?.roundId);
    const targetMultRaw = Number((req.body as { targetMult?: number })?.targetMult);
    if (!Number.isFinite(roundId) || !Number.isFinite(targetMultRaw) || targetMultRaw < 1.01 || targetMultRaw > 100) {
      return res.status(400).json({ error: "معامل السحب غير صالح" });
    }
    const targetMult = Math.floor(targetMultRaw * 100) / 100;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rRes = await client.query(
        "SELECT * FROM game_rounds WHERE id = $1 AND telegram_id = $2 AND game = 'rocket' AND status = 'active' FOR UPDATE",
        [roundId, uid]
      );
      const r = rRes.rows[0];
      if (!r) { await client.query("ROLLBACK"); return res.status(404).json({ error: "لا توجد جولة نشطة" }); }

      const isGram = r.currency === "gram";
      const bet = BigInt(r.bet_amount);
      const st = JSON.parse(r.state_json || "{}");
      const crashPoint = Number(st.crashPoint || 1);
      const now = Math.floor(Date.now() / 1000);

      let won = false;
      let payout = BigInt(0);
      if (targetMult <= crashPoint) {
        won = true;
        payout = calcPayout(bet, targetMult, isGram);
        const col = isGram ? "gram_balance_nano" : "balance";
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [payout.toString(), uid]);
      }

      await client.query(
        "UPDATE game_rounds SET status = $1, payout_amount = $2, multiplier = $3, finished_at = $4 WHERE id = $5",
        [won ? "won" : "lost", payout.toString(), won ? targetMult : crashPoint, now, roundId]
      );
      const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
      await client.query("COMMIT");

      res.json({
        won,
        crashPoint,
        cashoutMult: targetMult,
        payout: isGram ? nanoToGramNum(payout) : Number(payout),
        pyroBalance: Number(uRes.rows[0]?.balance || 0),
        gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  // 2) الألغام (Mines 5x5)
  app.post("/api/games/mines/start", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { currency, amount, minesCount } = req.body as { currency?: string; amount?: number; minesCount?: number };
    const parsed = parseBet(String(currency || ""), amount);
    const mCount = Math.floor(Number(minesCount));
    if (!parsed) return res.status(400).json({ error: "قيمة الرهان أو العملة غير صالحة" });
    if (!Number.isInteger(mCount) || mCount < 1 || mCount > 15) {
      return res.status(400).json({ error: "عدد الألغام يجب أن يكون بين 1 و 15" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ban = await client.query("SELECT COALESCE(is_banned, 0) AS b FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      if (ban.rows[0]?.b) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور" }); }

      const active = await client.query("SELECT id FROM game_rounds WHERE telegram_id = $1 AND game = 'mines' AND status = 'active' LIMIT 1", [uid]);
      if (active.rowCount && active.rowCount > 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "لديك جولة ألغام نشطة بالفعل" });
      }

      const col = parsed.isGram ? "gram_balance_nano" : "balance";
      const deb = await client.query(
        `UPDATE users SET ${col} = ${col} - $1 WHERE telegram_id = $2 AND ${col} >= $1 RETURNING balance, gram_balance_nano`,
        [parsed.bet.toString(), uid]
      );
      if (!deb.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }

      const mines = generateMines(mCount);
      const ins = await client.query(
        `INSERT INTO game_rounds (telegram_id, game, currency, bet_amount, status, state_json, created_at)
         VALUES ($1, 'mines', $2, $3, 'active', $4, $5) RETURNING id`,
        [uid, parsed.isGram ? "gram" : "pyro", parsed.bet.toString(), JSON.stringify({ minesCount: mCount, mines, revealed: [] }), Math.floor(Date.now() / 1000)]
      );
      await client.query("COMMIT");
      res.json({
        roundId: Number(ins.rows[0].id),
        minesCount: mCount,
        revealed: [],
        multiplier: 1,
        pyroBalance: Number(deb.rows[0].balance || 0),
        gramBalance: nanoToGramNum(deb.rows[0].gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/games/mines/pick", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const roundId = Number((req.body as { roundId?: number })?.roundId);
    const index = Math.floor(Number((req.body as { index?: number })?.index));
    if (!Number.isInteger(index) || index < 0 || index > 24) {
      return res.status(400).json({ error: "خانة غير صالحة" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rRes = await client.query(
        "SELECT * FROM game_rounds WHERE id = $1 AND telegram_id = $2 AND game = 'mines' AND status = 'active' FOR UPDATE",
        [roundId, uid]
      );
      const r = rRes.rows[0];
      if (!r) { await client.query("ROLLBACK"); return res.status(404).json({ error: "لا توجد جولة نشطة" }); }

      const isGram = r.currency === "gram";
      const bet = BigInt(r.bet_amount);
      const st = JSON.parse(r.state_json || "{}");
      const mines: number[] = Array.isArray(st.mines) ? st.mines : [];
      const revealed: number[] = Array.isArray(st.revealed) ? st.revealed : [];
      const minesCount = Number(st.minesCount || mines.length || 3);

      if (revealed.includes(index)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "تم فتح هذه الخانة مسبقاً" });
      }

      const now = Math.floor(Date.now() / 1000);
      if (mines.includes(index)) {
        await client.query(
          "UPDATE game_rounds SET status = 'lost', payout_amount = 0, multiplier = 0, finished_at = $1 WHERE id = $2",
          [now, roundId]
        );
        const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
        await client.query("COMMIT");
        return res.json({
          hitMine: true,
          status: "lost",
          index,
          mines,
          revealed,
          pyroBalance: Number(uRes.rows[0]?.balance || 0),
          gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
        });
      }

      revealed.push(index);
      const mult = calcMinesMultiplier(minesCount, revealed.length);
      const potential = calcPayout(bet, mult, isGram);
      const allSafeOpened = revealed.length >= 25 - minesCount;

      if (allSafeOpened) {
        const col = isGram ? "gram_balance_nano" : "balance";
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [potential.toString(), uid]);
        await client.query(
          "UPDATE game_rounds SET status = 'won', payout_amount = $1, multiplier = $2, state_json = $3, finished_at = $4 WHERE id = $5",
          [potential.toString(), mult, JSON.stringify({ minesCount, mines, revealed }), now, roundId]
        );
        const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
        await client.query("COMMIT");
        return res.json({
          hitMine: false,
          status: "won",
          index,
          mines,
          revealed,
          multiplier: mult,
          payout: isGram ? nanoToGramNum(potential) : Number(potential),
          pyroBalance: Number(uRes.rows[0]?.balance || 0),
          gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
        });
      }

      await client.query("UPDATE game_rounds SET state_json = $1 WHERE id = $2", [JSON.stringify({ minesCount, mines, revealed }), roundId]);
      await client.query("COMMIT");
      res.json({
        hitMine: false,
        status: "active",
        index,
        revealed,
        multiplier: mult,
        potentialPayout: isGram ? nanoToGramNum(potential) : Number(potential),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/games/mines/cashout", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const roundId = Number((req.body as { roundId?: number })?.roundId);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rRes = await client.query(
        "SELECT * FROM game_rounds WHERE id = $1 AND telegram_id = $2 AND game = 'mines' AND status = 'active' FOR UPDATE",
        [roundId, uid]
      );
      const r = rRes.rows[0];
      if (!r) { await client.query("ROLLBACK"); return res.status(404).json({ error: "لا توجد جولة نشطة" }); }

      const st = JSON.parse(r.state_json || "{}");
      const revealed: number[] = Array.isArray(st.revealed) ? st.revealed : [];
      const mines: number[] = Array.isArray(st.mines) ? st.mines : [];
      const minesCount = Number(st.minesCount || mines.length || 3);
      if (revealed.length < 1) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "افتح خانة واحدة على الأقل قبل السحب" });
      }

      const isGram = r.currency === "gram";
      const bet = BigInt(r.bet_amount);
      const mult = calcMinesMultiplier(minesCount, revealed.length);
      const payout = calcPayout(bet, mult, isGram);
      const col = isGram ? "gram_balance_nano" : "balance";

      await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [payout.toString(), uid]);
      await client.query(
        "UPDATE game_rounds SET status = 'won', payout_amount = $1, multiplier = $2, finished_at = $3 WHERE id = $4",
        [payout.toString(), mult, Math.floor(Date.now() / 1000), roundId]
      );
      const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
      await client.query("COMMIT");

      res.json({
        status: "won",
        mines,
        revealed,
        multiplier: mult,
        payout: isGram ? nanoToGramNum(payout) : Number(payout),
        pyroBalance: Number(uRes.rows[0]?.balance || 0),
        gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  // 3) حجر ورقة مقص PvP (1v1 — عمولة 5%)
  app.post("/api/games/pvp/create", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { currency, amount, move } = req.body as { currency?: string; amount?: number; move?: string };
    const parsed = parseBet(String(currency || ""), amount);
    if (!parsed) return res.status(400).json({ error: "قيمة الرهان أو العملة غير صالحة" });
    if (!isValidRpsMove(move)) return res.status(400).json({ error: "اختر حجر أو ورقة أو مقص" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ban = await client.query("SELECT COALESCE(is_banned, 0) AS b FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      if (ban.rows[0]?.b) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور" }); }

      const col = parsed.isGram ? "gram_balance_nano" : "balance";
      const deb = await client.query(
        `UPDATE users SET ${col} = ${col} - $1 WHERE telegram_id = $2 AND ${col} >= $1 RETURNING balance, gram_balance_nano`,
        [parsed.bet.toString(), uid]
      );
      if (!deb.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }

      const ins = await client.query(
        `INSERT INTO pvp_rooms (game, currency, bet_amount, creator_id, creator_move, status, created_at)
         VALUES ('rps', $1, $2, $3, $4, 'open', $5) RETURNING id`,
        [parsed.isGram ? "gram" : "pyro", parsed.bet.toString(), uid, move, Math.floor(Date.now() / 1000)]
      );
      await client.query("COMMIT");
      res.json({
        roomId: Number(ins.rows[0].id),
        pyroBalance: Number(deb.rows[0].balance || 0),
        gramBalance: nanoToGramNum(deb.rows[0].gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/games/pvp/cancel", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const roomId = Number((req.body as { roomId?: number })?.roomId);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rRes = await client.query(
        "UPDATE pvp_rooms SET status = 'cancelled', finished_at = $1 WHERE id = $2 AND creator_id = $3 AND status = 'open' RETURNING currency, bet_amount",
        [Math.floor(Date.now() / 1000), roomId, uid]
      );
      if (!rRes.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "الغرفة غير متاحة للإلغاء" }); }
      const r = rRes.rows[0];
      const col = r.currency === "gram" ? "gram_balance_nano" : "balance";
      const upd = await client.query(
        `UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2 RETURNING balance, gram_balance_nano`,
        [String(r.bet_amount), uid]
      );
      await client.query("COMMIT");
      res.json({
        cancelled: true,
        pyroBalance: Number(upd.rows[0]?.balance || 0),
        gramBalance: nanoToGramNum(upd.rows[0]?.gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/games/pvp/join", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { roomId, move } = req.body as { roomId?: number; move?: string };
    if (!isValidRpsMove(move)) return res.status(400).json({ error: "اختر حجر أو ورقة أو مقص" });

    const client = await pool.connect();
    let notifyCreatorId = 0, notifyText = "";
    try {
      await client.query("BEGIN");
      const ban = await client.query("SELECT COALESCE(is_banned, 0) AS b FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      if (ban.rows[0]?.b) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور" }); }

      const roomRes = await client.query("SELECT * FROM pvp_rooms WHERE id = $1 AND status = 'open' FOR UPDATE", [Number(roomId)]);
      const room = roomRes.rows[0];
      if (!room) { await client.query("ROLLBACK"); return res.status(404).json({ error: "الغرفة لم تعد متاحة" }); }
      if (Number(room.creator_id) === uid) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "لا يمكنك اللعب ضد نفسك" });
      }

      const isGram = room.currency === "gram";
      const bet = BigInt(room.bet_amount);
      const col = isGram ? "gram_balance_nano" : "balance";
      const deb = await client.query(
        `UPDATE users SET ${col} = ${col} - $1 WHERE telegram_id = $2 AND ${col} >= $1`,
        [bet.toString(), uid]
      );
      if (!deb.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }

      const creatorId = Number(room.creator_id);
      const creatorMove = String(room.creator_move);
      const outcome = rpsOutcome(creatorMove, move);
      const now = Math.floor(Date.now() / 1000);
      let winnerId: number | null = null;
      let fee = BigInt(0);
      let payout = BigInt(0);

      if (outcome === "draw") {
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [bet.toString(), creatorId]);
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [bet.toString(), uid]);
        await client.query(
          "INSERT INTO game_rounds (telegram_id, game, currency, bet_amount, payout_amount, fee_amount, multiplier, status, created_at, finished_at) VALUES ($1,'rps',$2,$3,$3,0,1,'draw',$4,$4), ($5,'rps',$2,$3,$3,0,1,'draw',$4,$4)",
          [creatorId, room.currency, bet.toString(), now, uid]
        );
      } else {
        winnerId = outcome === "a" ? creatorId : uid;
        const loserId = outcome === "a" ? uid : creatorId;
        const pot = bet * BigInt(2);
        fee = (pot * BigInt(PVP_FEE_PCT)) / BigInt(100);
        payout = pot - fee;
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [payout.toString(), winnerId]);
        await client.query(
          "INSERT INTO game_rounds (telegram_id, game, currency, bet_amount, payout_amount, fee_amount, multiplier, status, created_at, finished_at) VALUES ($1,'rps',$2,$3,$4,$5,1.9,'won',$6,$6), ($7,'rps',$2,$3,0,0,0,'lost',$6,$6)",
          [winnerId, room.currency, bet.toString(), payout.toString(), fee.toString(), now, loserId]
        );
      }

      await client.query(
        "UPDATE pvp_rooms SET opponent_id = $1, opponent_move = $2, winner_id = $3, fee_amount = $4, status = 'finished', finished_at = $5 WHERE id = $6",
        [uid, move, winnerId, fee.toString(), now, room.id]
      );
      const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
      await client.query("COMMIT");

      const sym = isGram ? "GRAM" : config.tokenSymbol;
      const moveIcon = (m: string) => (m === "rock" ? "🪨" : m === "paper" ? "📄" : "✂️");
      notifyCreatorId = creatorId;
      if (outcome === "draw") {
        notifyText = `🤝 <b>تعادل في تحدي حجر ورقة مقص #${room.id}</b>\nاختيارك ${moveIcon(creatorMove)} مقابل ${moveIcon(move)} — تمت إعادة رهانك (${isGram ? nanoToGramNum(bet) : bet.toString()} ${sym}).`;
      } else if (outcome === "a") {
        notifyText = `🏆 <b>فزت في تحدي حجر ورقة مقص #${room.id}!</b>\nاختيارك ${moveIcon(creatorMove)} هزم ${moveIcon(move)}.\n💰 الربح الصافي: <b>${isGram ? nanoToGramNum(payout) : payout.toString()} ${sym}</b>`;
      } else {
        notifyText = `😔 <b>خسرت في تحدي حجر ورقة مقص #${room.id}</b>\nاختيارك ${moveIcon(creatorMove)} مقابل ${moveIcon(move)}.`;
      }
      if (notifyCreatorId) sendTgMsg(notifyCreatorId, notifyText);

      res.json({
        roomId: Number(room.id),
        result: outcome === "draw" ? "draw" : winnerId === uid ? "win" : "lose",
        yourMove: move,
        opponentMove: creatorMove,
        payout: outcome === "draw" ? (isGram ? nanoToGramNum(bet) : Number(bet)) : winnerId === uid ? (isGram ? nanoToGramNum(payout) : Number(payout)) : 0,
        fee: isGram ? nanoToGramNum(fee) : Number(fee),
        pyroBalance: Number(uRes.rows[0]?.balance || 0),
        gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  // 4) رمي العملة (Coinflip — هامش ربح 5% / مضاعف 1.90x)
  app.post("/api/games/coinflip/play", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { currency, amount, side } = req.body as { currency?: string; amount?: number; side?: string };
    const parsed = parseBet(String(currency || ""), amount);
    if (!parsed) return res.status(400).json({ error: "قيمة الرهان أو العملة غير صالحة" });
    if (side !== "heads" && side !== "tails") return res.status(400).json({ error: "اختر صورة أو كتابة" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ban = await client.query("SELECT COALESCE(is_banned, 0) AS b FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      if (ban.rows[0]?.b) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور" }); }

      const col = parsed.isGram ? "gram_balance_nano" : "balance";
      const deb = await client.query(
        `UPDATE users SET ${col} = ${col} - $1 WHERE telegram_id = $2 AND ${col} >= $1 RETURNING balance, gram_balance_nano`,
        [parsed.bet.toString(), uid]
      );
      if (!deb.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }

      const result = crypto.randomInt(0, 2) === 0 ? "heads" : "tails";
      const won = result === side;
      const mult = won ? 1.9 : 0;
      const payout = won ? calcPayout(parsed.bet, 1.9, parsed.isGram) : BigInt(0);

      if (won) {
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [payout.toString(), uid]);
      }

      const now = Math.floor(Date.now() / 1000);
      await client.query(
        `INSERT INTO game_rounds (telegram_id, game, currency, bet_amount, payout_amount, multiplier, status, state_json, created_at, finished_at)
         VALUES ($1, 'coinflip', $2, $3, $4, $5, $6, $7, $8, $8)`,
        [uid, parsed.isGram ? "gram" : "pyro", parsed.bet.toString(), payout.toString(), mult, won ? "won" : "lost", JSON.stringify({ choice: side, result }), now]
      );

      const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
      await client.query("COMMIT");

      res.json({
        won,
        choice: side,
        result,
        multiplier: mult,
        payout: parsed.isGram ? nanoToGramNum(payout) : Number(payout),
        pyroBalance: Number(uRes.rows[0]?.balance || 0),
        gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  // 5) بلينكو (Plinko 8 صفوف — RTP ≈ 95% / هامش ربح ≈ 5%)
  app.post("/api/games/plinko/play", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { currency, amount, risk } = req.body as { currency?: string; amount?: number; risk?: string };
    const parsed = parseBet(String(currency || ""), amount);
    if (!parsed) return res.status(400).json({ error: "قيمة الرهان أو العملة غير صالحة" });
    const rKey: "low" | "medium" | "high" = risk === "high" ? "high" : risk === "low" ? "low" : "medium";

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ban = await client.query("SELECT COALESCE(is_banned, 0) AS b FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      if (ban.rows[0]?.b) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور" }); }

      const col = parsed.isGram ? "gram_balance_nano" : "balance";
      const deb = await client.query(
        `UPDATE users SET ${col} = ${col} - $1 WHERE telegram_id = $2 AND ${col} >= $1 RETURNING balance, gram_balance_nano`,
        [parsed.bet.toString(), uid]
      );
      if (!deb.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }

      const path: number[] = [];
      let bucket = 0;
      for (let i = 0; i < 8; i++) {
        const dir = crypto.randomInt(0, 2);
        path.push(dir);
        bucket += dir;
      }
      const mults = PLINKO_MULTS[rKey];
      const mult = mults[bucket];
      const payout = calcPayout(parsed.bet, mult, parsed.isGram);
      if (payout > BigInt(0)) {
        await client.query(`UPDATE users SET ${col} = ${col} + $1 WHERE telegram_id = $2`, [payout.toString(), uid]);
      }

      const now = Math.floor(Date.now() / 1000);
      await client.query(
        `INSERT INTO game_rounds (telegram_id, game, currency, bet_amount, payout_amount, multiplier, status, state_json, created_at, finished_at)
         VALUES ($1, 'plinko', $2, $3, $4, $5, $6, $7, $8, $8)`,
        [uid, parsed.isGram ? "gram" : "pyro", parsed.bet.toString(), payout.toString(), mult, payout >= parsed.bet ? "won" : "lost", JSON.stringify({ risk: rKey, path, bucket }), now]
      );

      const uRes = await client.query("SELECT balance, gram_balance_nano FROM users WHERE telegram_id = $1", [uid]);
      await client.query("COMMIT");

      res.json({
        risk: rKey,
        path,
        bucket,
        multiplier: mult,
        payout: parsed.isGram ? nanoToGramNum(payout) : Number(payout),
        mults,
        pyroBalance: Number(uRes.rows[0]?.balance || 0),
        gramBalance: nanoToGramNum(uRes.rows[0]?.gram_balance_nano || 0),
      });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/promo/check", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    if (!checkPromoRate(uid)) {
      return res.status(429).json({ error: "انتظر لحظة قبل المحاولة مجدداً" });
    }
    const code = String((req.body as { code?: string })?.code || "").trim().toUpperCase();
    if (!code || !/^[A-Z0-9_-]{3,24}$/.test(code)) {
      return res.status(400).json({ error: "صيغة الكود غير صالحة" });
    }
    const map = await getPromoMap();
    const promo = map.get(code);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!promo || !promo.is_active) {
      return res.status(404).json({ error: "الكود غير موجود أو تم إيقافه" });
    }
    if (promo.expires_at && promo.expires_at <= nowSec) {
      return res.status(400).json({ error: "انتهت صلاحية هذا الكود" });
    }
    if (promo.used_count >= promo.max_uses) {
      return res.status(400).json({ error: "نفدت جميع استخدامات هذا الكود" });
    }
    const used = await queryOne("SELECT 1 FROM promo_redemptions WHERE telegram_id = $1 AND code = $2", [uid, code]);
    if (used) {
      return res.status(400).json({ error: "لقد استخدمت هذا الكود مسبقاً" });
    }
    res.json({
      valid: true,
      code: promo.code,
      rewardType: promo.reward_type,
      rewardAmount: promo.reward_amount,
      requireAd: Boolean(promo.require_ad),
      remaining: Math.max(0, promo.max_uses - promo.used_count),
    });
  }));

  app.post("/api/promo/claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    if (!checkPromoRate(uid)) {
      return res.status(429).json({ error: "انتظر لحظة قبل المحاولة مجدداً" });
    }
    const code = String((req.body as { code?: string })?.code || "").trim().toUpperCase();
    if (!code || !/^[A-Z0-9_-]{3,24}$/.test(code)) {
      return res.status(400).json({ error: "صيغة الكود غير صالحة" });
    }
    const banRow = await queryOne<{ is_banned: number }>("SELECT COALESCE(is_banned, 0) AS is_banned FROM users WHERE telegram_id = $1", [uid]);
    if (banRow?.is_banned) return res.status(403).json({ error: "حسابك محظور" });

    const nowSec = Math.floor(Date.now() / 1000);
    const row = await queryOne<{
      code: string | null;
      reward_type: string | null;
      reward_amount: number | null;
      used_count: number | null;
      max_uses: number | null;
      balance: number | null;
      spin_tickets: number | null;
    }>(
      `WITH valid_p AS (
         SELECT code, reward_type, reward_amount, max_uses, used_count
         FROM promo_codes
         WHERE code = $2
           AND is_active = 1
           AND (expires_at IS NULL OR expires_at > $3)
           AND used_count < max_uses
         FOR UPDATE
       ),
       ins AS (
         INSERT INTO promo_redemptions (telegram_id, code, reward_type, reward_amount, redeemed_at)
         SELECT $1, code, reward_type, reward_amount, $3
         FROM valid_p
         ON CONFLICT (telegram_id, code) DO NOTHING
         RETURNING code, reward_type, reward_amount
       ),
       upd_p AS (
         UPDATE promo_codes
         SET used_count = used_count + 1
         WHERE code = (SELECT code FROM ins)
           AND used_count < max_uses
         RETURNING used_count, max_uses
       ),
       upd_u AS (
         UPDATE users
         SET
           balance = CASE WHEN (SELECT reward_type FROM ins) = 'pyro' THEN balance + (SELECT reward_amount FROM ins) ELSE balance END,
           spin_tickets = CASE WHEN (SELECT reward_type FROM ins) = 'spins' THEN COALESCE(spin_tickets, 0) + (SELECT reward_amount FROM ins) ELSE spin_tickets END
         WHERE telegram_id = $1 AND EXISTS (SELECT 1 FROM upd_p)
         RETURNING balance, spin_tickets
       )
       SELECT
         (SELECT code FROM ins) AS code,
         (SELECT reward_type FROM ins) AS reward_type,
         (SELECT reward_amount FROM ins) AS reward_amount,
         (SELECT used_count FROM upd_p) AS used_count,
         (SELECT max_uses FROM upd_p) AS max_uses,
         (SELECT balance FROM upd_u) AS balance,
         (SELECT spin_tickets FROM upd_u) AS spin_tickets`,
      [uid, code, nowSec]
    );

    if (!row || !row.code || row.balance === null) {
      clearPromoCache();
      return res.status(400).json({ error: "تعذّر تفعيل الكود (ربما استُخدم مسبقاً أو انتهى)" });
    }
    if (Number(row.used_count) >= Number(row.max_uses)) {
      clearPromoCache();
    } else if (promoCache?.map.has(code)) {
      promoCache.map.get(code)!.used_count = Number(row.used_count);
    }

    res.json({
      claimed: true,
      code: row.code,
      rewardType: row.reward_type,
      rewardAmount: Number(row.reward_amount || 0),
      balance: Number(row.balance || 0),
      spinTickets: Number(row.spin_tickets || 0),
    });
  }));

  app.post("/api/ads/streak-claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const tier = Number((req.body as { tier?: number })?.tier);
    if (tier !== 3 && tier !== 7) {
      return res.status(400).json({ error: "Invalid streak tier" });
    }
    const today = new Date().toISOString().slice(0, 10);
    const col = tier === 3 ? "ad_streak_3_day" : "ad_streak_7_day";
    const row = await queryOne<{ ads_today: number; balance: number | null; spin_tickets: number | null }>(
      `WITH cnt AS (
         SELECT COUNT(*)::int AS total
         FROM user_tasks
         WHERE telegram_id = $1 AND day_key = $2 AND task_id LIKE 'ad_%'
       ),
       upd AS (
         UPDATE users
         SET
           ${col} = $2,
           balance = CASE WHEN $3 = 3 THEN balance + $4 ELSE balance END,
           spin_tickets = CASE WHEN $3 = 7 THEN COALESCE(spin_tickets, 0) + $5 ELSE spin_tickets END
         WHERE telegram_id = $1
           AND (SELECT total FROM cnt) >= $3
           AND (${col} IS NULL OR ${col} <> $2)
         RETURNING balance, spin_tickets
       )
       SELECT (SELECT total FROM cnt) AS ads_today, (SELECT balance FROM upd) AS balance, (SELECT spin_tickets FROM upd) AS spin_tickets`,
      [uid, today, tier, AD_STREAK_3_BONUS, AD_STREAK_7_SPINS]
    );
    if (!row || row.ads_today < tier) {
      return res.status(400).json({ error: `شاهد ${tier} إعلانات أولاً اليوم` });
    }
    if (row.balance === null) {
      return res.status(400).json({ error: "تم استلام هذه المكافأة اليوم مسبقاً" });
    }
    res.json({
      claimed: true,
      tier,
      rewardPyro: tier === 3 ? AD_STREAK_3_BONUS : 0,
      rewardSpins: tier === 7 ? AD_STREAK_7_SPINS : 0,
      balance: Number(row.balance || 0),
      spinTickets: Number(row.spin_tickets || 0),
    });
  }));

  app.post("/api/checkin/double", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const row = await queryOne<{ reward: number; balance: number }>(
      `WITH eligible AS (
         SELECT telegram_id, LEAST(7, GREATEST(1, COALESCE(checkin_streak, 1))) AS day_num
         FROM users
         WHERE telegram_id = $1
           AND last_checkin_day = $2
           AND (checkin_2x_day IS NULL OR checkin_2x_day <> $2)
       ),
       upd AS (
         UPDATE users u
         SET
           checkin_2x_day = $2,
           balance = u.balance + (($3::int[])[e.day_num])
         FROM eligible e
         WHERE u.telegram_id = e.telegram_id
         RETURNING ($3::int[])[e.day_num] AS reward, u.balance
       )
       SELECT reward, balance FROM upd`,
      [uid, today, STREAK_REWARDS]
    );
    if (!row) {
      return res.status(400).json({ error: "استلم تسجيل الدخول اليومي أولاً (أو تمت المضاعفة اليوم)" });
    }
    res.json({ claimed: true, reward: Number(row.reward), balance: Number(row.balance) });
  }));

  app.post("/api/shop/start", wrap(async (req, res) => {
    const receiver = (process.env.RECEIVER_WALLET || "").trim();
    if (!receiver) return res.status(500).json({ error: "RECEIVER_WALLET is not configured on server" });
    const uid = req.telegramUser!.id;
    const { packId } = req.body as { packId?: string };
    const shopPack = SHOP_PACKS.find((p) => p.id === packId) || OFFER_PACKS.find((o) => o.id === packId);
    const spinPack = !shopPack ? SPIN_PACKS.find((s) => s.id === packId) : undefined;
    if (!shopPack && !spinPack) return res.status(404).json({ error: "Package not found" });

    if (shopPack?.id === "o_double") {
      const used = await queryOne("SELECT id FROM shop_orders WHERE telegram_id = $1 AND pack_id = 'o_double' AND status = 'paid' LIMIT 1", [uid]);
      if (used) return res.status(400).json({ error: "لقد استفدت من عرض ضعف الكمية مسبقاً" });
    }
    if (shopPack?.id === "o_rare") {
      const soldRow = await queryOne<{ total: number }>("SELECT COUNT(*)::int AS total FROM shop_orders WHERE pack_id = 'o_rare' AND status = 'paid'");
      if ((soldRow?.total ?? 0) >= RARE_OFFER_LIMIT) {
        return res.status(400).json({ error: "عذراً، نفدت كمية عرض الندرة (20/20)" });
      }
    }
    if (shopPack?.id === "o_vip5") {
      const [used, meta, soldRow] = await Promise.all([
        queryOne("SELECT id FROM shop_orders WHERE telegram_id = $1 AND pack_id = 'o_vip5' AND status = 'paid' LIMIT 1", [uid]),
        getSharedMeta(),
        queryOne<{ total: number }>("SELECT COUNT(*)::int AS total FROM shop_orders WHERE pack_id = 'o_vip5' AND status = 'paid'"),
      ]);
      if (used) return res.status(400).json({ error: "لقد استفدت من عرض الـ 24 ساعة مسبقاً" });
      if (Math.floor(Date.now() / 1000) >= meta.vip5ExpiresAt) {
        return res.status(400).json({ error: "عذراً، انتهى وقت عرض الـ 24 ساعة" });
      }
      if ((soldRow?.total ?? 0) >= VIP5_OFFER_LIMIT) {
        return res.status(400).json({ error: "عذراً، نفدت المقاعد الـ 5 لهذا العرض (5/5)" });
      }
    }

    const pack = shopPack || spinPack!;
    const amountVal = shopPack ? shopPack.pyro : spinPack!.tickets;
    const now = Math.floor(Date.now() / 1000);
    const rand = crypto.randomBytes(3).toString("hex");
    const memo = `shop_${pack.id}_${uid}_${now}_${rand}`;
    const row = await queryOne<{ id: number }>(
      "INSERT INTO shop_orders (telegram_id, pack_id, ton_amount, pyro_amount, memo, status, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6) RETURNING id",
      [uid, pack.id, pack.nano, amountVal, memo, now]
    );
    const payload = beginCell().storeUint(0, 32).storeStringTail(memo).endCell().toBoc().toString("base64");
    res.json({ orderId: Number(row?.id), receiver, amount: pack.nano, payload, memo, pack });
  }));

  app.post("/api/shop/check", wrap(async (req, res) => {
    const receiver = (process.env.RECEIVER_WALLET || "").trim();
    if (!receiver) return res.status(500).json({ error: "RECEIVER_WALLET is not configured on server" });
    const uid = req.telegramUser!.id;
    const orderId = Number((req.body as { orderId?: number })?.orderId);
    const order = await queryOne<any>(
      orderId
        ? "SELECT * FROM shop_orders WHERE id = $1 AND telegram_id = $2"
        : "SELECT * FROM shop_orders WHERE telegram_id = $1 AND status = 'pending' ORDER BY id DESC LIMIT 1",
      orderId ? [orderId, uid] : [uid]
    );
    if (!order) return res.status(404).json({ error: "Order not found" });
    const isSpinOrder = SPIN_PACKS.some((s) => s.id === order.pack_id);
    const offerMeta = OFFER_PACKS.find((o) => o.id === order.pack_id);
    const bonusSpins = Number((offerMeta as any)?.spins || 0);
    if (order.status === "paid") {
      return res.json(
        isSpinOrder
          ? { paid: true, already: true, tickets: Number(order.pyro_amount) }
          : { paid: true, already: true, pyro: Number(order.pyro_amount), spins: bonusSpins }
      );
    }

    const headers: Record<string, string> = {};
    if (process.env.TONCENTER_API_KEY) headers["X-API-Key"] = process.env.TONCENTER_API_KEY;
    const resp = await fetch(`https://toncenter.com/api/v2/getTransactions?address=${encodeURIComponent(receiver)}&limit=30`, { headers });
    const data = (await resp.json()) as { ok: boolean; result?: any[] };
    if (!data.ok || !Array.isArray(data.result)) return res.json({ paid: false, pending: true });

    for (const tx of data.result) {
      const val = Number(tx?.in_msg?.value || 0), msg = String(tx?.in_msg?.message || "").trim(), txHash = String(tx?.transaction_id?.hash || "");
      if (val >= Number(order.ton_amount) && msg === order.memo && txHash) {
        const client = await pool.connect();
        let credited = false;
        let finalAmount = Number(order.pyro_amount);
        let refId: number | null = null;
        let refComm = 0;
        let buyerName = "صديقك";
        try {
          await client.query("BEGIN");
          const used = await client.query("SELECT id FROM shop_orders WHERE tx_hash = $1", [txHash]);
          if (used.rowCount && used.rowCount > 0) { await client.query("ROLLBACK"); continue; }
          if (order.pack_id === "o_box") {
            finalAmount = rollMysteryBox();
          }
          const upd = await client.query(
            "UPDATE shop_orders SET status = 'paid', tx_hash = $1, paid_at = $2, pyro_amount = $3 WHERE id = $4 AND status = 'pending'",
            [txHash, Math.floor(Date.now() / 1000), finalAmount, order.id]
          );
          if (upd.rowCount && upd.rowCount > 0) {
            if (isSpinOrder) {
              await client.query(
                "UPDATE users SET spin_tickets = COALESCE(spin_tickets, 0) + $1 WHERE telegram_id = $2",
                [finalAmount, uid]
              );
            } else {
              const uUpd = await client.query(
                "UPDATE users SET balance = balance + $1, spin_tickets = COALESCE(spin_tickets, 0) + $2 WHERE telegram_id = $3 RETURNING referrer_id, first_name",
                [finalAmount, bonusSpins, uid]
              );
              const buyer = uUpd.rows[0];
              if (buyer?.referrer_id && finalAmount > 0) {
                refComm = Math.floor(finalAmount * 0.1);
                if (refComm > 0) {
                  await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [refComm, Number(buyer.referrer_id)]);
                  refId = Number(buyer.referrer_id);
                  buyerName = buyer.first_name || "صديقك";
                }
              }
            }
            credited = true;
          }
          await client.query("COMMIT");
        } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }

        if (credited) {
          if (order.pack_id === "o_rare" || order.pack_id === "o_vip5") sharedMetaCache = null;
          const adminId = (process.env.ADMIN_TELEGRAM_ID || "").trim();
          const tonVal = Number(order.ton_amount) / 1e9;
          if (isSpinOrder) {
            if (adminId) sendTgMsg(adminId, `🎡 <b>شراء لفات عجلة الحظ!</b> (${escapeHtml(order.pack_id)})\n👤 ID: <code>${uid}</code>\n💎 دفع: <b>${tonVal} GRAM</b>\n🎟️ حصل على: <b>${finalAmount} لفة</b>`);
            return res.json({ paid: true, tickets: finalAmount });
          }
          const spinNote = bonusSpins > 0 ? `\n🎡 لفات إضافية: <b>+${bonusSpins} لفة</b>` : "";
          const pyroNote = finalAmount > 0 ? `\n🪙 حصل على: <b>${finalAmount.toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b>` : "";
          if (adminId) sendTgMsg(adminId, `🛒 <b>عملية شراء جديدة!</b> (${escapeHtml(order.pack_id)})\n👤 ID: <code>${uid}</code>\n💎 دفع: <b>${tonVal} GRAM</b>${pyroNote}${spinNote}`);
          if (refId && refComm > 0) {
            sendTgMsg(refId, `💸 <b>عمولة شراء صديق!</b>\nقام <b>${escapeHtml(buyerName)}</b> بالشراء من المتجر.\n🎁 حصلت على عمولة 10%: <b>+${refComm.toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b>!`);
          }
          return res.json({ paid: true, pyro: finalAmount, spins: bonusSpins });
        }
      }
    }
    res.json({ paid: false, pending: true });
  }));

  app.post("/api/wheel/ad-claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    const row = await queryOne<{ prev_total: number; inserted_id: string | null; spin_tickets: number | null }>(
      `WITH cnt AS (
         SELECT COUNT(*)::int AS total
         FROM user_tasks
         WHERE telegram_id = $1 AND day_key = $2 AND task_id LIKE 'wad_%'
       ),
       ins AS (
         INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key)
         SELECT $1, 'wad_' || (cnt.total + 1), $3, $2
         FROM cnt
         WHERE cnt.total < $4
         ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING
         RETURNING task_id
       ),
       upd AS (
         UPDATE users
         SET spin_tickets = COALESCE(spin_tickets, 0) + 1
         WHERE telegram_id = $1 AND EXISTS (SELECT 1 FROM ins)
         RETURNING spin_tickets
       )
       SELECT
         (SELECT total FROM cnt) AS prev_total,
         (SELECT task_id FROM ins) AS inserted_id,
         (SELECT spin_tickets FROM upd) AS spin_tickets`,
      [uid, today, nowSec, WHEEL_AD_DAILY_LIMIT]
    );
    if (!row || row.prev_total >= WHEEL_AD_DAILY_LIMIT) {
      return res.status(400).json({ error: "اكتمل الحد اليومي للفات الإعلانات (3/3)" });
    }
    if (!row.inserted_id) {
      return res.status(400).json({ error: "Already claimed" });
    }
    res.json({
      claimed: true,
      spinTickets: Number(row.spin_tickets || 0),
      wheelAdsToday: row.prev_total + 1,
    });
  }));

  app.post("/api/wheel/spin", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const sectorIndex = pickWheelIndex();
    const sector = WHEEL_SECTORS[sectorIndex];
    const nowSec = Math.floor(Date.now() / 1000);
    const row = await queryOne<{ spin_tickets: number; balance: number }>(
      `WITH upd AS (
         UPDATE users
         SET
           spin_tickets = CASE WHEN $3 = 'free_spin' THEN spin_tickets ELSE spin_tickets - 1 END,
           balance = CASE WHEN $3 = 'free_spin' THEN balance ELSE balance + $2 END
         WHERE telegram_id = $1 AND COALESCE(spin_tickets, 0) >= 1
         RETURNING spin_tickets, balance
       ),
       hist AS (
         INSERT INTO spin_history (telegram_id, prize_type, prize_value, label, created_at)
         SELECT $1, $3, $2, $4, $5
         FROM upd
       )
       SELECT spin_tickets, balance FROM upd`,
      [uid, sector.value, sector.type, sector.label, nowSec]
    );
    if (!row) {
      return res.status(400).json({ error: "لا توجد لديك لفات متاحة حالياً" });
    }

    res.json({
      sectorIndex,
      prizeType: sector.type,
      prizeValue: sector.value,
      label: sector.label,
      spinTickets: Number(row.spin_tickets),
      balance: Number(row.balance),
    });
  }));

  app.post("/api/withdraw", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const reqAmountRaw = Number((req.body as { amount?: number })?.amount);
    await dbReady;
    const client = await pool.connect();
    let createdId = 0, finalAmount = 0, wallet = "", userName = "مستخدم";
    let username: string | null = null;
    try {
      await client.query("BEGIN");
      const uRes = await client.query(
        "SELECT balance, is_verified, is_banned, ton_wallet, first_name, username FROM users WHERE telegram_id = $1 FOR UPDATE",
        [uid]
      );
      const u = uRes.rows[0];
      if (!u || u.is_banned) { await client.query("ROLLBACK"); return res.status(403).json({ error: "حسابك محظور من السحب" }); }
      if (!u.is_verified) { await client.query("ROLLBACK"); return res.status(403).json({ error: "السحب متاح للمحافظ الموثّقة فقط" }); }
      wallet = String(u.ton_wallet || "").trim();
      if (!wallet) { await client.query("ROLLBACK"); return res.status(400).json({ error: "يرجى ربط محفظة TON أولاً" }); }

      let parsedWallet: Address;
      try {
        parsedWallet = Address.parse(wallet);
      } catch {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "عنوان المحفظة غير صالح" });
      }
      const rawAddr = parsedWallet.toRawString();
      const ufAddr = parsedWallet.toString({ urlSafe: true, bounceable: false });

      const otherUsers = await client.query<{ ton_wallet: string }>(
        "SELECT ton_wallet FROM users WHERE telegram_id <> $1 AND ton_wallet IS NOT NULL AND ton_wallet <> ''",
        [uid]
      );
      const otherWithdraws = await client.query<{ wallet_address: string }>(
        "SELECT DISTINCT wallet_address FROM withdrawals WHERE telegram_id <> $1 AND wallet_address IS NOT NULL AND wallet_address <> ''",
        [uid]
      );
      const conflict =
        otherUsers.rows.some((r) => sameTonAddress(r.ton_wallet, rawAddr, ufAddr)) ||
        otherWithdraws.rows.some((r) => sameTonAddress(r.wallet_address, rawAddr, ufAddr));
      if (conflict) {
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "هذه المحفظة مرتبطة بحساب أو سحوبات أخرى ولا يمكن السحب إليها" });
      }

      const pendRes = await client.query("SELECT id FROM withdrawals WHERE telegram_id = $1 AND status = 'pending' LIMIT 1", [uid]);
      if (pendRes.rowCount && pendRes.rowCount > 0) { await client.query("ROLLBACK"); return res.status(400).json({ error: "لديك طلب سحب قيد المراجعة بالفعل" }); }
      const balance = Math.floor(Number(u.balance || 0));
      finalAmount = Number.isFinite(reqAmountRaw) && reqAmountRaw > 0 ? Math.floor(reqAmountRaw) : balance;
      if (finalAmount < MIN_WITHDRAW) { await client.query("ROLLBACK"); return res.status(400).json({ error: `الحد الأدنى للسحب هو ${MIN_WITHDRAW.toLocaleString()} ${config.tokenSymbol}` }); }
      if (finalAmount > balance) { await client.query("ROLLBACK"); return res.status(400).json({ error: "الرصيد غير كافٍ" }); }
      await client.query("UPDATE users SET balance = balance - $1 WHERE telegram_id = $2", [finalAmount, uid]);
      const ins = await client.query(
        "INSERT INTO withdrawals (telegram_id, wallet_address, amount, status, created_at) VALUES ($1, $2, $3, 'pending', $4) RETURNING id",
        [uid, ufAddr, finalAmount, Math.floor(Date.now() / 1000)]
      );
      createdId = Number(ins.rows[0].id);
      userName = u.first_name || "مستخدم";
      username = u.username || null;
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    await notifyAdminWithdraw({ id: createdId, uid, name: userName, username, wallet, amount: finalAmount });
    res.json({ requested: true, id: createdId, amount: finalAmount, status: "pending" });
  }));

  app.post("/api/checkin", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    await dbReady;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const uRes = await client.query("SELECT checkin_streak, last_checkin_day FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      const info = getCheckinInfo(uRes.rows[0]);
      if (info.claimedToday) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already claimed today" }); }
      const ins = await client.query(
        "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, 'streak_checkin', $2, $3) ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
        [uid, Math.floor(Date.now() / 1000), today]
      );
      if (ins.rowCount === 0) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already claimed today" }); }
      await client.query("UPDATE users SET balance = balance + $1, checkin_streak = $2, last_checkin_day = $3 WHERE telegram_id = $4", [info.nextReward, info.nextDay, today, uid]);
      await client.query("COMMIT");
      res.json({ claimed: true, day: info.nextDay, reward: info.nextReward });
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }));

  app.post("/api/ads/claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    const row = await queryOne<{ prev_total: number; inserted_id: string | null; balance: number | null }>(
      `WITH cnt AS (
         SELECT COUNT(*)::int AS total
         FROM user_tasks
         WHERE telegram_id = $1 AND day_key = $2 AND task_id LIKE 'ad_%'
       ),
       ins AS (
         INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key)
         SELECT $1, 'ad_' || (cnt.total + 1), $3, $2
         FROM cnt
         WHERE cnt.total < $4
         ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING
         RETURNING task_id
       ),
       upd AS (
         UPDATE users
         SET balance = balance + $5
         WHERE telegram_id = $1 AND EXISTS (SELECT 1 FROM ins)
         RETURNING balance
       )
       SELECT
         (SELECT total FROM cnt) AS prev_total,
         (SELECT task_id FROM ins) AS inserted_id,
         (SELECT balance FROM upd) AS balance`,
      [uid, today, nowSec, AD_DAILY_LIMIT, AD_REWARD]
    );
    if (!row || row.prev_total >= AD_DAILY_LIMIT) {
      return res.status(400).json({ error: "Daily ad limit reached" });
    }
    if (!row.inserted_id) {
      return res.status(400).json({ error: "Already claimed" });
    }
    res.json({
      claimed: true,
      reward: AD_REWARD,
      adsWatchedToday: row.prev_total + 1,
      balance: Number(row.balance || 0),
    });
  }));

  // إغلاق ثغرة الـ Milestones: تُحسب فقط الإحالات التي أكملت أول تعدين + القناة + المجموعة
  app.post("/api/referrals/milestone/:target", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const target = Number(req.params.target);
    const reward = REF_MILESTONES[target];
    if (!reward) return res.status(404).json({ error: "Milestone not found" });
    const qualifiedRow = await queryOne<{ total: number }>(
      "SELECT COUNT(*)::int AS total FROM users WHERE referrer_id = $1 AND COALESCE(ref_free_bonus_paid, 0) = 1",
      [uid]
    );
    if ((qualifiedRow?.total ?? 0) < target) {
      return res.status(400).json({ error: "يجب أن يكمل المدعوون أول تعدين ومهمتي القناة والمجموعة" });
    }
    const taskId = `ref_m_${target}`;

    await dbReady;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, $2, $3, 'once') ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
        [uid, taskId, Math.floor(Date.now() / 1000)]
      );
      if (ins.rowCount === 0) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already claimed" }); }
      await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [reward, uid]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    res.json({ claimed: true, reward });
  }));

  app.post("/api/mine", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const preUser = await queryOne<{ ton_wallet: string | null }>("SELECT ton_wallet FROM users WHERE telegram_id = $1", [uid]);
    const walletPyro = await getWalletPyroBalance(preUser?.ton_wallet);
    await dbReady;
    const client = await pool.connect();
    const now = Math.floor(Date.now() / 1000);
    const cool = config.miningCooldownSeconds;
    let reward = 0;
    let newBalance = 0;
    try {
      await client.query("BEGIN");
      const uRes = await client.query<{ last_mine_at: number; balance: number }>(
        "SELECT last_mine_at, balance FROM users WHERE telegram_id = $1 FOR UPDATE",
        [uid]
      );
      const user = uRes.rows[0];
      const balance = Number(user?.balance || 0);
      const lastMine = Number(user?.last_mine_at || 0);
      const elapsed = lastMine > 0 ? Math.min(cool, Math.max(0, now - lastMine)) : cool;
      const levelInfo = getLevelInfo(balance + walletPyro, config.miningReward);
      reward = Math.floor((elapsed / cool) * levelInfo.reward);
      if (reward < 1) {
        await client.query("ROLLBACK");
        return res.status(429).json({ error: "ينتظر التعدين تجميع 1 نقطة على الأقل" });
      }
      newBalance = balance + reward;
      await client.query("UPDATE users SET balance = $1, last_mine_at = $2 WHERE telegram_id = $3", [newBalance, now, uid]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    notifyFreeRefBonus(uid).catch(() => {});
    res.json({ reward, balance: newBalance, secondsUntilNextMine: cool, level: getLevelInfo(newBalance + walletPyro, config.miningReward) });
  }));

  app.get("/api/tasks", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const [tasks, doneRows] = await Promise.all([
      getCachedTasks(),
      query<{ task_id: string }>("SELECT task_id FROM user_tasks WHERE telegram_id = $1 AND (day_key = 'once' OR day_key = $2)", [uid, today]),
    ]);
    const doneSet = new Set(doneRows.map((r) => r.task_id));
    res.json({
      tasks: tasks.map((t) => {
        const finalUrl = t.id === "join_channel" && config.channelUsername && !t.url
          ? `https://t.me/${config.channelUsername.replace(/^@/, "")}`
          : t.url;
        const uname = extractTgUsername(finalUrl) || (t.id === "join_channel" && config.channelUsername ? config.channelUsername.replace(/^@/, "") : null);
        const iconUrl = (t.icon_url && String(t.icon_url).trim())
          ? String(t.icon_url).trim()
          : (uname ? `/task-icon?u=${encodeURIComponent(uname)}` : null);
        return {
          ...t,
          url: finalUrl,
          iconUrl,
          completed: doneSet.has(t.id),
        };
      }),
    });
  }));

  app.post("/api/tasks/:id/claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const cached = await getCachedTasks();
    const task = cached.find((t) => t.id === req.params.id) || (await queryOne<any>("SELECT * FROM tasks WHERE id = $1", [req.params.id]));
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (task.verify_telegram || task.id === "join_channel") {
      const channel = extractTaskChannel(task);
      if (channel && !(await isUserInChannel(uid, channel))) {
        return res.status(400).json({ error: "يرجى الانضمام إلى القناة أولاً ثم الضغط على تحقق واستلام." });
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    const dayKey = task.type === "daily" ? today : "once";

    await dbReady;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, $2, $3, $4) ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
        [uid, task.id, Math.floor(Date.now() / 1000), dayKey]
      );
      if (ins.rowCount === 0) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Task already claimed" }); }
      await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [task.reward, uid]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    notifyFreeRefBonus(uid).catch(() => {});
    res.json({ claimed: true, reward: task.reward });
  }));

  app.post("/api/wallet", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { address } = req.body as { address?: string };
    if (!address) return res.status(400).json({ error: "Missing wallet address" });

    let parsedAddr: Address;
    try {
      parsedAddr = Address.parse(address.trim());
    } catch {
      return res.status(400).json({ error: "عنوان محفظة TON غير صالح" });
    }
    const ufAddr = parsedAddr.toString({ urlSafe: true, bounceable: false });
    const rawAddr = parsedAddr.toRawString();

    await dbReady;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const uRes = await client.query("SELECT referrer_id, ton_wallet, is_verified, first_name, created_at FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      const u = uRes.rows[0];
      const existingWallet = String(u?.ton_wallet || "").trim();
      const wdCheck = await client.query("SELECT id FROM withdrawals WHERE telegram_id = $1 LIMIT 1", [uid]);
      const isLocked = Boolean(u?.is_verified) || (wdCheck.rowCount ?? 0) > 0;

      if (isLocked && existingWallet && !sameTonAddress(existingWallet, rawAddr, ufAddr)) {
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "المحفظة مقفلة على هذا الحساب بعد التوثيق أو السحب" });
      }

      const otherWallets = await client.query<{ ton_wallet: string }>(
        "SELECT ton_wallet FROM users WHERE telegram_id <> $1 AND ton_wallet IS NOT NULL AND ton_wallet <> ''",
        [uid]
      );
      const otherWithdraws = await client.query<{ wallet_address: string }>(
        "SELECT DISTINCT wallet_address FROM withdrawals WHERE telegram_id <> $1 AND wallet_address IS NOT NULL AND wallet_address <> ''",
        [uid]
      );
      const isDuplicate =
        otherWallets.rows.some((row) => sameTonAddress(row.ton_wallet, rawAddr, ufAddr)) ||
        otherWithdraws.rows.some((row) => sameTonAddress(row.wallet_address, rawAddr, ufAddr));
      if (isDuplicate) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "هذه المحفظة مرتبطة بحساب أو سحوبات أخرى بالفعل" });
      }

      await client.query("UPDATE users SET ton_wallet = $1 WHERE telegram_id = $2", [ufAddr, uid]);
      await client.query("COMMIT");
    } catch (e: any) {
      await client.query("ROLLBACK");
      if (e?.code === "23505") {
        return res.status(400).json({ error: "هذه المحفظة مرتبطة بحساب آخر بالفعل" });
      }
      throw e;
    } finally { client.release(); }
    res.json({ saved: true, address: ufAddr });
  }));

  app.post("/api/wallet/disconnect", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const u = await queryOne<{ is_verified: number }>("SELECT is_verified FROM users WHERE telegram_id = $1", [uid]);
    const wd = await queryOne<{ id: number }>("SELECT id FROM withdrawals WHERE telegram_id = $1 LIMIT 1", [uid]);
    if (u?.is_verified || wd) {
      return res.status(403).json({ error: "لا يمكن فصل المحفظة بعد التوثيق أو تنفيذ سحب" });
    }
    await execute("UPDATE users SET ton_wallet = NULL WHERE telegram_id = $1", [uid]);
    res.json({ disconnected: true });
  }));

  app.post("/api/verify/start", wrap(async (req, res) => {
    const receiver = (process.env.RECEIVER_WALLET || "").trim();
    if (!receiver) return res.status(500).json({ error: "RECEIVER_WALLET is not configured on server" });
    const uid = req.telegramUser!.id;
    const user = await queryOne<{ is_verified: number; verify_code: string | null }>("SELECT is_verified, verify_code FROM users WHERE telegram_id = $1", [uid]);
    if (user?.is_verified) return res.status(400).json({ error: "Account already verified" });
    const memo = user?.verify_code || `verify_${uid}`;
    if (!user?.verify_code) await execute("UPDATE users SET verify_code = $1 WHERE telegram_id = $2", [memo, uid]);
    const payload = beginCell().storeUint(0, 32).storeStringTail(memo).endCell().toBoc().toString("base64");
    res.json({ receiver, amount: VERIFY_AMOUNT_NANO, payload, memo });
  }));

  app.post("/api/verify/check", wrap(async (req, res) => {
    const receiver = (process.env.RECEIVER_WALLET || "").trim();
    if (!receiver) return res.status(500).json({ error: "RECEIVER_WALLET is not configured on server" });
    const uid = req.telegramUser!.id;
    const user = await queryOne<{ is_verified: number; verify_code: string | null }>("SELECT is_verified, verify_code FROM users WHERE telegram_id = $1", [uid]);
    if (user?.is_verified) return res.json({ verified: true, already: true });
    const memo = user?.verify_code || `verify_${uid}`;
    const headers: Record<string, string> = {};
    if (process.env.TONCENTER_API_KEY) headers["X-API-Key"] = process.env.TONCENTER_API_KEY;
    const resp = await fetch(`https://toncenter.com/api/v2/getTransactions?address=${encodeURIComponent(receiver)}&limit=30`, { headers });
    const data = (await resp.json()) as { ok: boolean; result?: any[] };
    if (!data.ok || !Array.isArray(data.result)) return res.json({ verified: false, pending: true });
    for (const tx of data.result) {
      const val = Number(tx?.in_msg?.value || 0), msg = String(tx?.in_msg?.message || "").trim(), txHash = String(tx?.transaction_id?.hash || "");
      if (val >= Number(VERIFY_AMOUNT_NANO) && msg === memo && txHash) {
        const client = await pool.connect();
        let verifiedNow = false;
        let refId: number | null = null;
        let inviteeName = "صديقك";
        let verifyRefBonus = NEW_REF_VERIFY_BONUS;
        try {
          await client.query("BEGIN");
          const used = await client.query("SELECT telegram_id FROM users WHERE verify_tx_hash = $1", [txHash]);
          if (used.rowCount && used.rowCount > 0) { await client.query("ROLLBACK"); continue; }
          const upd = await client.query(
            "UPDATE users SET is_verified = 1, verify_tx_hash = $1, balance = balance + $2 WHERE telegram_id = $3 AND is_verified = 0 RETURNING referrer_id, first_name, created_at",
            [txHash, VERIFY_BONUS, uid]
          );
          if (upd.rowCount && upd.rowCount > 0) {
            verifiedNow = true;
            const r = upd.rows[0];
            if (r.referrer_id) {
              verifyRefBonus = getReferralRewards(r.created_at).verify;
              const ins = await client.query(
                "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, $2, $3, 'once') ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
                [Number(r.referrer_id), `ref_v_${uid}`, Math.floor(Date.now() / 1000)]
              );
              if (ins.rowCount && ins.rowCount > 0) {
                await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [verifyRefBonus, Number(r.referrer_id)]);
                refId = Number(r.referrer_id);
                inviteeName = r.first_name || "صديقك";
              }
            }
          }
          await client.query("COMMIT");
        } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }

        if (verifiedNow) {
          if (refId) {
            sendTgMsg(
              refId,
              `🛡️ <b>توثيق إحالة!</b>\nقام صديقك <b>${escapeHtml(inviteeName)}</b> بتوثيق محفظته.\n🎁 تم إضافة <b>+${verifyRefBonus} ${escapeHtml(config.tokenSymbol)}</b> إضافية إلى رصيدك!`
            );
          }
          return res.json({ verified: true, bonus: VERIFY_BONUS });
        }
      }
    }
    res.json({ verified: false, pending: true });
  }));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error("API error:", err);
    res.status(500).json({ error: "Server error, please try again" });
  });

  return app;
}
