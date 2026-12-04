import { Bot, InlineKeyboard } from "grammy";
import { config } from "./config";
import db from "./db";

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isAdmin(userId?: number) {
  const adminId = Number(process.env.ADMIN_TELEGRAM_ID || 0);
  return Boolean(adminId && userId === adminId);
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

  bot.command("myid", async (ctx) => {
    await ctx.reply(`🆔 معرّفك هو: <code>${ctx.from?.id}</code>`, {
      parse_mode: "HTML",
    });
  });

  bot.command("addtask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    }

    const raw = ctx.match?.trim();
    if (!raw) {
      return ctx.reply(
        `📝 <b>طريقة إضافة مهمة جديدة:</b>\n` +
          `أرسل الأمر بهذا الشكل (افصل بين الخانات بعلامة <code>|</code>):\n\n` +
          `<code>/addtask العنوان | المكافأة | النوع | الرابط | تحقق</code>\n\n` +
          `• <b>النوع:</b> <code>once</code> (مرة واحدة) أو <code>daily</code> (يومي)\n` +
          `• <b>تحقق:</b> <code>yes</code> (لقنوات/مجموعات تيليجرام) أو <code>no</code> (للمواقع ويوتيوب وإكس)`,
        { parse_mode: "HTML" }
      );
    }

    const parts = raw.split("|").map((s) => s.trim());
    const [title, rewardStr, typeRaw, urlRaw, verifyRaw] = parts;
    const reward = Number(rewardStr);

    if (!title || !Number.isInteger(reward) || reward <= 0) {
      return ctx.reply("⚠️ تأكد من كتابة العنوان والمكافأة كرقم صحيح.");
    }

    const type = typeRaw === "daily" ? "daily" : "once";
    const url = urlRaw || "";
    const verify = verifyRaw?.toLowerCase() === "yes" ? 1 : 0;
    const id = `task_${Date.now()}`;

    db.prepare(
      `INSERT INTO tasks (id, title, description, reward, type, url, verify_telegram)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, title, "", reward, type, url, verify);

    await ctx.reply(
      `✅ <b>تمت إضافة المهمة بنجاح!</b>\n\n` +
        `🆔 المعرّف: <code>${id}</code>\n` +
        `📌 العنوان: ${escapeHtml(title)}\n` +
        `🎁 المكافأة: <b>${reward} ${escapeHtml(config.tokenSymbol)}</b>\n` +
        `🔁 النوع: <code>${type}</code>\n` +
        `✔️ تحقق تيليجرام: <b>${verify ? "نعم" : "لا"}</b>`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("listtasks", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    }

    const tasks = db
      .prepare("SELECT id, title, reward, type, verify_telegram FROM tasks")
      .all() as Array<{
      id: string;
      title: string;
      reward: number;
      type: string;
      verify_telegram: number;
    }>;

    if (!tasks.length) {
      return ctx.reply("📭 لا توجد مهام حالياً.");
    }

    const lines = tasks.map(
      (t, i) =>
        `${i + 1}. <b>${escapeHtml(t.title)}</b> (+${t.reward})\n` +
        `   🆔 <code>${escapeHtml(t.id)}</code> | ${t.type} | تحقق: ${t.verify_telegram ? "نعم" : "لا"}`
    );

    await ctx.reply(`📋 <b>قائمة المهام الحالية:</b>\n\n${lines.join("\n\n")}`, {
      parse_mode: "HTML",
    });
  });

  bot.command("deltask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    }

    const taskId = ctx.match?.trim();
    if (!taskId) {
      return ctx.reply("⚠️ اكتب معرّف المهمة بعد الأمر، مثال:\n<code>/deltask task_123456</code>", {
        parse_mode: "HTML",
      });
    }

    const info = db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId);
    if (info.changes === 0) {
      return ctx.reply("❌ لم يتم العثور على مهمة بهذا المعرّف.");
    }

    await ctx.reply(`🗑️ تم حذف المهمة <code>${escapeHtml(taskId)}</code> بنجاح.`, {
      parse_mode: "HTML",
    });
  });

  return bot;
        }
