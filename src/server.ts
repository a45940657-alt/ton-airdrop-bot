import { beginCell } from "@ton/core";
import crypto from "crypto";
import express, { NextFunction, Request, Response } from "express";
import path from "path";
import { config } from "./config";
import { dbReady, execute, pool, query, queryOne } from "./db";

declare global {
  namespace Express {
    interface Request {
      telegramUser?: { id: number; username?: string; first_name?: string };
    }
  }
}

const VERIFY_AMOUNT_NANO = "50000000";
const VERIFY_BONUS = 100;
const AD_REWARD = 5;
const AD_DAILY_LIMIT = 10;
const MIN_WITHDRAW = 10000;
const TOKEN_CONTRACT = process.env.JETTON_MASTER_ADDRESS || "EQC3EbQyeUPx0zpS4W_bGNR333kUpg7Sw8-gwgpzOUMVXXDx";
const STREAK_REWARDS = [5, 10, 15, 25, 40, 60, 100];
const REF_MILESTONES: Record<number, number> = { 50: 300, 100: 650, 250: 1500, 500: 3500, 1000: 7500 };

const LEVELS = [
  { level: 1, min: 0, mult: 1 },
  { level: 2, min: 500, mult: 1.2 },
  { level: 3, min: 1200, mult: 1.4 },
  { level: 4, min: 2200, mult: 1.6 },
  { level: 5, min: 3500, mult: 1.8 },
  { level: 6, min: 5200, mult: 2 },
  { level: 7, min: 7500, mult: 2.2 },
  { level: 8, min: 10000, mult: 2.5 },
  { level: 9, min: 14000, mult: 2.8 },
  { level: 10, min: 19000, mult: 3 },
  { level: 11, min: 26000, mult: 3.5 },
  { level: 12, min: 35000, mult: 4 },
  { level: 13, min: 48000, mult: 4.5 },
  { level: 14, min: 65000, mult: 5 },
  { level: 15, min: 85000, mult: 5.5 },
  { level: 16, min: 110000, mult: 6 },
  { level: 17, min: 150000, mult: 7 },
  { level: 18, min: 200000, mult: 8 },
  { level: 19, min: 270000, mult: 9 },
  { level: 20, min: 350000, mult: 10 },
];

const wrap = (fn: (req: Request, res: Response, next: NextFunction) => Promise<any>) =>
  (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res, next)).catch(next);

let schemaReady = false;
async function ensureExtraSchema() {
  if (schemaReady) return;
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS checkin_streak INTEGER DEFAULT 0");
  await execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_checkin_day TEXT");
  await execute(`CREATE TABLE IF NOT EXISTS withdrawals (
    id SERIAL PRIMARY KEY,
    telegram_id BIGINT NOT NULL,
    wallet_address TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at BIGINT NOT NULL,
    processed_at BIGINT
  )`);
  schemaReady = true;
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

async function notifyAdminWithdraw(w: { id: number; uid: number; name: string; username?: string | null; wallet: string; amount: number }) {
  const adminId = (process.env.ADMIN_TELEGRAM_ID || "").trim();
  if (!adminId) return;
  const userTag = w.username ? `@${escapeHtml(w.username)}` : `ID: ${w.uid}`;
  const text =
    `💸 <b>طلب سحب جديد #${w.id}</b>\n\n` +
    `👤 المستخدم: ${escapeHtml(w.name)} (${userTag})\n` +
    `💰 الكمية: <b>${w.amount.toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b>\n` +
    `👛 المحفظة:\n<code>${escapeHtml(w.wallet)}</code>`;
  try {
    await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: adminId,
        text,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ تم الدفع", callback_data: `w_paid_${w.id}` },
            { text: "❌ رفض وإرجاع", callback_data: `w_reject_${w.id}` },
          ]],
        },
      }),
    });
  } catch (e) {
    console.error("Admin withdraw notify error:", e);
  }
}

function verifyTelegramInitData(initData: string, botToken: string) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheckString = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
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

  app.use("/api", wrap(async (req, res, next) => {
    const initData = req.header("x-telegram-init-data") || "";
    const user = verifyTelegramInitData(initData, config.botToken);
    if (!user) return res.status(401).json({ error: "Unauthorized Telegram session" });
    req.telegramUser = user;
    await ensureExtraSchema();
    await execute(
      `INSERT INTO users (telegram_id, username, first_name) VALUES ($1, $2, $3) ON CONFLICT (telegram_id) DO NOTHING`,
      [user.id, user.username || null, user.first_name || "مستخدم"]
    );
    next();
  }));

  app.get("/api/me", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const user = await queryOne<any>("SELECT * FROM users WHERE telegram_id = $1", [uid]);
    const refUsers = await query<{ first_name: string; username: string | null; ton_wallet: string | null }>(
      "SELECT first_name, username, ton_wallet FROM users WHERE referrer_id = $1 ORDER BY created_at DESC LIMIT 50",
      [uid]
    );
    const hasWallet = (u: { ton_wallet: string | null }) => Boolean(u.ton_wallet && String(u.ton_wallet).trim());
    const activeRefs = refUsers.filter(hasWallet).length;
    const claimedM = await query<{ task_id: string }>("SELECT task_id FROM user_tasks WHERE telegram_id = $1 AND task_id LIKE 'ref_m_%'", [uid]);
    const adRow = await queryOne<{ total: number }>(
      "SELECT COUNT(*)::int AS total FROM user_tasks WHERE telegram_id = $1 AND day_key = $2 AND task_id LIKE 'ad_%'",
      [uid, today]
    );
    const announcements = await query<{ id: number; title: string; body: string; created_at: number }>(
      "SELECT id, title, body, created_at FROM announcements ORDER BY id DESC LIMIT 15"
    );
    const withdrawRows = await query<{ id: number; amount: number; status: string; wallet_address: string; created_at: number }>(
      "SELECT id, amount, status, wallet_address, created_at FROM withdrawals WHERE telegram_id = $1 ORDER BY id DESC LIMIT 10",
      [uid]
    );
    const wSumRow = await queryOne<{ paid: number; pending: number }>(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0)::int AS paid,
              COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0)::int AS pending
       FROM withdrawals WHERE telegram_id = $1`,
      [uid]
    );
    const launchRow = await queryOne<{ value: string }>("SELECT value FROM app_settings WHERE key = 'launch_date'");
    const botUsername = await getBotUsername();
    const now = Math.floor(Date.now() / 1000);
    const balance = Number(user.balance || 0);
    const cool = config.miningCooldownSeconds;
    const lastMine = Number(user.last_mine_at || 0);
    const elapsed = lastMine > 0 ? Math.min(cool, Math.max(0, now - lastMine)) : cool;
    const levelInfo = getLevelInfo(balance, config.miningReward);
    const minedNow = Math.floor((elapsed / cool) * levelInfo.reward);

    res.json({
      tokenName: config.tokenName,
      tokenSymbol: config.tokenSymbol,
      tokenContract: TOKEN_CONTRACT,
      minWithdraw: MIN_WITHDRAW,
      baseReward: config.miningReward,
      miningReward: levelInfo.reward,
      miningCooldownSeconds: cool,
      referralBonusInviter: config.referralBonusInviter,
      referralBonusInvitee: config.referralBonusInvitee,
      verifyBonus: VERIFY_BONUS,
      adReward: AD_REWARD,
      adDailyLimit: AD_DAILY_LIMIT,
      adsGramBlockId: (process.env.ADSGRAM_BLOCK_ID || "").trim(),
      botUsername,
      launchDate: launchRow?.value || "soon",
      announcements: announcements.map((a) => ({ ...a, created_at: Number(a.created_at) })),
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
        tonWallet: user.ton_wallet,
        isVerified: Boolean(user.is_verified),
        totalWithdrawn: wSumRow?.paid ?? 0,
        pendingWithdrawn: wSumRow?.pending ?? 0,
        withdrawals: withdrawRows.map((w) => ({ ...w, created_at: Number(w.created_at) })),
        referrals: refUsers.length,
        activeReferrals: activeRefs,
        inactiveReferrals: refUsers.length - activeRefs,
        adsWatchedToday: adRow?.total ?? 0,
        network: refUsers.slice(0, 20).map((u) => ({ name: u.first_name, username: u.username, active: hasWallet(u) })),
        elapsedSeconds: elapsed,
        minedNow,
        canMine: minedNow >= 1,
        secondsUntilNextMine: Math.max(0, cool - elapsed),
      },
    });
  }));

  app.post("/api/withdraw", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const reqAmountRaw = Number((req.body as { amount?: number })?.amount);
    await dbReady;
    const client = await pool.connect();
    let createdId = 0;
    let finalAmount = 0;
    let wallet = "";
    let userName = "مستخدم";
    let username: string | null = null;
    try {
      await client.query("BEGIN");
      const uRes = await client.query(
        "SELECT balance, is_verified, ton_wallet, first_name, username FROM users WHERE telegram_id = $1 FOR UPDATE",
        [uid]
      );
      const u = uRes.rows[0];
      if (!u || !u.is_verified) {
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "السحب متاح للمحافظ الموثّقة فقط" });
      }
      wallet = String(u.ton_wallet || "").trim();
      if (!wallet) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "يرجى ربط محفظة TON أولاً" });
      }
      const pendRes = await client.query(
        "SELECT id FROM withdrawals WHERE telegram_id = $1 AND status = 'pending' LIMIT 1",
        [uid]
      );
      if (pendRes.rowCount && pendRes.rowCount > 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "لديك طلب سحب قيد المراجعة بالفعل" });
      }
      const balance = Math.floor(Number(u.balance || 0));
      finalAmount = Number.isFinite(reqAmountRaw) && reqAmountRaw > 0 ? Math.floor(reqAmountRaw) : balance;
      if (finalAmount < MIN_WITHDRAW) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: `الحد الأدنى للسحب هو ${MIN_WITHDRAW.toLocaleString()} ${config.tokenSymbol}` });
      }
      if (finalAmount > balance) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "الرصيد غير كافٍ" });
      }
      await client.query("UPDATE users SET balance = balance - $1 WHERE telegram_id = $2", [finalAmount, uid]);
      const ins = await client.query(
        "INSERT INTO withdrawals (telegram_id, wallet_address, amount, status, created_at) VALUES ($1, $2, $3, 'pending', $4) RETURNING id",
        [uid, wallet, finalAmount, Math.floor(Date.now() / 1000)]
      );
      createdId = Number(ins.rows[0].id);
      userName = u.first_name || "مستخدم";
      username = u.username || null;
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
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
      const user = uRes.rows[0];
      const info = getCheckinInfo(user);
      if (info.claimedToday) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Already claimed today" });
      }
      const ins = await client.query(
        "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, 'streak_checkin', $2, $3) ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
        [uid, Math.floor(Date.now() / 1000), today]
      );
      if (ins.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Already claimed today" });
      }
      await client.query(
        "UPDATE users SET balance = balance + $1, checkin_streak = $2, last_checkin_day = $3 WHERE telegram_id = $4",
        [info.nextReward, info.nextDay, today, uid]
      );
      await client.query("COMMIT");
      res.json({ claimed: true, day: info.nextDay, reward: info.nextReward });
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }));

  app.post("/api/ads/claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const adRow = await queryOne<{ total: number }>(
      "SELECT COUNT(*)::int AS total FROM user_tasks WHERE telegram_id = $1 AND day_key = $2 AND task_id LIKE 'ad_%'",
      [uid, today]
    );
    const watched = adRow?.total ?? 0;
    if (watched >= AD_DAILY_LIMIT) return res.status(400).json({ error: "Daily ad limit reached" });

    const taskId = `ad_${watched + 1}`;
    await dbReady;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, $2, $3, $4) ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
        [uid, taskId, Math.floor(Date.now() / 1000), today]
      );
      if (ins.rowCount === 0) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already claimed" }); }
      await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [AD_REWARD, uid]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    res.json({ claimed: true, reward: AD_REWARD, adsWatchedToday: watched + 1 });
  }));

  app.post("/api/referrals/milestone/:target", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const target = Number(req.params.target);
    const reward = REF_MILESTONES[target];
    if (!reward) return res.status(404).json({ error: "Milestone not found" });
    const activeRow = await queryOne<{ total: number }>(
      "SELECT COUNT(*)::int AS total FROM users WHERE referrer_id = $1 AND ton_wallet IS NOT NULL AND ton_wallet <> ''",
      [uid]
    );
    if ((activeRow?.total ?? 0) < target) return res.status(400).json({ error: "Not enough active referrals yet" });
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
    const now = Math.floor(Date.now() / 1000);
    const user = await queryOne<{ last_mine_at: number; balance: number }>("SELECT last_mine_at, balance FROM users WHERE telegram_id = $1", [uid]);
    const balance = Number(user?.balance || 0);
    const cool = config.miningCooldownSeconds;
    const lastMine = Number(user?.last_mine_at || 0);
    const elapsed = lastMine > 0 ? Math.min(cool, Math.max(0, now - lastMine)) : cool;
    const levelInfo = getLevelInfo(balance, config.miningReward);
    const reward = Math.floor((elapsed / cool) * levelInfo.reward);
    if (reward < 1) return res.status(429).json({ error: "ينتظر التعدين تجميع 1 نقطة على الأقل" });
    const newBalance = balance + reward;
    await execute("UPDATE users SET balance = $1, last_mine_at = $2 WHERE telegram_id = $3", [newBalance, now, uid]);
    res.json({ reward, balance: newBalance, secondsUntilNextMine: cool, level: getLevelInfo(newBalance, config.miningReward) });
  }));

  app.get("/api/tasks", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const today = new Date().toISOString().slice(0, 10);
    const tasks = await query<any>("SELECT * FROM tasks");
    const doneRows = await query<{ task_id: string }>("SELECT task_id FROM user_tasks WHERE telegram_id = $1 AND (day_key = 'once' OR day_key = $2)", [uid, today]);
    const doneSet = new Set(doneRows.map((r) => r.task_id));
    res.json({
      tasks: tasks.map((t) => ({
        ...t,
        url: t.id === "join_channel" && config.channelUsername && !t.url ? `https://t.me/${config.channelUsername.replace(/^@/, "")}` : t.url,
        completed: doneSet.has(t.id),
      })),
    });
  }));

  app.post("/api/tasks/:id/claim", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const task = await queryOne<any>("SELECT * FROM tasks WHERE id = $1", [req.params.id]);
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
    res.json({ claimed: true, reward: task.reward });
  }));

  app.post("/api/wallet", wrap(async (req, res) => {
    const uid = req.telegramUser!.id;
    const { address } = req.body as { address?: string };
    if (!address) return res.status(400).json({ error: "Missing wallet address" });
    await dbReady;
    const client = await pool.connect();
    let rewardedReferrerId: number | null = null;
    let inviteeName = "صديقك";
    try {
      await client.query("BEGIN");
      const uRes = await client.query("SELECT referrer_id, ton_wallet, first_name FROM users WHERE telegram_id = $1 FOR UPDATE", [uid]);
      const u = uRes.rows[0];
      const isFirstWallet = !u?.ton_wallet || !String(u.ton_wallet).trim();
      await client.query("UPDATE users SET ton_wallet = $1 WHERE telegram_id = $2", [address, uid]);
      if (isFirstWallet && u?.referrer_id) {
        const ins = await client.query(
          "INSERT INTO user_tasks (telegram_id, task_id, completed_at, day_key) VALUES ($1, $2, $3, 'once') ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING",
          [Number(u.referrer_id), `ref_w_${uid}`, Math.floor(Date.now() / 1000)]
        );
        if (ins.rowCount && ins.rowCount > 0) {
          await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [config.referralBonusInviter, Number(u.referrer_id)]);
          rewardedReferrerId = Number(u.referrer_id);
          inviteeName = u.first_name || "صديقك";
        }
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    if (rewardedReferrerId) {
      fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: rewardedReferrerId,
          text: `✅ <b>أصبحت إحالتك نشطة!</b>\nقام <b>${escapeHtml(inviteeName)}</b> بربط محفظته على شبكة TON.\n🎁 تم إضافة <b>+${config.referralBonusInviter} ${escapeHtml(config.tokenSymbol)}</b> إلى رصيدك!`,
          parse_mode: "HTML",
        }),
      }).catch(() => {});
    }
    res.json({ saved: true, address });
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
        const used = await queryOne("SELECT telegram_id FROM users WHERE verify_tx_hash = $1", [txHash]);
        if (used) continue;
        const updated = await execute(`UPDATE users SET is_verified = 1, verify_tx_hash = $1, balance = balance + $2 WHERE telegram_id = $3 AND is_verified = 0`, [txHash, VERIFY_BONUS, uid]);
        if (updated > 0) return res.json({ verified: true, bonus: VERIFY_BONUS });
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
