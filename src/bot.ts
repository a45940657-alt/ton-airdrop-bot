import { Bot, InlineKeyboard } from "grammy";
import { config } from "./config";
import db from "./db";

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function createBot() {
  if (!config.botToken) {
    throw new Error("BOT_TOKEN is missing in .env");
  }

  const bot = new Bot(config.botToken);

  bot.catch((err) => {
    console.error("Bot handler error:", err);
  });

  bot.command("start", async (ctx) => {
    const user = ctx.from;
    if (!user) return;

    const payload = ctx.match?.trim();
    let referrerId: number | null = null;
    if (payload && payload.startsWith("ref_")) {
      const parsed = Number(payload.replace("ref_", ""));
      if (!Number.isNaN(parsed) && parsed !== user.id) {
        referrerId = parsed;
      }
    }

    const existing = db
      .prepare("SELECT telegram_id FROM users WHERE telegram_id = ?")
      .get(user.id);

    if (!existing) {
      const initialBalance = referrerId ? config.referralBonusInvitee : 0;
      db.prepare(
        `INSERT INTO users (telegram_id, username, first_name, balance, referrer_id)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        user.id,
        user.username || null,
        user.first_name || "مستخدم",
        initialBalance,
        referrerId
      );

      if (referrerId) {
        db.prepare(
          "UPDATE users SET balance = balance + ? WHERE telegram_id = ?"
        ).run(config.referralBonusInviter, referrerId);
      }
    }

    const keyboard = new InlineKeyboard()
      .webApp(`🚀 افتح تطبيق ${config.tokenName}`, config.webappUrl)
      .row()
      .text("💰 رصيدي", "my_balance")
      .text("👥 رابط الإحالة", "my_ref");

    const safeName = escapeHtml(user.first_name || "مستخدم");
    await ctx.reply(
      `أهلاً بك يا ${safeName} في بوت <b>${escapeHtml(config.tokenName)} (${escapeHtml(config.tokenSymbol)})</b>!\n\n` +
        `⛏️ ابدأ التعدين اليومي، أنجز المهام، وادعُ أصدقاءك لجمع المزيد من النقاط قبل الإطلاق على شبكة TON.`,
      { parse_mode: "HTML", reply_markup: keyboard }
    );
  });

  bot.callbackQuery("my_balance", async (ctx) => {
    const row = db
      .prepare("SELECT balance, ton_wallet FROM users WHERE telegram_id = ?")
      .get(ctx.from.id) as { balance: number; ton_wallet: string | null } | undefined;

    const balance = row?.balance ?? 0;
    const walletText = row?.ton_wallet
      ? `\n🔗 المحفظة: <code>${escapeHtml(row.ton_wallet)}</code>`
      : "\n⚠️ لم يتم ربط محفظة TON بعد.";
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `💰 رصيدك الحالي: <b>${balance} ${escapeHtml(config.tokenSymbol)}</b>${walletText}`,
      { parse_mode: "HTML" }
    );
  });

  bot.callbackQuery("my_ref", async (ctx) => {
    const botInfo = await ctx.api.getMe();
    const link = `https://t.me/${botInfo.username}?start=ref_${ctx.from.id}`;
    const countRow = db
      .prepare("SELECT COUNT(*) as total FROM users WHERE referrer_id = ?")
      .get(ctx.from.id) as { total: number };

    await ctx.answerCallbackQuery();
    await ctx.reply(
      `👥 عدد أصدقائك المدعوين: <b>${countRow.total}</b>\n` +
        `🎁 تحصل على <b>${config.referralBonusInviter} ${escapeHtml(config.tokenSymbol)}</b> لكل صديق!\n\n` +
        `رابط الإحالة الخاص بك:\n<code>${link}</code>`,
      { parse_mode: "HTML" }
    );
  });

  return bot;
}
