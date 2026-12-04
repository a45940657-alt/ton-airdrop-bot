import crypto from "crypto";
import express from "express";
import path from "path";
import { config } from "./config";
import db from "./db";

declare global {
  namespace Express {
    interface Request {
      telegramUser?: { id: number; username?: string; first_name?: string };
    }
  }
}

const LEVELS = [
  { level: 1, key: "bronze", min: 0, mult: 1 },
  { level: 2, key: "silver", min: 1000, mult: 1.5 },
  { level: 3, key: "gold", min: 5000, mult: 2 },
  { level: 4, key: "platinum", min: 15000, mult: 3 },
  { level: 5, key: "diamond", min: 50000, mult: 5 },
];

function getLevelInfo(balance: number, baseReward: number) {
  let idx = 0;
  for (let i = 0; i < LEVELS.length; i++) {
    if (balance >= LEVELS[i].min) idx = i;
  }
  const cur = LEVELS[idx];
  const next = LEVELS[idx + 1] || null;
  return {
    level: cur.level,
    key: cur.key,
    multiplier: cur.mult,
    reward: Math.round(baseReward * cur.mult),
    currentMin: cur.min,
    nextMin: next ? next.min : null,
    nextKey: next ? next.key : null,
  };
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

function verifyTelegramInitData(initData: string, botToken: string) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  if (expectedHash !== hash) return null;

  const userJson = params.get("user");
  return userJson ? JSON.parse(userJson) : null;
}

function extractTaskChannel(task: { id: string; url?: string | null }): string | null {
  if (task.url) {
    const m = task.url.match(/t\.me\/([A-Za-z0-9_]+)/i);
    if (m && m[1]) return m[1];
  }
  if (task.id === "join_channel" && config.channelUsername) {
    return config.channelUsername.replace(/^@/, "");
  }
  return null;
}

async function isUserInChannel(userId: number, channel: string): Promise<boolean> {
  const clean = channel.replace(/^@/, "");
  const url = `https://api.telegram.org/bot${config.botToken}/getChatMember?chat_id=${encodeURIComponent("@" + clean)}&user_id=${userId}`;
  try {
    const resp = await fetch(url);
    const data = (await resp.json()) as { ok: boolean; result?: { status?: string } };
    if (!data.ok || !data.result?.status) return false;
    return ["member", "administrator", "creator"].includes(data.result.status);
  } catch {
    return false;
  }
}

export function createServer() {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(process.cwd(), "public")));

  app.use("/api", (req, res, next) => {
    const initData = req.header("x-telegram-init-data") || "";
    const user = verifyTelegramInitData(initData, config.botToken);
    if (!user) return res.status(401).json({ error: "Unauthorized Telegram session" });
    req.telegramUser = user;

    db.prepare(
      `INSERT OR IGNORE INTO users (telegram_id, username, first_name) VALUES (?, ?, ?)`
    ).run(user.id, user.username || null, user.first_name || "مستخدم");
    next();
  });

  app.get("/api/me", async (req, res) => {
    const uid = req.telegramUser!.id;
    const user = db.prepare("SELECT * FROM users WHERE telegram_id = ?").get(uid) as any;
    const refCount = db.prepare("SELECT COUNT(*) as total FROM users WHERE referrer_id = ?").get(uid) as { total: number };
    const botUsername = await getBotUsername();

    const now = Math.floor(Date.now() / 1000);
    const nextMineAt = user.last_mine_at + config.miningCooldownSeconds;
    const levelInfo = getLevelInfo(user.balance, config.miningReward);

    res.json({
      tokenName: config.tokenName,
      tokenSymbol: config.tokenSymbol,
      miningReward: levelInfo.reward,
      miningCooldownSeconds: config.miningCooldownSeconds,
      referralBonusInviter: config.referralBonusInviter,
      referralBonusInvitee: config.referralBonusInvitee,
      botUsername,
      level: levelInfo,
      user: {
        id: user.telegram_id,
        firstName: user.first_name,
        balance: user.balance,
        tonWallet: user.ton_wallet,
        referrals: refCount.total,
        canMine: now >= nextMineAt,
        secondsUntilNextMine: Math.max(0, nextMineAt - now),
      },
    });
  });

  app.post("/api/mine", (req, res) => {
    const uid = req.telegramUser!.id;
    const now = Math.floor(Date.now() / 1000);
    const user = db.prepare("SELECT last_mine_at, balance FROM users WHERE telegram_id = ?").get(uid) as { last_mine_at: number; balance: number };

    const nextMineAt = user.last_mine_at + config.miningCooldownSeconds;
    if (now < nextMineAt) {
      return res.status(429).json({ error: "Mining cooldown active", secondsRemaining: nextMineAt - now });
    }

    const levelInfo = getLevelInfo(user.balance, config.miningReward);
    const newBalance = user.balance + levelInfo.reward;

    db.prepare("UPDATE users SET balance = ?, last_mine_at = ? WHERE telegram_id = ?").run(newBalance, now, uid);

    res.json({
      reward: levelInfo.reward,
      balance: newBalance,
      secondsUntilNextMine: config.miningCooldownSeconds,
      level: getLevelInfo(newBalance, config.miningReward),
    });
  });

  app.get("/api/tasks", (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const tasks = db.prepare("SELECT * FROM tasks").all() as any[];

    const result = tasks.map((t) => {
      const dayKey = t.type === "daily" ? today : "once";
      const done = db.prepare("SELECT 1 FROM user_tasks WHERE telegram_id = ? AND task_id = ? AND day_key = ?").get(uid, t.id, dayKey);
      const url = t.id === "join_channel" && config.channelUsername && !t.url
        ? `https://t.me/${config.channelUsername.replace(/^@/, "")}`
        : t.url;
      return { ...t, url, completed: Boolean(done) };
    });

    res.json({ tasks: result });
  });

  app.post("/api/tasks/:id/claim", async (req, res) => {
    const uid = req.telegramUser!.id;
    const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(req.params.id) as any;
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (task.verify_telegram || task.id === "join_channel") {
      const channel = extractTaskChannel(task);
      if (channel) {
        const joined = await isUserInChannel(uid, channel);
        if (!joined) {
          return res.status(400).json({ error: "يرجى الانضمام إلى القناة أولاً ثم الضغط على تحقق واستلام." });
        }
      }
    }

    const today = new Date().toISOString().slice(0, 10);
    const dayKey = task.type === "daily" ? today : "once";
    const existing = db.prepare("SELECT 1 FROM user_tasks WHERE telegram_id = ? AND task_id = ? AND day_key = ?").get(uid, task.id, dayKey);
    if (existing) return res.status(400).json({ error: "Task already claimed" });

    const tx = db.transaction(() => {
      db.prepare("INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES (?, ?, ?, ?)").run(uid, task.id, Math.floor(Date.now() / 1000), dayKey);
      db.prepare("UPDATE users SET balance = balance + ? WHERE telegram_id = ?").run(task.reward, uid);
    });
    tx();

    res.json({ claimed: true, reward: task.reward });
  });

  app.post("/api/wallet", (req, res) => {
    const uid = req.telegramUser!.id;
    const { address } = req.body as { address?: string };
    if (!address) return res.status(400).json({ error: "Missing wallet address" });
    db.prepare("UPDATE users SET ton_wallet = ? WHERE telegram_id = ?").run(address, uid);
    res.json({ saved: true, address });
  });

  return app;
    }
