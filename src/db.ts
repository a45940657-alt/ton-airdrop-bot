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
});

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
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_verified INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_code TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_tx_hash TEXT UNIQUE;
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
