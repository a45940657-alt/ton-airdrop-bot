import { createBot } from "./bot";
import { config } from "./config";
import { createServer } from "./server";

async function main() {
  const app = createServer();
  app.listen(config.port, () => {
    console.log(`🌐 Mini App & API running on http://localhost:${config.port}`);
  });

  const bot = createBot();
  await bot.start();
  console.log(`🤖 Telegram bot started for ${config.tokenName} (${config.tokenSymbol})`);
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
