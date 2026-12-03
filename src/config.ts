import dotenv from "dotenv";
dotenv.config();

export const config = {
  botToken: process.env.BOT_TOKEN || "",
  webappUrl: process.env.WEBAPP_URL || "http://localhost:3000",
  port: Number(process.env.PORT || 3000),
  tokenName: process.env.TOKEN_NAME || "TempCoin",
  tokenSymbol: process.env.TOKEN_SYMBOL || "TEMP",
  miningReward: Number(process.env.MINING_REWARD || 50),
  miningCooldownSeconds: Number(process.env.MINING_COOLDOWN_SECONDS || 3600),
  referralBonusInviter: Number(process.env.REFERRAL_BONUS_INVITER || 100),
  referralBonusInvitee: Number(process.env.REFERRAL_BONUS_INVITEE || 50),
  channelUsername: process.env.TELEGRAM_CHANNEL_USERNAME || "",
};
