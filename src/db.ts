import Database from "better-sqlite3";
import path from "path";

const db = new Database(path.join(process.cwd(), "bot_data.sqlite"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    telegram_id INTEGER PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    balance INTEGER NOT NULL DEFAULT 0,
    referrer_id INTEGER,
    ton_wallet TEXT,
    last_mine_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    reward INTEGER NOT NULL,
    type TEXT NOT NULL, -- 'daily' | 'social'
    url TEXT
  );

  CREATE TABLE IF NOT EXISTS user_tasks (
    telegram_id INTEGER NOT NULL,
    task_id TEXT NOT NULL,
    completed_at INTEGER NOT NULL,
    day_key TEXT NOT NULL, -- 'YYYY-MM-DD' for daily tasks, 'once' for one-time tasks
    PRIMARY KEY (telegram_id, task_id, day_key)
  );
`);

// المهام الافتراضية (يومية + اجتماعية)
const seedTasks = [
  {
    id: "daily_checkin",
    title: "تسجيل الدخول اليومي",
    description: "احصل على مكافأتك اليومية بمجرد فتح التطبيق",
    reward: 25,
    type: "daily",
    url: null,
  },
  {
    id: "daily_share",
    title: "دعوة صديق جديد",
    description: "شارك رابط الإحالة الخاص بك مع أصدقائك",
    reward: 100,
    type: "daily",
    url: null,
  },
  {
    id: "join_channel",
    title: "الانضمام لقناة المشروع",
    description: "تابع آخر أخبار العملة وتحديثات الإيردروب",
    reward: 150,
    type: "social",
    url: "https://t.me/telegram",
  },
];

const insertTask = db.prepare(`
  INSERT OR IGNORE INTO tasks (id, title, description, reward, type, url)
  VALUES (@id, @title, @description, @reward, @type, @url)
`);

for (const task of seedTasks) {
  insertTask.run(task);
}

export default db;
