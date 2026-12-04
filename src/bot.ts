import { Bot, InlineKeyboard } from "grammy";
import { config } from "./config";
import { execute, query, queryOne } from "./db";

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isAdmin(userId?: number) {
  const adminId = Number(process.env.ADMIN_TELEGRAM_ID || 0);
  return Boolean(adminId && userId === adminId);
}

export function createBot() {
  if (!config.botToken) throw new Error("BOT_TOKEN is missing in .env");
  const bot = new Bot(config.botToken);

  bot.catch((err) => console.error("Bot handler error:", err));

  bot.command("start", async (ctx) => {
    const user = ctx.from;
    if (!user) return;

    const payload = ctx.match?.trim();
    let referrerId: number | null = null;
    if (payload && payload.startsWith("ref_")) {
      const parsed = Number(payload.replace("ref_", ""));
      if (!Number.isNaN(parsed) && parsed !== user.id) referrerId = parsed;
    }

    const existing = await queryOne("SELECT telegram_id FROM users WHERE telegram_id = $1", [user.id]);
    if (!existing) {
      const initialBalance = referrerId ? config.referralBonusInvitee : 0;
      await execute(
        `INSERT INTO users (telegram_id, username, first_name, balance, referrer_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (telegram_id) DO NOTHING`,
        [user.id, user.username || null, user.first_name || "مستخدم", initialBalance, referrerId]
      );
      if (referrerId) {
        await execute("UPDATE users SET balance = balance + $1 WHERE telegram_id = $2", [
          config.referralBonusInviter,
          referrerId,
        ]);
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
    const row = await queryOne<{ balance: number; ton_wallet: string | null }>(
      "SELECT balance, ton_wallet FROM users WHERE telegram_id = $1",
      [ctx.from.id]
    );
    const balance = Number(row?.balance ?? 0);
    const walletText = row?.ton_wallet
      ? `\n🔗 المحفظة: <code>${escapeHtml(row.ton_wallet)}</code>`
      : "\n⚠️ لم يتم ربط محفظة TON بعد.";
    await ctx.answerCallbackQuery();
    await ctx.reply(`💰 رصيدك الحالي: <b>${balance} ${escapeHtml(config.tokenSymbol)}</b>${walletText}`, {
      parse_mode: "HTML",
    });
  });

  bot.callbackQuery("my_ref", async (ctx) => {
    const botInfo = await ctx.api.getMe();
    const link = `https://t.me/${botInfo.username}?start=ref_${ctx.from.id}`;
    const countRow = await queryOne<{ total: number }>(
      "SELECT COUNT(*)::int AS total FROM users WHERE referrer_id = $1",
      [ctx.from.id]
    );
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `👥 عدد أصدقائك المدعوين: <b>${countRow?.total ?? 0}</b>\n` +
        `🎁 تحصل على <b>${config.referralBonusInviter} ${escapeHtml(config.tokenSymbol)}</b> لكل صديق!\n\n` +
        `رابط الإحالة الخاص بك:\n<code>${link}</code>`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("myid", async (ctx) => {
    await ctx.reply(`🆔 معرّفك هو: <code>${ctx.from?.id}</code>`, { parse_mode: "HTML" });
  });

  bot.command("addtask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const raw = ctx.match?.trim();
    if (!raw) {
      return ctx.reply(
        `📝 <b>طريقة إضافة مهمة جديدة:</b>\n<code>/addtask العنوان | المكافأة | النوع | الرابط | تحقق</code>\n` +
          `• <b>النوع:</b> <code>once</code> أو <code>daily</code>\n• <b>تحقق:</b> <code>yes</code> أو <code>no</code>`,
        { parse_mode: "HTML" }
      );
    }
    const [title, rewardStr, typeRaw, urlRaw, verifyRaw] = raw.split("|").map((s) => s.trim());
    const reward = Number(rewardStr);
    if (!title || !Number.isInteger(reward) || reward <= 0) {
      return ctx.reply("⚠️ تأكد من كتابة العنوان والمكافأة كرقم صحيح.");
    }
    const type = typeRaw === "daily" ? "daily" : "once";
    const url = urlRaw || "";
    const verify = verifyRaw?.toLowerCase() === "yes" ? 1 : 0;
    const id = `task_${Date.now()}`;

    await execute(
      `INSERT INTO tasks (id, title, description, reward, type, url, verify_telegram)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, title, "", reward, type, url, verify]
    );
    await ctx.reply(
      `✅ <b>تمت إضافة المهمة وحفظها بشكل دائم!</b>\n🆔 <code>${id}</code>\n📌 ${escapeHtml(title)} (+${reward})`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("listtasks", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const tasks = await query<{ id: string; title: string; reward: number; type: string; verify_telegram: number }>(
      "SELECT id, title, reward, type, verify_telegram FROM tasks"
    );
    if (!tasks.length) return ctx.reply("📭 لا توجد مهام حالياً.");
    const lines = tasks.map(
      (t, i) => `${i + 1}. <b>${escapeHtml(t.title)}</b> (+${t.reward})\n   🆔 <code>${escapeHtml(t.id)}</code> | ${t.type}`
    );
    await ctx.reply(`📋 <b>قائمة المهام:</b>\n\n${lines.join("\n\n")}`, { parse_mode: "HTML" });
  });

  bot.command("deltask", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const taskId = ctx.match?.trim();
    if (!taskId) return ctx.reply("⚠️ اكتب معرّف المهمة: <code>/deltask task_123</code>", { parse_mode: "HTML" });
    const changes = await execute("DELETE FROM tasks WHERE id = $1", [taskId]);
    if (changes === 0) return ctx.reply("❌ لم يتم العثور على مهمة بهذا المعرّف.");
    await ctx.reply(`🗑️ تم حذف المهمة <code>${escapeHtml(taskId)}</code>.`, { parse_mode: "HTML" });
  });

  return bot;
                              }
