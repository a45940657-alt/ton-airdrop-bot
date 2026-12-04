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

let cachedBotUsername = "";

async function getBotUsername(): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${config.botToken}/getMe`);
    const data = (await resp.json()) as {
      ok: boolean;
      result?: { username?: string };
    };
    if (data.ok && data.result?.username) {
      cachedBotUsername = data.result.username;
    }
  } catch {}
  return cachedBotUsername;
}

function getChannelUsername(): string {
  return (process.env.TELEGRAM_CHANNEL_USERNAME || "")
    .trim()
    .replace(/^https?:\/\/t\.me\//i, "")
    .replace(/^@/, "")
    .split("/")[0];
}

function extractTaskChannel(task: any): string {
  if (task.id === "join_channel") {
    const envChannel = getChannelUsername();
    if (envChannel) return envChannel;
  }
  if (task.channel_username) {
    return String(task.channel_username).trim().replace(/^@/, "");
  }
  if (task.url) {
    const match = String(task.url).match(/t\.me\/([a-zA-Z0-9_]+)/i);
    if (match) return match[1];
  }
  return "";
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

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(botToken)
    .digest();

  const expectedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  if (expectedHash !== hash) return null;
  const userJson = params.get("user");
  return userJson ? JSON.parse(userJson) : null;
}

async function isUserInChannel(userId: number, channelUsername: string): Promise<boolean> {
  if (!channelUsername) return true;
  const url = `https://api.telegram.org/bot${config.botToken}/getChatMember?chat_id=${encodeURIComponent("@" + channelUsername)}&user_id=${userId}`;
  try {
    const resp = await fetch(url);
    const data = (await resp.json()) as {
      ok: boolean;
      description?: string;
      result?: { status?: string };
    };
    if (!data.ok || !data.result?.status) {
      console.error("getChatMember failed:", channelUsername, data.description);
      return false;
    }
    return ["member", "administrator", "creator"].includes(data.result.status);
  } catch (err) {
    console.error("getChatMember error:", err);
    return false;
  }
}

export function createServer() {
  try {
    db.exec("ALTER TABLE tasks ADD COLUMN verify_telegram INTEGER DEFAULT 0");
  } catch {}
  try {
    db.exec("ALTER TABLE tasks ADD COLUMN channel_username TEXT");
  } catch {}

  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(process.cwd(), "public")));

  app.use("/api", (req, res, next) => {
    const initData = req.header("x-telegram-init-data") || "";
    const user = verifyTelegramInitData(initData, config.botToken);
    if (!user) {
      return res.status(401).json({ error: "Unauthorized Telegram session" });
    }
    req.telegramUser = user;

    db.prepare(
      `INSERT OR IGNORE INTO users (telegram_id, username, first_name)
       VALUES (?, ?, ?)`
    ).run(user.id, user.username || null, user.first_name || "مستخدم");

    next();
  });

  app.get("/api/me", async (req, res) => {
    const uid = req.telegramUser!.id;
    const user = db
      .prepare("SELECT * FROM users WHERE telegram_id = ?")
      .get(uid) as any;
    const refCount = db
      .prepare("SELECT COUNT(*) as total FROM users WHERE referrer_id = ?")
      .get(uid) as { total: number };

    const botUsername = await getBotUsername();
    const now = Math.floor(Date.now() / 1000);
    const nextMineAt = user.last_mine_at + config.miningCooldownSeconds;

    res.json({
      tokenName: config.tokenName,
      tokenSymbol: config.tokenSymbol,
      miningReward: config.miningReward,
      miningCooldownSeconds: config.miningCooldownSeconds,
      botUsername,
      referralBonusInviter: config.referralBonusInviter,
      referralBonusInvitee: config.referralBonusInvitee,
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
    const user = db
      .prepare("SELECT last_mine_at, balance FROM users WHERE telegram_id = ?")
      .get(uid) as { last_mine_at: number; balance: number };

    const nextMineAt = user.last_mine_at + config.miningCooldownSeconds;
    if (now < nextMineAt) {
      return res.status(429).json({
        error: "Mining cooldown active",
        secondsRemaining: nextMineAt - now,
      });
    }

    db.prepare(
      "UPDATE users SET balance = balance + ?, last_mine_at = ? WHERE telegram_id = ?"
    ).run(config.miningReward, now, uid);

    res.json({
      reward: config.miningReward,
      balance: user.balance + config.miningReward,
      secondsUntilNextMine: config.miningCooldownSeconds,
    });
  });

  app.get("/api/tasks", (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const fallbackChannel = getChannelUsername();
    const tasks = db.prepare("SELECT * FROM tasks").all() as any[];

    const result = tasks.map((t) => {
      const dayKey = t.type === "daily" ? today : "once";
      const done = db
        .prepare(
          "SELECT 1 FROM user_tasks WHERE telegram_id = ? AND task_id = ? AND day_key = ?"
        )
        .get(uid, t.id, dayKey);

      const url =
        t.id === "join_channel" && fallbackChannel
          ? `https://t.me/${fallbackChannel}`
          : t.url;

      const verifyTelegram = Boolean(
        t.verify_telegram || (t.id === "join_channel" && fallbackChannel)
      );

      return { ...t, url, verify_telegram: verifyTelegram, completed: Boolean(done) };
    });

    res.json({ tasks: result });
  });

  app.post("/api/tasks/:id/claim", async (req, res) => {
    const uid = req.telegramUser!.id;
    const task = db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(req.params.id) as any;

    if (!task) return res.status(404).json({ error: "Task not found" });

    const fallbackChannel = getChannelUsername();
    const needsTelegramCheck = Boolean(
      task.verify_telegram || (task.id === "join_channel" && fallbackChannel)
    );

    if (needsTelegramCheck) {
      const targetChannel = extractTaskChannel(task);
      if (targetChannel) {
        const joined = await isUserInChannel(uid, targetChannel);
        if (!joined) {
          return res.status(400).json({
            error: "يرجى الانضمام إلى القناة أو المجموعة أولاً ثم الضغط على تحقق واستلام.",
          });
        }
      }
    }

    const today = new Date().toISOString().slice(0, 10);
    const dayKey = task.type === "daily" ? today : "once";

    const existing = db
      .prepare(
        "SELECT 1 FROM user_tasks WHERE telegram_id = ? AND task_id = ? AND day_key = ?"
      )
      .get(uid, task.id, dayKey);

    if (existing) {
      return res.status(400).json({ error: "Task already claimed" });
    }

    const tx = db.transaction(() => {
      db.prepare(
        "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES (?, ?, ?, ?)"
      ).run(uid, task.id, Math.floor(Date.now() / 1000), dayKey);

      db.prepare("UPDATE users SET balance = balance + ? WHERE telegram_id = ?").run(
        task.reward,
        uid
      );
    });
    tx();

    res.json({ claimed: true, reward: task.reward });
  });

  app.post("/api/wallet", (req, res) => {
    const uid = req.telegramUser!.id;
    const { address } = req.body as { address?: string };
    if (!address) return res.status(400).json({ error: "Missing wallet address" });

    db.prepare("UPDATE users SET ton_wallet = ? WHERE telegram_id = ?").run(
      address,
      uid
    );
    res.json({ saved: true, address });
  });

  return app;
      }
