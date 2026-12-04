import { Bot, InlineKeyboard } from "grammy";
import { config } from "./config";
import db from "./db";

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isAdmin(userId?: number): boolean {
  const adminId = Number(process.env.ADMIN_TELEGRAM_ID || 0);
  return Boolean(adminId && userId === adminId);
}

function parseChannelFromUrl(url: string): string | null {
  const match = url.match(/t\.me\/([a-zA-Z0-9_]+)/i);
  return match ? match[1] : null;
}

export function createBot() {
  if (!config.botToken) {
    throw new Error("BOT_TOKEN is missing in .env");
  }

  const bot = new Bot(config.botToken);

  bot.catch((err) => {
    console.error("Bot handler error:", err);
  });

  bot.command("myid", async (ctx) => {
    if (!ctx.from) return;
    await ctx.reply(`معرّف حسابك (Telegram ID):\n<code>${ctx.from.id}</code>`, {
      parse_mode: "HTML",
    });
  });

  bot.command("addtask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;

    const raw = ctx.match?.trim();
    if (!raw) {
      await ctx.reply(
        `📝 <b>طريقة إضافة مهمة جديدة:</b>\n` +
          `أرسل الأمر بهذا الشكل (افصل بين الخانات بعلامة <code>|</code>):\n\n` +
          `<code>/addtask العنوان | المكافأة | النوع | الرابط | تحقق</code>\n\n` +
          `• <b>النوع:</b> <code>once</code> (مرة واحدة) أو <code>daily</code> (يومي)\n` +
          `• <b>تحقق:</b> <code>yes</code> (لقنوات/مجموعات تيليجرام) أو <code>no</code> (للمواقع ويوتيوب وإكس)\n\n` +
          `<b>مثال قناة تيليجرام:</b>\n` +
          `<code>/addtask انضم لقناتنا | 500 | once | https://t.me/my_channel | yes</code>\n\n` +
          `<b>مثال رابط خارجي:</b>\n` +
          `<code>/addtask تابعنا على إكس | 300 | once | https://x.com/my_page | no</code>`,
        { parse_mode: "HTML" }
      );
      return;
    }

    const parts = raw.split("|").map((p) => p.trim());
    if (parts.length < 4) {
      await ctx.reply("⚠️ الصيغة ناقصة. أرسل <code>/addtask</code> بدون نص لرؤية المثال.", {
        parse_mode: "HTML",
      });
      return;
    }

    const title = parts[0];
    const reward = Number(parts[1]);
    const type = parts[2] === "daily" ? "daily" : "once";
    const url = parts[3];
    const verifyFlag = ["yes", "نعم", "1", "true"].includes((parts[4] || "").toLowerCase())
      ? 1
      : 0;
    const channelUsername = verifyFlag ? parseChannelFromUrl(url) : null;

    if (!title || Number.isNaN(reward) || reward <= 0) {
      await ctx.reply("⚠️ تأكد من كتابة العنوان والمكافأة كرقم صحيح.");
      return;
    }

    const id = `task_${Date.now()}`;
    db.prepare(
      `INSERT INTO tasks (id, title, reward, type, url, verify_telegram, channel_username)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, title, reward, type, url, verifyFlag, channelUsername);

    await ctx.reply(
      `✅ <b>تمت إضافة المهمة بنجاح!</b>\n` +
        `• المعرّف: <code>${id}</code>\n` +
        `• العنوان: ${escapeHtml(title)}\n` +
        `• المكافأة: <b>${reward} ${escapeHtml(config.tokenSymbol)}</b>\n` +
        `• التحقق التلقائي من تيليجرام: ${verifyFlag ? "مفعّل ✅" : "غير مفعّل"}`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("listtasks", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const tasks = db
      .prepare("SELECT id, title, reward, type, verify_telegram FROM tasks")
      .all() as any[];

    if (!tasks.length) {
      await ctx.reply("لا توجد مهام حالياً.");
      return;
    }

    const lines = tasks.map(
      (t) =>
        `• <b>${escapeHtml(t.title)}</b> (${t.reward} ${escapeHtml(config.tokenSymbol)})\n` +
        `  المعرّف: <code>${escapeHtml(t.id)}</code> | النوع: ${t.type} | تحقق تيليجرام: ${t.verify_telegram ? "✅" : "❌"}`
    );
    await ctx.reply(`📋 <b>قائمة المهام:</b>\n\n${lines.join("\n\n")}`, {
      parse_mode: "HTML",
    });
  });

  bot.command("deltask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return;
    const id = ctx.match?.trim();
    if (!id) {
      await ctx.reply("أرسل معرّف المهمة للحذف، مثال:\n<code>/deltask task_123456</code>", {
        parse_mode: "HTML",
      });
      return;
    }

    const info = db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    db.prepare("DELETE FROM user_tasks WHERE task_id = ?").run(id);

    if (info.changes === 0) {
      await ctx.reply("⚠️ لم يتم العثور على مهمة بهذا المعرّف.");
      return;
    }
    await ctx.reply(`🗑️ تم حذف المهمة <code>${escapeHtml(id)}</code> بنجاح.`, {
      parse_mode: "HTML",
    });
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
