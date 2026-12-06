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
        `⛏️ ابدأ التعدين اليومي، أنجز المهام، وادعُ أصدقاءك لجمع المزيد من النقاط قبل الإطلاق على شبكة TON.`,
      { parse_mode: "HTML", reply_markup: keyboard }
    );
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

  bot.command("stats", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const u = await queryOne<{ total_users: number; verified_users: number; wallet_users: number; total_balance: string }>(
      `SELECT COUNT(*)::int AS total_users, COUNT(*) FILTER (WHERE is_verified = 1)::int AS verified_users,
       COUNT(*) FILTER (WHERE ton_wallet IS NOT NULL)::int AS wallet_users, COALESCE(SUM(balance), 0)::bigint AS total_balance FROM users`
    );
    const t = await queryOne<{ total: number }>("SELECT COUNT(*)::int AS total FROM tasks");
    await ctx.reply(
      `📊 <b>إحصائيات البوت:</b>\n\n` +
        `👥 إجمالي المستخدمين: <b>${u?.total_users ?? 0}</b>\n` +
        `🛡️ الموثقون (0.05 TON): <b>${u?.verified_users ?? 0}</b>\n` +
        `👛 المحافظ المربوطة: <b>${u?.wallet_users ?? 0}</b>\n` +
        `💰 إجمالي الأرصدة: <b>${Number(u?.total_balance ?? 0).toLocaleString("en-US")} ${escapeHtml(config.tokenSymbol)}</b>\n` +
        `📋 عدد المهام: <b>${t?.total ?? 0}</b>`,
      { parse_mode: "HTML" }
    );
  });

  bot.command("broadcast", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ هذا الأمر مخصص للمشرف فقط.");
    const msg = ctx.match?.trim();
    if (!msg) return ctx.reply(`📢 مثال:\n<code>/broadcast مرحباً بالجميع!</code>`, { parse_mode: "HTML" });
    const users = await query<{ telegram_id: string }>("SELECT telegram_id FROM users");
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
