import { Bot, InlineKeyboard, InputFile } from "grammy";
import { config } from "./config";
import { dbReady, execute, getGameFinanceReport, getUserRiskReport, pool, query, queryOne, REF_FREE_BONUS } from "./db";
import { hasAutoPayout, sendPyroJetton } from "./tonPayout";

const REF_VERIFY_BONUS = 150;
const PROMO_MOD_MAX_PYRO = 75;
const PROMO_MOD_MAX_SPINS = 2;

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function fmtGram(nano: string | bigint | number): string {
  const v = Number(BigInt(nano || 0)) / 1e9;
  return v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 });
}

function getAdminId(): number {
  return Number(process.env.ADMIN_TELEGRAM_ID || 0);
}

function isAdmin(userId?: number) {
  const adminId = getAdminId();
  return Boolean(adminId && userId === adminId);
}

async function isPromoAdmin(userId?: number): Promise<boolean> {
  if (!userId) return false;
  if (isAdmin(userId)) return true;
  const row = await queryOne("SELECT telegram_id FROM promo_admins WHERE telegram_id = $1", [userId]);
  return Boolean(row);
}

function notifyOwner(ctx: any, html: string) {
  const adminId = getAdminId();
  if (!adminId) return;
  ctx.api.sendMessage(adminId, html, { parse_mode: "HTML" }).catch(() => {});
}

async function batchInsert(
  client: any,
  table: string,
  cols: string[],
  rows: any[][],
  conflictClause: string,
  chunkSize = 200
): Promise<number> {
  if (!rows.length) return 0;
  let total = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params: any[] = [];
    const valuesSql = chunk.map((row) => {
      const placeholders = row.map((val) => {
        params.push(val);
        return `$${params.length}`;
      });
      return `(${placeholders.join(",")})`;
    });
    const res = await client.query(
      `INSERT INTO ${table} (${cols.join(",")}) VALUES ${valuesSql.join(",")} ${conflictClause}`,
      params
    );
    total += res.rowCount ?? 0;
  }
  return total;
}

async function runRestoreFromFile(ctx: any, fileId: string, onPromoChanged?: () => void) {
  await ctx.reply("⏳ جاري تحميل الملف واستعادة البيانات بالدفعات السريعة...");
  const fileInfo = await ctx.api.getFile(fileId);
  if (!fileInfo.file_path) throw new Error("تعذّر الحصول على مسار الملف من تيليجرام");
  const resp = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${fileInfo.file_path}`);
  if (!resp.ok) throw new Error("فشل تحميل ملف النسخة الاحتياطية");
  const parsed = (await resp.json()) as { data?: Record<string, any[]> };
  const d = parsed?.data;
  if (!d || typeof d !== "object") throw new Error("صيغة ملف النسخة الاحتياطية غير صالحة");

  await dbReady;
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS checkin_streak INTEGER DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_checkin_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS spin_tickets INTEGER DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_banned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ad_streak_3_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ad_streak_7_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS checkin_2x_day TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_free_bonus_paid INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS gram_balance_nano BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS icon_url TEXT;
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      wallet_address TEXT NOT NULL,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at BIGINT NOT NULL,
      processed_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS shop_orders (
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
    );
    CREATE TABLE IF NOT EXISTS spin_history (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      prize_type TEXT NOT NULL,
      prize_value INTEGER NOT NULL,
      label TEXT NOT NULL,
      created_at BIGINT NOT NULL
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
    CREATE TABLE IF NOT EXISTS gram_deposits (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      amount_nano BIGINT NOT NULL,
      memo_code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      tx_hash TEXT UNIQUE,
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      paid_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS gram_withdrawals (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      amount_nano BIGINT NOT NULL,
      wallet TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      tx_hash TEXT,
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      processed_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS game_rounds (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      game TEXT NOT NULL,
      currency TEXT NOT NULL,
      bet_amount BIGINT NOT NULL,
      payout_amount BIGINT NOT NULL DEFAULT 0,
      fee_amount BIGINT NOT NULL DEFAULT 0,
      multiplier NUMERIC(12, 4) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      state_json TEXT,
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      finished_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS pvp_rooms (
      id SERIAL PRIMARY KEY,
      game TEXT NOT NULL DEFAULT 'rps',
      currency TEXT NOT NULL,
      bet_amount BIGINT NOT NULL,
      creator_id BIGINT NOT NULL,
      creator_move TEXT NOT NULL,
      opponent_id BIGINT,
      opponent_move TEXT,
      winner_id BIGINT,
      fee_amount BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
      finished_at BIGINT
    );
  `);

  const client = await pool.connect();
  const counts = {
    users: 0,
    tasks: 0,
    user_tasks: 0,
    withdrawals: 0,
    shop_orders: 0,
    announcements: 0,
    app_settings: 0,
    spin_history: 0,
    promo_codes: 0,
    promo_redemptions: 0,
    promo_admins: 0,
    gram_deposits: 0,
    gram_withdrawals: 0,
    game_rounds: 0,
    pvp_rooms: 0,
  };
  const nowSec = Math.floor(Date.now() / 1000);

  try {
    await client.query("BEGIN");

    counts.users = await batchInsert(
      client,
      "users",
      [
        "telegram_id", "username", "first_name", "balance", "gram_balance_nano", "last_mine_at", "referrer_id",
        "ton_wallet", "is_verified", "verify_code", "verify_tx_hash", "created_at",
        "checkin_streak", "last_checkin_day", "spin_tickets",
        "is_banned", "ad_streak_3_day", "ad_streak_7_day", "checkin_2x_day", "ref_free_bonus_paid",
      ],
      (d.users || []).map((u) => [
        u.telegram_id,
        u.username ?? null,
        u.first_name ?? "مستخدم",
        Number(u.balance ?? 0),
        String(u.gram_balance_nano ?? "0"),
        Number(u.last_mine_at ?? 0),
        u.referrer_id ?? null,
        u.ton_wallet ?? null,
        Number(u.is_verified ?? 0),
        u.verify_code ?? null,
        u.verify_tx_hash ?? null,
        Number(u.created_at ?? nowSec),
        Number(u.checkin_streak ?? 0),
        u.last_checkin_day ?? null,
        Number(u.spin_tickets ?? 0),
        Number(u.is_banned ?? 0),
        u.ad_streak_3_day ?? null,
        u.ad_streak_7_day ?? null,
        u.checkin_2x_day ?? null,
        Number(u.ref_free_bonus_paid ?? 0),
      ]),
      "ON CONFLICT (telegram_id) DO NOTHING"
    );

    counts.tasks = await batchInsert(
      client,
      "tasks",
      ["id", "title", "description", "reward", "type", "url", "verify_telegram", "icon_url"],
      (d.tasks || []).map((t) => [
        t.id,
        t.title,
        t.description ?? "",
        Number(t.reward ?? 0),
        t.type ?? "once",
        t.url ?? "",
        Number(t.verify_telegram ?? 0),
        t.icon_url ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    counts.user_tasks = await batchInsert(
      client,
      "user_tasks",
      ["telegram_id", "task_id", "completed_at", "day_key"],
      (d.user_tasks || []).map((ut) => [
        ut.telegram_id,
        ut.task_id,
        Number(ut.completed_at ?? nowSec),
        ut.day_key ?? "once",
      ]),
      "ON CONFLICT (telegram_id, task_id, day_key) DO NOTHING"
    );

    counts.withdrawals = await batchInsert(
      client,
      "withdrawals",
      ["id", "telegram_id", "wallet_address", "amount", "status", "created_at", "processed_at"],
      (d.withdrawals || []).map((w) => [
        Number(w.id),
        w.telegram_id,
        w.wallet_address,
        Number(w.amount ?? 0),
        w.status ?? "pending",
        Number(w.created_at ?? nowSec),
        w.processed_at ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    counts.shop_orders = await batchInsert(
      client,
      "shop_orders",
      ["id", "telegram_id", "pack_id", "ton_amount", "pyro_amount", "memo", "tx_hash", "status", "created_at", "paid_at"],
      (d.shop_orders || []).map((o) => [
        Number(o.id),
        o.telegram_id,
        o.pack_id,
        String(o.ton_amount),
        Number(o.pyro_amount ?? 0),
        o.memo,
        o.tx_hash ?? null,
        o.status ?? "pending",
        Number(o.created_at ?? nowSec),
        o.paid_at ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    if (Array.isArray(d.announcements) && d.announcements.length > 0) {
      await client.query("DELETE FROM announcements");
      counts.announcements = await batchInsert(
        client,
        "announcements",
        ["id", "title", "body", "created_at"],
        d.announcements.map((a) => [Number(a.id), a.title, a.body ?? "", Number(a.created_at ?? nowSec)]),
        "ON CONFLICT (id) DO NOTHING"
      );
    }

    counts.app_settings = await batchInsert(
      client,
      "app_settings",
      ["key", "value"],
      (d.app_settings || []).map((s) => [s.key, String(s.value)]),
      "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
    );

    counts.spin_history = await batchInsert(
      client,
      "spin_history",
      ["id", "telegram_id", "prize_type", "prize_value", "label", "created_at"],
      (d.spin_history || []).map((sh) => [
        Number(sh.id),
        sh.telegram_id,
        sh.prize_type,
        Number(sh.prize_value ?? 0),
        sh.label,
        Number(sh.created_at ?? nowSec),
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    counts.promo_codes = await batchInsert(
      client,
      "promo_codes",
      ["code", "reward_type", "reward_amount", "max_uses", "used_count", "expires_at", "require_ad", "created_by", "is_active", "created_at"],
      (d.promo_codes || []).map((p) => [
        String(p.code).toUpperCase(),
        p.reward_type ?? "pyro",
        Number(p.reward_amount ?? 0),
        Number(p.max_uses ?? 100),
        Number(p.used_count ?? 0),
        p.expires_at ?? null,
        Number(p.require_ad ?? 1),
        p.created_by ?? null,
        Number(p.is_active ?? 1),
        Number(p.created_at ?? nowSec),
      ]),
      "ON CONFLICT (code) DO NOTHING"
    );

    counts.promo_redemptions = await batchInsert(
      client,
      "promo_redemptions",
      ["telegram_id", "code", "reward_type", "reward_amount", "redeemed_at"],
      (d.promo_redemptions || []).map((pr) => [
        pr.telegram_id,
        String(pr.code).toUpperCase(),
        pr.reward_type ?? "pyro",
        Number(pr.reward_amount ?? 0),
        Number(pr.redeemed_at ?? nowSec),
      ]),
      "ON CONFLICT (telegram_id, code) DO NOTHING"
    );

    counts.promo_admins = await batchInsert(
      client,
      "promo_admins",
      ["telegram_id", "added_by", "added_at"],
      (d.promo_admins || []).map((pa) => [
        pa.telegram_id,
        pa.added_by ?? null,
        Number(pa.added_at ?? nowSec),
      ]),
      "ON CONFLICT (telegram_id) DO NOTHING"
    );

    counts.gram_deposits = await batchInsert(
      client,
      "gram_deposits",
      ["id", "telegram_id", "amount_nano", "memo_code", "status", "tx_hash", "created_at", "paid_at"],
      (d.gram_deposits || []).map((gd) => [
        Number(gd.id),
        gd.telegram_id,
        String(gd.amount_nano ?? "0"),
        gd.memo_code,
        gd.status ?? "pending",
        gd.tx_hash ?? null,
        Number(gd.created_at ?? nowSec),
        gd.paid_at ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    counts.gram_withdrawals = await batchInsert(
      client,
      "gram_withdrawals",
      ["id", "telegram_id", "amount_nano", "wallet", "status", "tx_hash", "created_at", "processed_at"],
      (d.gram_withdrawals || []).map((gw) => [
        Number(gw.id),
        gw.telegram_id,
        String(gw.amount_nano ?? "0"),
        gw.wallet,
        gw.status ?? "pending",
        gw.tx_hash ?? null,
        Number(gw.created_at ?? nowSec),
        gw.processed_at ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    counts.game_rounds = await batchInsert(
      client,
      "game_rounds",
      ["id", "telegram_id", "game", "currency", "bet_amount", "payout_amount", "fee_amount", "multiplier", "status", "state_json", "created_at", "finished_at"],
      (d.game_rounds || []).map((gr) => [
        Number(gr.id),
        gr.telegram_id,
        gr.game,
        gr.currency,
        String(gr.bet_amount ?? "0"),
        String(gr.payout_amount ?? "0"),
        String(gr.fee_amount ?? "0"),
        Number(gr.multiplier ?? 0),
        gr.status ?? "active",
        gr.state_json ?? null,
        Number(gr.created_at ?? nowSec),
        gr.finished_at ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    counts.pvp_rooms = await batchInsert(
      client,
      "pvp_rooms",
      ["id", "game", "currency", "bet_amount", "creator_id", "creator_move", "opponent_id", "opponent_move", "winner_id", "fee_amount", "status", "created_at", "finished_at"],
      (d.pvp_rooms || []).map((pr) => [
        Number(pr.id),
        pr.game ?? "rps",
        pr.currency,
        String(pr.bet_amount ?? "0"),
        pr.creator_id,
        pr.creator_move,
        pr.opponent_id ?? null,
        pr.opponent_move ?? null,
        pr.winner_id ?? null,
        String(pr.fee_amount ?? "0"),
        pr.status ?? "open",
        Number(pr.created_at ?? nowSec),
        pr.finished_at ?? null,
      ]),
      "ON CONFLICT (id) DO NOTHING"
    );

    for (const tbl of ["withdrawals", "shop_orders", "announcements", "spin_history", "gram_deposits", "gram_withdrawals", "game_rounds", "pvp_rooms"]) {
      await client.query(
        `SELECT setval(pg_get_serial_sequence('${tbl}', 'id'), COALESCE((SELECT MAX(id) FROM ${tbl}), 1), (SELECT COUNT(*) > 0 FROM ${tbl}))`
      );
    }

    await client.query("COMMIT");
    onPromoChanged?.();
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }

  await ctx.reply(
    `✅ <b>تمت استعادة النسخة الاحتياطية بنجاح!</b>\n\n` +
      `👥 المستخدمون الجدد المضافون: <b>${counts.users}</b>\n` +
      `📋 المهام: <b>${counts.tasks}</b>\n` +
      `☑️ سجلات المهام: <b>${counts.user_tasks}</b>\n` +
      `💸 السحوبات: <b>${counts.withdrawals}</b>\n` +
      `🛒 المشتريات: <b>${counts.shop_orders}</b>\n` +
      `💎 إيداعات GRAM: <b>${counts.gram_deposits}</b>\n` +
      `💎 سحوبات GRAM: <b>${counts.gram_withdrawals}</b>\n` +
      `🎮 جولات الألعاب: <b>${counts.game_rounds}</b>\n` +
      `⚔️ غرف PvP: <b>${counts.pvp_rooms}</b>\n` +
      `🎁 الأكواد الترويجية: <b>${counts.promo_codes}</b>\n\n` +
      `تحقق الآن عبر أمر /stats و /gameprofit`,
    { parse_mode: "HTML" }
  );
}

export function createBot(onPromoChanged?: () => void) {
  if (!config.botToken) throw new Error("BOT_TOKEN is missing in .env");
  const bot = new Bot(config.botToken);

  bot.catch((err) => console.error("Bot handler error:", err));

  bot.command("start", async (ctx) => {
    const user = ctx.from;
    if (!user) return;

    const payload = ctx.match?.trim();
    let referrerId: number | null = null;
    if (payload && payload.startsWith("ref_")) {
      const parsed = Number(payload.slice(4));
      if (Number.isInteger(parsed) && parsed > 0 && parsed !== user.id) referrerId = parsed;
    }

    const existing = await queryOne<{ telegram_id: string; is_banned: number }>(
      "SELECT telegram_id, COALESCE(is_banned, 0) AS is_banned FROM users WHERE telegram_id = $1",
      [user.id]
    );
    if (existing?.is_banned) {
      return ctx.reply("⛔ حسابك محظور من استخدام البوت.");
    }

    if (!existing) {
      const initialBalance = referrerId ? config.referralBonusInvitee : 0;
      const inserted = await execute(
        `INSERT INTO users (telegram_id, username, first_name, balance, referrer_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (telegram_id) DO NOTHING`,
        [user.id, user.username || null, user.first_name || "مستخدم", initialBalance, referrerId]
      );
      if (inserted > 0 && referrerId) {
        const refName = escapeHtml(user.first_name || "مستخدم");
        const refTag = user.username ? ` (@${escapeHtml(user.username)})` : "";
        ctx.api.sendMessage(
          referrerId,
          `🎉 <b>إحالة جديدة!</b>\nانضم <b>${refName}</b>${refTag} إلى البوت عبر رابط الإحالة الخاص بك.\n` +
            `💡 ستحصل على <b>+${REF_FREE_BONUS} ${escapeHtml(config.tokenSymbol)}</b> بعد إكمال صديقك أول تعدين + الانضمام للقناة والمجموعة، و<b>+${REF_VERIFY_BONUS} ${escapeHtml(config.tokenSymbol)}</b> عند توثيق محفظته!`,
          { parse_mode: "HTML" }
        ).catch(() => {});
      }
    }

    const channelUrl =
      process.env.TELEGRAM_CHANNEL_URL?.trim() ||
      (config.channelUsername ? `https://t.me/${config.channelUsername.replace(/^@/, "")}` : "");
    const groupUrl = process.env.TELEGRAM_GROUP_URL?.trim() || "";

    const keyboard = new InlineKeyboard()
      .webApp(`🚀 افتح تطبيق ${config.tokenName}`, config.webappUrl)
      .row()
      .text("👥 رابط الإحالة", "my_ref");

    if (channelUrl.startsWith("http") || groupUrl.startsWith("http")) {
      keyboard.row();
      if (channelUrl.startsWith("http")) keyboard.url("📢 قناة المشروع", channelUrl);
      if (groupUrl.startsWith("http")) keyboard.url("💬 مجموعة المناقشة", groupUrl);
    }

    const safeName = escapeHtml(user.first_name || "مستخدم");
    await ctx.reply(
      `أهلاً بك يا ${safeName} في بوت <b>${escapeHtml(config.tokenName)} (${escapeHtml(config.tokenSymbol)})</b>!\n\n` +
        `⛏️ ابدأ التعدين اليومي، أنجز المهام، العب في ساحة الألعاب، وادعُ أصدقاءك لجمع المزيد من النقاط قبل الإطلاق على شبكة TON.`,
      { parse_mode: "HTML", reply_markup: keyboard }
    );
  });

  bot.callbackQuery("my_ref", async (ctx) => {
    const botInfo = await ctx.api.getMe();
    const link = `https://t.me/${botInfo.username}?start=ref_${ctx.from.id}`;
    const countRow = await queryOne<{ total: number }>(
      "SELECT COUNT(*)::int AS total FROM users WHERE referrer_id = $1 AND COALESCE(ref_free_bonus_paid, 0) = 1",
      [ctx.from.id]
    );
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `👥 عدد إحالاتك النشطة المكتملة: <b>${countRow?.total ?? 0}</b>\n` +
        `🎁 تحصل على <b>${REF_FREE_BONUS} ${escapeHtml(config.tokenSymbol)}</b> بعد إكمال صديقك أول تعدين + الانضمام للقناة والمجموعة، + <b>${REF_VERIFY_BONUS} ${escapeHtml(config.tokenSymbol)}</b> عند توثيق محفظته (<b>${REF_FREE_BONUS + REF_VERIFY_BONUS} إجمالاً</b>)!\n\n` +
        `رابط الإحالة الخاص بك:\n<code>${link}</code>`,
      { parse_mode: "HTML" }
    );
  });

  // === أزرار دفع/رفض سحوبات GRAM ===
  bot.callbackQuery(/^gw_(paid|reject)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.answerCallbackQuery({ text: "⛔ للمشرف فقط", show_alert: true });
    }
    const action = ctx.match[1];
    const wid = Number(ctx.match[2]);
    const now = Math.floor(Date.now() / 1000);
    const client = await pool.connect();
    let uid = 0;
    let amountNano = "0";
    try {
      await client.query("BEGIN");
      const res = await client.query(
        "SELECT id, telegram_id, amount_nano, status FROM gram_withdrawals WHERE id = $1 FOR UPDATE",
        [wid]
      );
      const row = res.rows[0];
      if (!row || row.status !== "pending") {
        await client.query("ROLLBACK");
        return ctx.answerCallbackQuery({ text: "تمت معالجة هذا الطلب مسبقاً", show_alert: true });
      }
      uid = Number(row.telegram_id);
      amountNano = String(row.amount_nano);
      if (action === "paid") {
        await client.query("UPDATE gram_withdrawals SET status = 'paid', processed_at = $1 WHERE id = $2", [now, wid]);
      } else {
        await client.query("UPDATE gram_withdrawals SET status = 'rejected', processed_at = $1 WHERE id = $2", [now, wid]);
        await client.query("UPDATE users SET gram_balance_nano = COALESCE(gram_balance_nano, 0) + $1 WHERE telegram_id = $2", [amountNano, uid]);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    await ctx.answerCallbackQuery({ text: action === "paid" ? "✅ تم تأكيد دفع GRAM" : "❌ تم الرفض وإرجاع الرصيد" });
    const oldText = ctx.callbackQuery.message?.text || "";
    const statusLine = action === "paid" ? "\n\n✅ تم تأكيد دفع GRAM" : "\n\n❌ تم الرفض وإرجاع رصيد GRAM";
    try {
      await ctx.editMessageText(escapeHtml(oldText) + statusLine, { parse_mode: "HTML" });
    } catch {}
    try {
      const msg =
        action === "paid"
          ? `✅ تم تنفيذ طلب سحب GRAM #${wid} وإرسال <b>${fmtGram(amountNano)} GRAM</b> إلى محفظتك!`
          : `❌ تم رفض طلب سحب GRAM #${wid} وإرجاع <b>${fmtGram(amountNano)} GRAM</b> إلى رصيدك.`;
      await ctx.api.sendMessage(uid, msg, { parse_mode: "HTML" });
    } catch {}
  });

  // === أمر تقرير صافي الأرباح مفصولاً عن أموال المستخدمين ===
  bot.command("gameprofit", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const r = await getGameFinanceReport();
    const gameLabel = (g: string) => {
      switch (g) {
        case "rocket":
          return "🚀 الصاروخ";
        case "mines":
          return "💣 الألغام";
        case "coinflip":
          return "🪙 رمي العملة";
        case "plinko":
          return "🎱 بلينكو";
        case "rps":
          return "✂️ حجر ورقة مقص";
        default:
          return `🎮 ${escapeHtml(g)}`;
      }
    };

    let breakdownTxt = "لا توجد جولات مكتملة بعد.";
    if (r.breakdown.length > 0) {
      breakdownTxt = r.breakdown
        .map((b) => {
          const isGram = b.currency === "gram";
          const sym = isGram ? "GRAM" : escapeHtml(config.tokenSymbol);
          const f = (v: string) => (isGram ? fmtGram(v) : Number(BigInt(v)).toLocaleString("en-US"));
          return (
            `• <b>${gameLabel(b.game)} (${sym})</b> — ${b.rounds} جولة\n` +
            `  رهانات: ${f(b.totalBet)} | مدفوع: ${f(b.totalPayout)}\n` +
            `  صافي الربح: <b>${f(b.houseProfit)} ${sym}</b> (${b.profitPct.toFixed(2)}%)`
          );
        })
        .join("\n\n");
    }

    const msg =
      `📊 <b>تقرير الأرباح والسيولة (الألعاب)</b>\n\n` +
      `👥 <b>أموال المستخدمين (التزامات يجب بقاؤها بالمحفظة):</b>\n` +
      `• أرصدة اللاعبين: <b>${fmtGram(r.userBalancesNano)} GRAM</b> (${r.holdersCount} مستخدم)\n` +
      `• سحوبات معلّقة: <b>${fmtGram(r.pendingWdNano)} GRAM</b> (${r.pendingWdCount} طلب)\n` +
      `• <b>إجمالي الالتزامات:</b> <b>${fmtGram(r.totalLiabilitiesNano)} GRAM</b>\n\n` +
      `💰 <b>حركة محفظتك الدفترية (GRAM):</b>\n` +
      `• إجمالي الإيداعات المؤكدة: <b>${fmtGram(r.paidDepositsNano)} GRAM</b> (${r.paidDepositsCount})\n` +
      `• إجمالي السحوبات المدفوعة: <b>${fmtGram(r.paidWdNano)} GRAM</b> (${r.paidWdCount})\n` +
      `• الرصيد الدفتري بالمحفظة: <b>${fmtGram(r.walletLedgerNano)} GRAM</b>\n` +
      `• 🟢 <b>صافي ربحك المتاح بأمان:</b> <b>${fmtGram(r.safeNetProfitNano)} GRAM</b>\n\n` +
      `🎮 <b>تفصيل الربح لكل لعبة:</b>\n${breakdownTxt}`;

    await ctx.reply(msg, { parse_mode: "HTML" });
  });

  bot.command("gramwithdraws", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const rows = await query<{ id: number; telegram_id: string; wallet: string; amount_nano: string }>(
      "SELECT id, telegram_id, wallet, amount_nano FROM gram_withdrawals WHERE status = 'pending' ORDER BY id ASC LIMIT 10"
    );
    if (!rows.length) return ctx.reply("📭 لا توجد طلبات سحب GRAM معلّقة حالياً.");
    for (const r of rows) {
      const kb = new InlineKeyboard()
        .text("✅ تم دفع GRAM", `gw_paid_${r.id}`)
        .text("❌ رفض وإرجاع", `gw_reject_${r.id}`);
      await ctx.reply(
        `💎 <b>سحب GRAM #${r.id}</b> — <b>${fmtGram(r.amount_nano)} GRAM</b>\n` +
          `👤 ID: <code>${escapeHtml(String(r.telegram_id))}</code>\n` +
          `👛 <code>${escapeHtml(r.wallet)}</code>`,
        { parse_mode: "HTML", reply_markup: kb }
      );
    }
  });

  bot.command("creditgram", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const parts = (ctx.match || "").trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) {
      return ctx.reply("⚠️ لإضافة رصيد GRAM يدوياً (لحالات الخطأ في كود الإيداع):\n<code>/creditgram USER_ID AMOUNT</code>", { parse_mode: "HTML" });
    }
    const tid = Number(parts[0]);
    const amt = Number(parts[1]);
    if (!Number.isInteger(tid) || tid <= 0 || !Number.isFinite(amt) || amt <= 0) {
      return ctx.reply("⚠️ تأكد من الـ ID والمبلغ.");
    }
    const nano = BigInt(Math.round(amt * 1e9));
    const upd = await queryOne<{ gram_balance_nano: string }>(
      "UPDATE users SET gram_balance_nano = COALESCE(gram_balance_nano, 0) + $1 WHERE telegram_id = $2 RETURNING gram_balance_nano",
      [nano.toString(), tid]
    );
    if (!upd) return ctx.reply("❌ المستخدم غير موجود.");
    await ctx.reply(`✅ تمت إضافة <b>${fmtGram(nano)} GRAM</b> إلى المستخدم <code>${tid}</code>.\nرصيده الجديد: <b>${fmtGram(upd.gram_balance_nano)} GRAM</b>`, { parse_mode: "HTML" });
    ctx.api.sendMessage(tid, `💎 تمت إضافة <b>+${fmtGram(nano)} GRAM</b> إلى رصيد الألعاب الخاص بك!`, { parse_mode: "HTML" }).catch(() => {});
  });

  bot.callbackQuery(/^w_(paid|reject)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.answerCallbackQuery({ text: "⛔ للمشرف فقط", show_alert: true });
    }
    const action = ctx.match[1];
    const wid = Number(ctx.match[2]);
    const now = Math.floor(Date.now() / 1000);
    const auto = action === "paid" && hasAutoPayout();

    if (auto) {
      await ctx.answerCallbackQuery({ text: "⏳ جاري التحويل على شبكة TON..." });
    }

    const client = await pool.connect();
    let uid = 0;
    let amount = 0;
    let walletAddr = "";
    try {
      await client.query("BEGIN");
      const res = await client.query(
        "SELECT id, telegram_id, wallet_address, amount, status FROM withdrawals WHERE id = $1 FOR UPDATE",
        [wid]
      );
      const row = res.rows[0];
      if (!row || row.status !== "pending") {
        await client.query("ROLLBACK");
        if (!auto) await ctx.answerCallbackQuery({ text: "تمت معالجة هذا الطلب مسبقاً", show_alert: true });
        return;
      }
      uid = Number(row.telegram_id);
      amount = Number(row.amount);
      walletAddr = String(row.wallet_address || "");

      if (action === "paid") {
        if (auto) {
          await sendPyroJetton(walletAddr, amount);
        }
        await client.query("UPDATE withdrawals SET status = 'paid', processed_at = $1 WHERE id = $2", [now, wid]);
      } else {
        await client.query("UPDATE withdrawals SET status = 'rejected', processed_at = $1 WHERE id = $2", [now, wid]);
        await client.query("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [amount, uid]);
      }
      await client.query("COMMIT");
    } catch (e: any) {
      await client.query("ROLLBACK");
      if (auto) {
        await ctx.reply(`❌ فشل الإرسال التلقائي للطلب #${wid}:\n<code>${escapeHtml(e?.message || "Unknown error")}</code>`, { parse_mode: "HTML" });
        return;
      }
      throw e;
    } finally {
      client.release();
    }

    if (!auto) {
      await ctx.answerCallbackQuery({ text: action === "paid" ? "✅ تم تأكيد الدفع" : "❌ تم الرفض وإرجاع الرصيد" });
    }
    const oldText = ctx.callbackQuery.message?.text || "";
    const statusLine =
      action === "paid"
        ? auto
          ? "\n\n✅ تم الإرسال التلقائي على شبكة TON"
          : "\n\n✅ تم تأكيد الدفع"
        : "\n\n❌ تم الرفض وإرجاع الرصيد";
    try {
      await ctx.editMessageText(escapeHtml(oldText) + statusLine, { parse_mode: "HTML" });
    } catch {}
    try {
      const userMsg =
        action === "paid"
          ? `✅ تم تنفيذ طلب السحب #${wid} وإرسال <b>${amount.toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b> إلى محفظتك!` +
            (auto ? `\n🔗 <a href="https://tonviewer.com/${encodeURIComponent(walletAddr)}">عرض المحفظة على Tonviewer</a>` : "")
          : `❌ تم رفض طلب السحب #${wid} وإرجاع <b>${amount.toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b> إلى رصيدك.`;
      await ctx.api.sendMessage(uid, userMsg, { parse_mode: "HTML" });
    } catch {}
  });

  bot.command("ban", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) {
      return ctx.reply("⚠️ اكتب معرّف المستخدم أو اليوزرنيم:\n<code>/ban 123456789</code>\n<code>/ban @username</code>", { parse_mode: "HTML" });
    }
    const target = /^\d+$/.test(raw)
      ? await queryOne<{ telegram_id: string; first_name: string }>("SELECT telegram_id, first_name FROM users WHERE telegram_id = $1", [Number(raw)])
      : await queryOne<{ telegram_id: string; first_name: string }>("SELECT telegram_id, first_name FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1", [raw.replace(/^@/, "")]);
    if (!target) return ctx.reply("❌ لم يتم العثور على هذا المستخدم في البوت.");
    const tid = Number(target.telegram_id);
    if (isAdmin(tid)) return ctx.reply("⚠️ لا يمكن حظر المشرف الرئيسي.");
    await execute("UPDATE users SET is_banned = 1 WHERE telegram_id = $1", [tid]);
    await ctx.reply(`🚫 تم حظر المستخدم <b>${escapeHtml(target.first_name || "مستخدم")}</b> (<code>${tid}</code>) بنجاح.`, { parse_mode: "HTML" });
  });

  bot.command("unban", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) {
      return ctx.reply("⚠️ اكتب معرّف المستخدم أو اليوزرنيم:\n<code>/unban 123456789</code>\n<code>/unban @username</code>", { parse_mode: "HTML" });
    }
    const target = /^\d+$/.test(raw)
      ? await queryOne<{ telegram_id: string; first_name: string }>("SELECT telegram_id, first_name FROM users WHERE telegram_id = $1", [Number(raw)])
      : await queryOne<{ telegram_id: string; first_name: string }>("SELECT telegram_id, first_name FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1", [raw.replace(/^@/, "")]);
    if (!target) return ctx.reply("❌ لم يتم العثور على هذا المستخدم في البوت.");
    const tid = Number(target.telegram_id);
    await execute("UPDATE users SET is_banned = 0 WHERE telegram_id = $1", [tid]);
    await ctx.reply(`✅ تم إلغاء حظر المستخدم <b>${escapeHtml(target.first_name || "مستخدم")}</b> (<code>${tid}</code>).`, { parse_mode: "HTML" });
  });

  bot.command("checkuser", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) {
      return ctx.reply("⚠️ اكتب معرّف المستخدم أو اليوزرنيم:\n<code>/checkuser 123456789</code>\n<code>/checkuser @username</code>", { parse_mode: "HTML" });
    }
    const u = /^\d+$/.test(raw)
      ? await queryOne<any>("SELECT telegram_id, first_name, username, is_banned FROM users WHERE telegram_id = $1", [Number(raw)])
      : await queryOne<any>("SELECT telegram_id, first_name, username, is_banned FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1", [raw.replace(/^@/, "")]);
    if (!u) return ctx.reply("❌ لم يتم العثور على هذا المستخدم في البوت.");
    const uid = Number(u.telegram_id);
    const risk = await getUserRiskReport(uid);
    const reasonText = risk.reasons.length ? risk.reasons.map((r) => `• ${escapeHtml(r)}`).join("\n") : "• لا توجد مؤشرات خطر واضحة";
    const uTag = u.username ? `@${escapeHtml(u.username)}` : "بدون يوزر";
    await ctx.reply(
      `🛡️ <b>تقرير مؤشر الخطر</b>\n\n` +
        `👤 ${escapeHtml(u.first_name || "مستخدم")} (${uTag}) — <code>${uid}</code>\n` +
        `📊 النتيجة: <b>${risk.level} (${risk.score}/100)</b>\n` +
        `👥 الإحالات: <b>${risk.total}</b> | خاملة: <b>${risk.zeroMine}</b> | موثقة: <b>${risk.verified}</b>\n` +
        `⚡ أقصى رشقة/10د: <b>${risk.maxIn10m}</b>\n\n` +
        `<b>التفاصيل:</b>\n${reasonText}`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("addpromoadmin", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const targetId = Number(ctx.match?.trim());
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return ctx.reply("⚠️ اكتب معرّف المساعد (يمكنه معرفته عبر /myid):\n<code>/addpromoadmin 123456789</code>", { parse_mode: "HTML" });
    }
    await execute(
      "INSERT INTO promo_admins (telegram_id, added_by) VALUES ($1, $2) ON CONFLICT (telegram_id) DO NOTHING",
      [targetId, ctx.from?.id || null]
    );
    await ctx.reply(
      `✅ تم منح <code>${targetId}</code> صلاحية إدارة الأكواد الترويجية فقط.\n` +
        `🔒 السقف الأقصى له: <b>${PROMO_MOD_MAX_PYRO} ${escapeHtml(config.tokenSymbol)}</b> أو <b>${PROMO_MOD_MAX_SPINS} لفّة عجلة</b> لكل كود.`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("delpromoadmin", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const targetId = Number(ctx.match?.trim());
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return ctx.reply("⚠️ مثال: <code>/delpromoadmin 123456789</code>", { parse_mode: "HTML" });
    }
    const c = await execute("DELETE FROM promo_admins WHERE telegram_id = $1", [targetId]);
    await ctx.reply(c ? `🗑️ تم سحب صلاحية الأكواد من <code>${targetId}</code>.` : "❌ هذا المعرّف غير موجود في قائمة المساعدين.", { parse_mode: "HTML" });
  });

  bot.command("listpromoadmins", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const rows = await query<{ telegram_id: string }>("SELECT telegram_id FROM promo_admins ORDER BY added_at ASC");
    if (!rows.length) return ctx.reply("📭 لا يوجد مساعدون للأكواد الترويجية حالياً.");
    await ctx.reply(
      `👥 <b>مساعدو الأكواد الترويجية (${rows.length}):</b>\n` +
        rows.map((r, i) => `${i + 1}. <code>${escapeHtml(String(r.telegram_id))}</code>`).join("\n"),
      { parse_mode: "HTML" }
    );
  });

  bot.command("addpromo", async (ctx) => {
    const uid = ctx.from?.id;
    const owner = isAdmin(uid);
    if (!owner && !(await isPromoAdmin(uid))) {
      return ctx.reply("⛔ ليس لديك صلاحية إنشاء الأكواد الترويجية.");
    }
    const parts = (ctx.match || "").trim().split(/\s+/).filter(Boolean);
    if (parts.length < 3) {
      return ctx.reply(
        `🎁 <b>طريقة إضافة كود ترويجي:</b>\n` +
          `<code>/addpromo CODE AMOUNT MAX_USES [HOURS] [pyro|spins]</code>\n\n` +
          `أمثلة:\n` +
          `• <code>/addpromo PYRO30 30 150 12</code> (30 ${escapeHtml(config.tokenSymbol)} لـ 150 شخص لمدة 12 ساعة)\n` +
          `• <code>/addpromo SPIN1 1 100 6 spins</code> (لفة عجلة لـ 100 شخص لمدة 6 ساعات)\n` +
          (owner ? "" : `\n🔒 سقفك الأقصى: <b>${PROMO_MOD_MAX_PYRO} ${escapeHtml(config.tokenSymbol)}</b> أو <b>${PROMO_MOD_MAX_SPINS} لفّة</b>.`),
        { parse_mode: "HTML" }
      );
    }

    const code = parts[0].toUpperCase();
    if (!/^[A-Z0-9_-]{3,24}$/.test(code)) {
      return ctx.reply("⚠️ يجب أن يتكون الكود من 3 إلى 24 حرفاً/رقماً إنجليزياً فقط.");
    }
    const amount = Number(parts[1]);
    const maxUses = Number(parts[2]);
    const hours = parts[3] !== undefined ? Number(parts[3]) : 0;
    const rewardType = parts[4]?.toLowerCase() === "spins" ? "spins" : "pyro";

    if (!Number.isInteger(amount) || amount <= 0) {
      return ctx.reply("⚠️ قيمة المكافأة يجب أن تكون رقماً صحيحاً موجباً.");
    }
    if (!Number.isInteger(maxUses) || maxUses <= 0 || maxUses > 50000) {
      return ctx.reply("⚠️ عدد الاستخدامات يجب أن يكون رقماً صحيحاً بين 1 و50000.");
    }
    if (Number.isNaN(hours) || hours < 0 || hours > 8760) {
      return ctx.reply("⚠️ عدد الساعات غير صالح (اكتب 0 لبدون انتهاء).");
    }

    if (!owner) {
      if (rewardType === "pyro" && amount > PROMO_MOD_MAX_PYRO) {
        return ctx.reply(`🔒 سقفك الأقصى هو <b>${PROMO_MOD_MAX_PYRO} ${escapeHtml(config.tokenSymbol)}</b> للكود الواحد.`, { parse_mode: "HTML" });
      }
      if (rewardType === "spins" && amount > PROMO_MOD_MAX_SPINS) {
        return ctx.reply(`🔒 سقفك الأقصى هو <b>${PROMO_MOD_MAX_SPINS} لفّة عجلة</b> للكود الواحد.`, { parse_mode: "HTML" });
      }
    }

    const exists = await queryOne("SELECT code FROM promo_codes WHERE code = $1", [code]);
    if (exists) {
      return ctx.reply(`⚠️ الكود <code>${escapeHtml(code)}</code> موجود مسبقاً. احذفه أولاً عبر <code>/delpromo ${escapeHtml(code)}</code> أو اختر اسماً آخر.`, { parse_mode: "HTML" });
    }

    const expiresAt = hours > 0 ? Math.floor(Date.now() / 1000) + Math.floor(hours * 3600) : null;
    await execute(
      `INSERT INTO promo_codes (code, reward_type, reward_amount, max_uses, used_count, expires_at, require_ad, created_by, is_active)
       VALUES ($1, $2, $3, $4, 0, $5, 1, $6, 1)`,
      [code, rewardType, amount, maxUses, expiresAt, uid ?? null]
    );
    onPromoChanged?.();

    const rewardLabel = rewardType === "spins" ? `${amount} 🎡` : `${amount} ${escapeHtml(config.tokenSymbol)}`;
    const expiryLabel = hours > 0 ? `${hours} ساعة` : "بدون انتهاء";
    await ctx.reply(
      `✅ <b>تم إنشاء الكود الترويجي بنجاح!</b>\n` +
        `🎁 الكود: <code>${escapeHtml(code)}</code>\n` +
        `💰 المكافأة: <b>${rewardLabel}</b>\n` +
        `👥 الحد الأقصى: <b>${maxUses}</b> استخدام\n` +
        `⏳ المدة: <b>${expiryLabel}</b>`,
      { parse_mode: "HTML" }
    );

    if (!owner) {
      const modTag = ctx.from?.username ? `@${escapeHtml(ctx.from.username)}` : `<code>${uid}</code>`;
      notifyOwner(
        ctx,
        `ℹ️ <b>إشعار مساعد الأكواد</b>\n` +
          `أنشأ ${modTag} الكود <code>${escapeHtml(code)}</code>\n` +
          `• المكافأة: <b>${rewardLabel}</b> | الحد: <b>${maxUses}</b> | المدة: <b>${expiryLabel}</b>`
      );
    }
  });

  bot.command("listpromos", async (ctx) => {
    const uid = ctx.from?.id;
    if (!(await isPromoAdmin(uid))) return ctx.reply("⛔ ليس لديك صلاحية عرض الأكواد.");
    const rows = await query<{
      code: string;
      reward_type: string;
      reward_amount: number;
      max_uses: number;
      used_count: number;
      expires_at: string | null;
      is_active: number;
    }>("SELECT code, reward_type, reward_amount, max_uses, used_count, expires_at, is_active FROM promo_codes ORDER BY created_at DESC LIMIT 20");
    if (!rows.length) return ctx.reply("📭 لا توجد أكواد ترويجية حالياً.");
    const now = Math.floor(Date.now() / 1000);
    const lines = rows.map((p, i) => {
      const expired = p.expires_at ? Number(p.expires_at) <= now : false;
      const full = Number(p.used_count) >= Number(p.max_uses);
      const st = !p.is_active || expired || full ? "🔴" : "🟢";
      const rew = p.reward_type === "spins" ? `${p.reward_amount} 🎡` : `${p.reward_amount} ${escapeHtml(config.tokenSymbol)}`;
      const expTxt = p.expires_at
        ? expired
          ? "منتهي"
          : `متبقي ${Math.max(1, Math.ceil((Number(p.expires_at) - now) / 3600))} س`
        : "مفتوح";
      return `${i + 1}. ${st} <code>${escapeHtml(p.code)}</code> — <b>${rew}</b> (${p.used_count}/${p.max_uses}) | ${expTxt}`;
    });
    await ctx.reply(`🎁 <b>الأكواد الترويجية:</b>\n\n${lines.join("\n")}`, { parse_mode: "HTML" });
  });

  bot.command("delpromo", async (ctx) => {
    const uid = ctx.from?.id;
    const owner = isAdmin(uid);
    if (!owner && !(await isPromoAdmin(uid))) {
      return ctx.reply("⛔ ليس لديك صلاحية حذف الأكواد.");
    }
    const code = (ctx.match || "").trim().toUpperCase();
    if (!code) return ctx.reply("⚠️ مثال: <code>/delpromo PYRO30</code>", { parse_mode: "HTML" });
    const changes = await execute("DELETE FROM promo_codes WHERE code = $1", [code]);
    if (!changes) return ctx.reply("❌ لم يتم العثور على هذا الكود.");
    onPromoChanged?.();
    await ctx.reply(`🗑️ تم حذف الكود <code>${escapeHtml(code)}</code>.`, { parse_mode: "HTML" });
    if (!owner) {
      const modTag = ctx.from?.username ? `@${escapeHtml(ctx.from.username)}` : `<code>${uid}</code>`;
      notifyOwner(ctx, `ℹ️ <b>إشعار مساعد الأكواد</b>\nحذف ${modTag} الكود <code>${escapeHtml(code)}</code>.`);
    }
  });

  bot.command("user", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) {
      return ctx.reply(
        "⚠️ اكتب معرّف المستخدم أو اليوزرنيم:\n<code>/user 123456789</code>\n<code>/user @username</code>",
        { parse_mode: "HTML" }
      );
    }

    const u = /^\d+$/.test(raw)
      ? await queryOne<any>("SELECT * FROM users WHERE telegram_id = $1", [Number(raw)])
      : await queryOne<any>("SELECT * FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1", [raw.replace(/^@/, "")]);

    if (!u) return ctx.reply("❌ لم يتم العثور على هذا المستخدم في البوت.");

    const uid = Number(u.telegram_id);
    const [refs, wds, orders, risk] = await Promise.all([
      query<{ telegram_id: string; first_name: string; username: string | null; balance: number; ton_wallet: string | null; is_verified: number }>(
        "SELECT telegram_id, first_name, username, balance, ton_wallet, is_verified FROM users WHERE referrer_id = $1 ORDER BY balance DESC, created_at DESC",
        [uid]
      ),
      query<{ amount: number; status: string }>("SELECT amount, status FROM withdrawals WHERE telegram_id = $1", [uid]),
      queryOne<{ total: number; pyro: string }>(
        "SELECT COUNT(*)::int AS total, COALESCE(SUM(pyro_amount), 0)::bigint AS pyro FROM shop_orders WHERE telegram_id = $1 AND status = 'paid'",
        [uid]
      ),
      getUserRiskReport(uid),
    ]);

    const activeRefs = refs.filter((r) => Boolean(r.ton_wallet && r.ton_wallet.trim())).length;
    const verifiedRefs = refs.filter((r) => Boolean(r.ton_wallet && r.ton_wallet.trim() && r.is_verified)).length;
    const paidWd = wds.filter((w) => w.status === "paid").reduce((s, w) => s + Number(w.amount), 0);
    const pendWd = wds.filter((w) => w.status === "pending").reduce((s, w) => s + Number(w.amount), 0);
    const sym = escapeHtml(config.tokenSymbol);
    const uTag = u.username ? `@${escapeHtml(u.username)}` : "بدون يوزر";
    const walletTxt = u.ton_wallet ? `<code>${escapeHtml(u.ton_wallet)}</code>` : "غير مربوطة";
    const riskReasons = risk.reasons.length ? ` (${escapeHtml(risk.reasons.join("، "))})` : "";

    let msg =
      `👤 <b>تفاصيل المستخدم</b>\n` +
      `• الاسم: <b>${escapeHtml(u.first_name || "مستخدم")}</b> (${uTag})\n` +
      `• الـ ID: <code>${uid}</code>\n` +
      `• الحالة: ${u.is_banned ? "🚫 محظور" : "🟢 نشط"}\n` +
      `• التوثيق: ${u.is_verified ? "✅ موثّق" : "⏳ غير موثّق"}\n` +
      `• المحفظة: ${walletTxt}\n` +
      `• رصيد ${sym}: <b>${Number(u.balance || 0).toLocaleString()} ${sym}</b>\n` +
      `• رصيد GRAM: <b>${fmtGram(u.gram_balance_nano || 0)} GRAM</b>\n` +
      `• لفات العجلة: <b>${Number(u.spin_tickets || 0)} 🎡</b>\n` +
      `• المسحوب: <b>${paidWd.toLocaleString()} ${sym}</b> (معلّق: ${pendWd.toLocaleString()})\n` +
      `• مشتريات المتجر: <b>${orders?.total ?? 0}</b> (${Number(orders?.pyro ?? 0).toLocaleString()} ${sym})\n` +
      `• المُحيل: ${u.referrer_id ? `<code>${escapeHtml(String(u.referrer_id))}</code>` : "لا يوجد"}\n` +
      `• 📊 مؤشر الخطر: <b>${risk.level} (${risk.score}/100)</b>${riskReasons}\n\n` +
      `👥 <b>الإحالات (${refs.length})</b> — نشطة: <b>${activeRefs}</b> | موثّقة: <b>${verifiedRefs}</b>\n`;

    if (!refs.length) {
      msg += "لا توجد إحالات لهذا المستخدم.";
    } else {
      const shown = refs.slice(0, 25);
      msg += shown
        .map((r, i) => {
          const st = r.is_verified ? "🛡️" : r.ton_wallet ? "✅" : "⏳";
          const rTag = r.username ? `@${escapeHtml(r.username)}` : `<code>${r.telegram_id}</code>`;
          return `${i + 1}. ${st} <b>${escapeHtml(r.first_name || "مستخدم")}</b> (${rTag}) — <b>${Number(r.balance || 0).toLocaleString()} ${sym}</b>`;
        })
        .join("\n");
      if (refs.length > 25) {
        msg += `\n... و<b>${refs.length - 25}</b> إحالة أخرى.`;
      }
    }

    await ctx.reply(msg, { parse_mode: "HTML" });
  });

  bot.command("backup", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    await ctx.reply("⏳ جاري تجهيز النسخة الاحتياطية لقاعدة البيانات...");
    const safeQuery = async (sql: string) => {
      try {
        return await query<any>(sql);
      } catch {
        return [];
      }
    };
    const [
      users, withdrawals, shop_orders, tasks, user_tasks, announcements, app_settings,
      spin_history, promo_codes, promo_redemptions, promo_admins,
      gram_deposits, gram_withdrawals, game_rounds, pvp_rooms,
    ] = await Promise.all([
      safeQuery("SELECT * FROM users ORDER BY created_at ASC"),
      safeQuery("SELECT * FROM withdrawals ORDER BY id ASC"),
      safeQuery("SELECT * FROM shop_orders ORDER BY id ASC"),
      safeQuery("SELECT * FROM tasks"),
      safeQuery("SELECT * FROM user_tasks"),
      safeQuery("SELECT * FROM announcements ORDER BY id ASC"),
      safeQuery("SELECT * FROM app_settings"),
      safeQuery("SELECT * FROM spin_history ORDER BY id ASC"),
      safeQuery("SELECT * FROM promo_codes ORDER BY created_at ASC"),
      safeQuery("SELECT * FROM promo_redemptions ORDER BY redeemed_at ASC"),
      safeQuery("SELECT * FROM promo_admins ORDER BY added_at ASC"),
      safeQuery("SELECT * FROM gram_deposits ORDER BY id ASC"),
      safeQuery("SELECT * FROM gram_withdrawals ORDER BY id ASC"),
      safeQuery("SELECT * FROM game_rounds ORDER BY id ASC"),
      safeQuery("SELECT * FROM pvp_rooms ORDER BY id ASC"),
    ]);
    const payload = {
      exportedAt: new Date().toISOString(),
      counts: {
        users: users.length,
        withdrawals: withdrawals.length,
        shop_orders: shop_orders.length,
        tasks: tasks.length,
        spin_history: spin_history.length,
        promo_codes: promo_codes.length,
        gram_deposits: gram_deposits.length,
        gram_withdrawals: gram_withdrawals.length,
        game_rounds: game_rounds.length,
        pvp_rooms: pvp_rooms.length,
      },
      data: {
        users, withdrawals, shop_orders, tasks, user_tasks, announcements, app_settings,
        spin_history, promo_codes, promo_redemptions, promo_admins,
        gram_deposits, gram_withdrawals, game_rounds, pvp_rooms,
      },
    };
    const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
    const day = new Date().toISOString().slice(0, 10);
    await ctx.replyWithDocument(new InputFile(jsonBuf, `pyro-backup-${day}.json`), {
      caption:
        `💾 <b>نسخة احتياطية كاملة (${day})</b>\n` +
        `👥 المستخدمون: <b>${users.length}</b>\n` +
        `💸 السحوبات: <b>${withdrawals.length}</b>\n` +
        `💎 إيداعات/سحوبات GRAM: <b>${gram_deposits.length} / ${gram_withdrawals.length}</b>\n` +
        `🎮 جولات الألعاب: <b>${game_rounds.length}</b>\n` +
        `🎁 الأكواد: <b>${promo_codes.length}</b>`,
      parse_mode: "HTML",
    });
  });

  bot.command("restore", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const doc = ctx.message?.reply_to_message?.document || ctx.message?.document;
    if (!doc?.file_id) {
      return ctx.reply("⚠️ أرسل ملف النسخة الاحتياطية <code>.json</code> واكتب <code>/restore</code> في الوصف، أو اعمل <b>رد (Reply)</b> على رسالة الملف بـ <code>/restore</code>.", { parse_mode: "HTML" });
    }
    try {
      await runRestoreFromFile(ctx, doc.file_id, onPromoChanged);
    } catch (e: any) {
      await ctx.reply(`❌ فشلت الاستعادة:\n<code>${escapeHtml(e?.message || "Unknown error")}</code>`, { parse_mode: "HTML" });
    }
  });

  bot.on("message:document", async (ctx) => {
    const caption = (ctx.message.caption || "").trim();
    if (!caption.startsWith("/restore")) return;
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    try {
      await runRestoreFromFile(ctx, ctx.message.document.file_id, onPromoChanged);
    } catch (e: any) {
      await ctx.reply(`❌ فشلت الاستعادة:\n<code>${escapeHtml(e?.message || "Unknown error")}</code>`, { parse_mode: "HTML" });
    }
  });

  bot.command("verify", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const targetId = Number(ctx.match?.trim());
    if (!targetId) return ctx.reply("⚠️ اكتب معرّف المستخدم: <code>/verify 123456789</code>", { parse_mode: "HTML" });
    const updated = await execute("UPDATE users SET is_verified = 1 WHERE telegram_id = $1", [targetId]);
    if (!updated) return ctx.reply("❌ لم يتم العثور على هذا المستخدم في البوت.");
    await ctx.reply(`✅ تم توثيق المستخدم <code>${targetId}</code> بنجاح.`, { parse_mode: "HTML" });
    ctx.api.sendMessage(targetId, "✅ <b>تم توثيق حسابك بنجاح!</b>\nأصبحت الآن مؤهلاً للسحب في التطبيق.", { parse_mode: "HTML" }).catch(() => {});
  });

  bot.command("withdraws", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const rows = await query<{ id: number; telegram_id: string; wallet_address: string; amount: number }>(
      "SELECT id, telegram_id, wallet_address, amount FROM withdrawals WHERE status = 'pending' ORDER BY id ASC LIMIT 10"
    );
    if (!rows.length) return ctx.reply("📭 لا توجد طلبات سحب معلّقة حالياً.");
    for (const r of rows) {
      const risk = await getUserRiskReport(String(r.telegram_id));
      const kb = new InlineKeyboard()
        .text("✅ تم الدفع", `w_paid_${r.id}`)
        .text("❌ رفض وإرجاع", `w_reject_${r.id}`);
      await ctx.reply(
        `💸 <b>طلب #${r.id}</b> — <b>${Number(r.amount).toLocaleString()} ${escapeHtml(config.tokenSymbol)}</b>\n` +
          `👤 ID: <code>${escapeHtml(String(r.telegram_id))}</code>\n` +
          `📊 الخطر: <b>${risk.level} (${risk.score}/100)</b> — إحالات: ${risk.total} (خاملة: ${risk.zeroMine})\n` +
          `👛 <code>${escapeHtml(r.wallet_address)}</code>`,
        { parse_mode: "HTML", reply_markup: kb }
      );
    }
  });

  bot.command("myid", async (ctx) => {
    await ctx.reply(`🆔 معرّفك هو: <code>${ctx.from?.id}</code>`, { parse_mode: "HTML" });
  });

  bot.command("stats", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const u = await queryOne<{
      total_users: number;
      verified_users: number;
      wallet_users: number;
      banned_users: number;
      total_balance: string;
      total_gram_nano: string;
    }>(
      `SELECT COUNT(*)::int AS total_users,
              COUNT(*) FILTER (WHERE is_verified = 1)::int AS verified_users,
              COUNT(*) FILTER (WHERE ton_wallet IS NOT NULL)::int AS wallet_users,
              COUNT(*) FILTER (WHERE COALESCE(is_banned, 0) = 1)::int AS banned_users,
              COALESCE(SUM(balance), 0)::bigint AS total_balance,
              COALESCE(SUM(gram_balance_nano), 0)::bigint AS total_gram_nano
       FROM users`
    );
    const t = await queryOne<{ total: number }>("SELECT COUNT(*)::int AS total FROM tasks");
    const bannedLine = (u?.banned_users ?? 0) > 0 ? `\n🚫 المحظورون: <b>${u?.banned_users}</b>` : "";
    await ctx.reply(
      `📊 <b>إحصائيات البوت:</b>\n\n` +
        `👥 إجمالي المستخدمين: <b>${u?.total_users ?? 0}</b>\n` +
        `🛡️ الموثقون: <b>${u?.verified_users ?? 0}</b>\n` +
        `👛 المحافظ المربوطة: <b>${u?.wallet_users ?? 0}</b>${bannedLine}\n` +
        `💰 إجمالي أرصدة ${escapeHtml(config.tokenSymbol)}: <b>${Number(u?.total_balance ?? 0).toLocaleString("en-US")}</b>\n` +
        `💎 إجمالي أرصدة GRAM: <b>${fmtGram(u?.total_gram_nano ?? 0)} GRAM</b>\n` +
        `📋 عدد المهام: <b>${t?.total ?? 0}</b>`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("broadcast", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const msg = ctx.match?.trim();
    if (!msg) return ctx.reply(`📢 مثال:\n<code>/broadcast مرحباً بالجميع!</code>`, { parse_mode: "HTML" });
    const users = await query<{ telegram_id: string }>("SELECT telegram_id FROM users WHERE COALESCE(is_banned, 0) = 0");
    await ctx.reply(`⏳ جاري الإرسال إلى <b>${users.length}</b> مستخدم...`, { parse_mode: "HTML" });
    let sent = 0, failed = 0;
    for (const u of users) {
      try { await ctx.api.sendMessage(Number(u.telegram_id), msg); sent++; } catch { failed++; }
      await new Promise((r) => setTimeout(r, 50));
    }
    await ctx.reply(`✅ <b>انتهى البث!</b>\n📨 وصل إلى: <b>${sent}</b>\n❌ فشل: <b>${failed}</b>`, { parse_mode: "HTML" });
  });

  bot.command("setlaunch", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const val = ctx.match?.trim();
    if (!val) return ctx.reply(`📅 مثال:\n<code>/setlaunch 2027-03-01</code>\nأو اكتب <code>/setlaunch soon</code>`, { parse_mode: "HTML" });
    await execute(
      `INSERT INTO app_settings (key, value) VALUES ('launch_date', $1) ON CONFLICT (key) DO UPDATE SET value = $1`,
      [val]
    );
    await ctx.reply(`✅ تم تحديث موعد الإطلاق إلى: <code>${escapeHtml(val)}</code>`, { parse_mode: "HTML" });
  });

  bot.command("postupdate", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) return ctx.reply(`📰 مثال:\n<code>/postupdate شراكة جديدة | تم إطلاق المرحلة الثانية بنجاح!</code>`, { parse_mode: "HTML" });
    const [title, body] = raw.split("|").map((s) => s.trim());
    if (!title) return ctx.reply("⚠️ اكتب العنوان أولاً.");
    await execute("INSERT INTO announcements (title, body) VALUES ($1, $2)", [title, body || ""]);
    await ctx.reply(`✅ تم نشر التحديث في صفحة الإيردروب بنجاح!`);
  });

  bot.command("listupdates", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const rows = await query<{ id: number; title: string }>("SELECT id, title FROM announcements ORDER BY id DESC LIMIT 15");
    if (!rows.length) return ctx.reply("📭 لا توجد إعلانات حالياً.");
    await ctx.reply(rows.map((r) => `🆔 <code>${r.id}</code> — <b>${escapeHtml(r.title)}</b>`).join("\n"), { parse_mode: "HTML" });
  });

  bot.command("delupdate", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const id = Number(ctx.match?.trim());
    if (!id) return ctx.reply("⚠️ اكتب رقم الإعلان: <code>/delupdate 1</code>", { parse_mode: "HTML" });
    const c = await execute("DELETE FROM announcements WHERE id = $1", [id]);
    await ctx.reply(c ? `🗑️ تم حذف الإعلان رقم ${id}.` : "❌ لم يتم العثور على الإعلان.");
  });

  bot.command("addtask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) return ctx.reply(`📝 <code>/addtask العنوان | المكافأة | once/daily | الرابط | yes/no</code>`, { parse_mode: "HTML" });
    const [title, rewardStr, typeRaw, urlRaw, verifyRaw] = raw.split("|").map((s) => s.trim());
    const reward = Number(rewardStr);
    if (!title || !Number.isInteger(reward) || reward <= 0) return ctx.reply("⚠️ تأكد من العنوان والمكافأة.");
    const type = typeRaw === "daily" ? "daily" : "once";
    const url = urlRaw || "";
    const verify = verifyRaw?.toLowerCase() === "yes" ? 1 : 0;
    const id = `task_${Date.now()}`;
    await execute(
      `INSERT INTO tasks (id, title, description, reward, type, url, verify_telegram) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, title, "", reward, type, url, verify]
    );
    await ctx.reply(`✅ <b>تمت إضافة المهمة!</b>\n🆔 <code>${id}</code>\n📌 ${escapeHtml(title)} (+${reward})`, { parse_mode: "HTML" });
  });

  bot.command("listtasks", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const tasks = await query<{ id: string; title: string; reward: number; type: string }>("SELECT id, title, reward, type FROM tasks");
    if (!tasks.length) return ctx.reply("📭 لا توجد مهام حالياً.");
    await ctx.reply(tasks.map((t, i) => `${i + 1}. <b>${escapeHtml(t.title)}</b> (+${t.reward})\n   🆔 <code>${escapeHtml(t.id)}</code>`).join("\n\n"), { parse_mode: "HTML" });
  });

  bot.command("deltask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const taskId = ctx.match?.trim();
    if (!taskId) return ctx.reply("⚠️ اكتب معرّف المهمة: <code>/deltask task_123</code>", { parse_mode: "HTML" });
    const changes = await execute("DELETE FROM tasks WHERE id = $1", [taskId]);
    await ctx.reply(changes ? `🗑️ تم حذف المهمة <code>${escapeHtml(taskId)}</code>.` : "❌ لم يتم العثور على المهمة.", { parse_mode: "HTML" });
  });

  return bot;
}
