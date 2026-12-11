import 'dotenv/config';
import { Bot } from 'grammy';
import { getEnv } from '../src/lib/env.ts';

async function main() {
  const env = getEnv();

  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing.');
  }
  if (!env.TELEGRAM_WEBHOOK_SECRET) {
    throw new Error('TELEGRAM_WEBHOOK_SECRET is missing.');
  }
  if (!env.APP_URL || !env.APP_URL.startsWith('https://')) {
    throw new Error('APP_URL must be set to your public https:// service URL.');
  }

  const baseUrl = env.APP_URL.replace(/\/+$/, '');
  const webhookUrl = `${baseUrl}/api/telegram/webhook`;

  const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

  await bot.api.setWebhook(webhookUrl, {
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false,
  });

  await bot.api.setChatMenuButton({
    menu_button: {
      type: 'web_app',
      text: 'Open Edil Raffle',
      web_app: { url: baseUrl },
    },
  });

  const info = await bot.api.getWebhookInfo();
  console.log('Telegram webhook configured successfully.');
  console.log(`Webhook host: ${new URL(info.url || webhookUrl).host}`);
  console.log(`Pending updates: ${info.pending_update_count}`);
  console.log(`Mini App Menu Button URL set to: ${baseUrl}`);
}

main().catch((err) => {
  console.error('Webhook setup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
