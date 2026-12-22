import { Pool } from "pg";

const rawConnectionString = process.env.DATABASE_URL;
if (!rawConnectionString) {
  throw new Error("DATABASE_URL is missing in environment variables");
}

let connectionString = rawConnectionString;
try {
  const parsed = new URL(rawConnectionString);
  parsed.searchParams.delete("sslmode");
  connectionString = parsed.toString();
} catch {}

export const pool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized: false },
  max: 10,
});

export const REF_FREE_BONUS = 50;
export const CHANNEL_TASK_ID = "task_1797153992624";
export const GROUP_TASK_ID = "task_1797154002807";

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      telegram_id BIGINT PRIMARY KEY,
      username TEXT,
      first_name TEXT NOT NULL DEFAULT 'مستخدم',
      balance INTEGER NOT NULL DEFAULT 0,
      last_mine_at BIGINT NOT NULL DEFAULT 0,
      referrer_id BIGINT,
      ton_wallet TEXT,
      is_verified INTEGER NOT NULL DEFAULT 0,
      verify_code TEXT,
      verify_tx_hash TEXT UNIQUE,
      is_banned INTEGER NOT NULL DEFAULT 0,
      ad_streak_3_day TEXT,
      ad_streak_7_day TEXT,
      checkin_2x_day TEXT,
      ref_free_bonus_paid INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_verified INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_code TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_tx_hash TEXT UNIQUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_banned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ad_streak_3_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ad_streak_7_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS checkin_2x_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_free_bonus_paid INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      reward INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'once',
      url TEXT DEFAULT '',
      verify_telegram INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_tasks (
      telegram_id BIGINT NOT NULL,
      task_id TEXT NOT NULL,
      completed_at BIGINT NOT NULL,
      day_key TEXT NOT NULL,
      PRIMARY KEY (telegram_id, task_id, day_key)
    );
    CREATE TABLE IF NOT EXISTS announcements (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS promo_codes (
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
    );
    CREATE TABLE IF NOT EXISTS promo_redemptions (
      telegram_id BIGINT NOT NULL,
      code TEXT NOT NULL,
      reward_type TEXT NOT NULL DEFAULT 'pyro',
      reward_amount INTEGER NOT NULL,
      redeemed_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      PRIMARY KEY (telegram_id, code)
    );
    CREATE TABLE IF NOT EXISTS promo_admins (
      telegram_id BIGINT PRIMARY KEY,
      added_by BIGINT,
      added_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code ON promo_redemptions(code);
    CREATE INDEX IF NOT EXISTS idx_promo_codes_active ON promo_codes(is_active, expires_at);
    CREATE INDEX IF NOT EXISTS idx_users_banned ON users(is_banned) WHERE is_banned = 1;
    CREATE INDEX IF NOT EXISTS idx_users_referrer_id ON users(referrer_id) WHERE referrer_id IS NOT NULL;
  `);

  // فك ارتباط المحافظ المكررة تلقائياً (يبقي الموثّق أولاً أو الأقدم)
  await pool.query(`
    WITH ranked AS (
      SELECT
        telegram_id,
        ROW_NUMBER() OVER (
          PARTITION BY ton_wallet
          ORDER BY COALESCE(is_verified, 0) DESC, created_at ASC
        ) AS rn
      FROM users
      WHERE ton_wallet IS NOT NULL AND ton_wallet <> ''
    )
    UPDATE users u
    SET ton_wallet = NULL
    FROM ranked r
    WHERE u.telegram_id = r.telegram_id
      AND r.rn > 1;
  `);

  // قفل منع ربط نفس المحفظة أكثر من مرة نهائياً
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_unique_wallet
    ON users (ton_wallet)
    WHERE ton_wallet IS NOT NULL AND ton_wallet <> '';
  `);

  const res = await pool.query("SELECT COUNT(*)::int AS c FROM tasks");
  if (res.rows[0].c === 0) {
    await pool.query(
      `INSERT INTO tasks (id, title, description, reward, type, url, verify_telegram)
       VALUES ('daily_checkin', 'تسجيل الدخول اليومي', '', 50, 'daily', '', 0)
       ON CONFLICT (id) DO NOTHING`
    );
  }

  const ann = await pool.query("SELECT COUNT(*)::int AS c FROM announcements");
  if (ann.rows[0].c === 0) {
    await pool.query(
      `INSERT INTO announcements (title, body)
       VALUES ('🚀 انطلاق مرحلة التعدين الأولى', 'اجمع نقاط PYRO يومياً، أنجز المهام، ووثّق محفظتك للتأهل لإيردروب الإطلاق على شبكة TON.')`
    );
  }

  await pool.query(
    `INSERT INTO app_settings (key, value) VALUES ('launch_date', '2027-03-01') ON CONFLICT (key) DO NOTHING`
  );
}

export const dbReady = init();

export async function query<T = any>(text: string, params: any[] = []): Promise<T[]> {
  await dbReady;
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function queryOne<T = any>(text: string, params: any[] = []): Promise<T | undefined> {
  const rows = await query<T>(text, params);
  return rows[0];
}

export async function execute(text: string, params: any[] = []): Promise<number> {
  await dbReady;
  const res = await pool.query(text, params);
  return res.rowCount ?? 0;
}

export async function tryAwardFreeReferralBonus(telegramId: string | number): Promise<boolean> {
  await dbReady;
  const uid = String(telegramId);
  const userRes = await pool.query(
    `SELECT telegram_id, referrer_id, last_mine_at, ref_free_bonus_paid
     FROM users WHERE telegram_id = $1`,
    [uid]
  );
  const u = userRes.rows[0];
  if (!u || !u.referrer_id || Number(u.ref_free_bonus_paid || 0) === 1) return false;
  if (Number(u.last_mine_at || 0) <= 0) return false;

  const tasksRes = await pool.query(
    `SELECT COUNT(DISTINCT task_id)::int AS cnt
     FROM user_tasks
     WHERE telegram_id = $1 AND task_id IN ($2, $3)`,
    [uid, CHANNEL_TASK_ID, GROUP_TASK_ID]
  );
  if ((tasksRes.rows[0]?.cnt || 0) < 2) return false;

  const lock = await pool.query(
    `UPDATE users SET ref_free_bonus_paid = 1
     WHERE telegram_id = $1 AND COALESCE(ref_free_bonus_paid, 0) = 0`,
    [uid]
  );
  if (!lock.rowCount) return false;

  await pool.query(
    `UPDATE users SET balance = balance + $1 WHERE telegram_id = $2`,
    [REF_FREE_BONUS, String(u.referrer_id)]
  );
  return true;
}

export async function getUserRiskReport(telegramId: string | number) {
  await dbReady;
  const uid = String(telegramId);
  const res = await pool.query(
    `SELECT telegram_id, username, last_mine_at, created_at, is_verified
     FROM users WHERE referrer_id = $1 ORDER BY created_at ASC`,
    [uid]
  );
  const refs = res.rows;
  const total = refs.length;

  let score = 0;
  const reasons: string[] = [];

  const zeroMine = refs.filter((r) => Number(r.last_mine_at || 0) <= 0).length;
  const noUname = refs.filter((r) => !r.username).length;
  const verified = refs.filter((r) => Number(r.is_verified || 0) === 1).length;

  const times = refs.map((r) => Number(r.created_at || 0)).filter((t) => t > 0);
  let maxIn10m = 0;
  let i = 0;
  for (let j = 0; j < times.length; j++) {
    while (times[j] - times[i] > 600) i++;
    if (j - i + 1 > maxIn10m) maxIn10m = j - i + 1;
  }

  if (total >= 10) {
    const inactiveRate = zeroMine / total;
    const noUnameRate = noUname / total;
    if (inactiveRate >= 0.7) {
      score += 40;
      reasons.push(`خمول مرتفع (${Math.round(inactiveRate * 100)}%)`);
    } else if (inactiveRate >= 0.4) {
      score += 20;
      reasons.push(`خمول متوسط (${Math.round(inactiveRate * 100)}%)`);
    }
    if (noUnameRate >= 0.7) {
      score += 20;
      reasons.push(`بدون يوزرنيم (${Math.round(noUnameRate * 100)}%)`);
    }
  }

  if (maxIn10m >= 10) {
    score += 30;
    reasons.push(`رشقة قوية (${maxIn10m} في 10 دقائق)`);
  } else if (maxIn10m >= 5) {
    score += 15;
    reasons.push(`رشقة متوسطة (${maxIn10m} في 10 دقائق)`);
  }

  if (total >= 20 && verified === 0) {
    score += 10;
    reasons.push("لا توجد أي إحالة موثقة");
  }

  if (verified >= 2) score -= 15;
  score = Math.max(0, Math.min(100, score));

  const level = score >= 60 ? "🔴 مرتفع" : score >= 30 ? "🟡 متوسط" : "🟢 منخفض";
  return { total, zeroMine, verified, maxIn10m, score, level, reasons };
}
