import { and, desc, eq, sql } from 'drizzle-orm';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import { db } from '../db/index.ts';
import {
  paymentSubmissions,
  refunds,
  rounds,
  telegramWebhookUpdates,
  users,
  winners,
} from '../db/schema.ts';
import { constantTimeEqual } from '../lib/crypto.ts';
import { getEnv } from '../lib/env.ts';
import { formatEtb } from '../lib/money.ts';
import { formatAddisAbabaTime } from '../lib/time.ts';
import { reviewPaymentSubmission } from '../services/paymentService.ts';
import type { OutboundTelegramMessage } from '../services/outboxService.ts';

const REJECTION_REASON_MAP: Record<string, string> = {
  nr: 'Payment not found in receiving bank account',
  wa: 'Transferred amount does not match exact ticket amount',
  dup: 'Duplicate or invalid payment reference',
};

function isAdminContext(ctx: Context): boolean {
  const env = getEnv();
  const senderId = ctx.from?.id?.toString();
  if (!senderId || !env.ADMIN_TELEGRAM_ID) {
    return false;
  }
  return constantTimeEqual(senderId, env.ADMIN_TELEGRAM_ID);
}

function getMiniAppButton(label = 'Open Edil Raffle'): InlineKeyboard | undefined {
  const env = getEnv();
  if (!env.APP_URL || !env.APP_URL.startsWith('https://')) {
    return undefined;
  }
  return new InlineKeyboard().webApp(label, env.APP_URL.replace(/\/+$/, ''));
}

async function syncTelegramUserFromCtx(ctx: Context): Promise<void> {
  if (!ctx.from) return;
  const telegramId = BigInt(ctx.from.id);
  await db
    .insert(users)
    .values({
      telegramId,
      username: ctx.from.username ?? null,
      firstName: ctx.from.first_name ?? null,
    })
    .onConflictDoUpdate({
      target: users.telegramId,
      set: {
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
        updatedAt: new Date(),
      },
    });
}

export function createTelegramBot(token: string): Bot {
  const bot = new Bot(token);

  // Automatically recognize and sync the Telegram user on any bot message or callback
  bot.use(async (ctx, next) => {
    if (ctx.from && !ctx.from.is_bot) {
      await syncTelegramUserFromCtx(ctx);
    }
    await next();
  });

  bot.command('start', async (ctx) => {
    const env = getEnv();
    const banner = env.LIVE_MODE
      ? ''
      : '⚠️ TEST MODE: No real money is accepted.\n\n';
    const userDisplay = ctx.from?.first_name
      ? ctx.from.username
        ? `${ctx.from.first_name} (@${ctx.from.username})`
        : ctx.from.first_name
      : 'Player';
    const adminHint = isAdminContext(ctx)
      ? '\nRecognized as Admin. Use /admin to see review & payout totals.'
      : '';

    const text = [
      `${banner}Hello ${userDisplay}! Welcome to Edil Raffle / እንኳን ወደ እድል ራፍል በደህና መጡ!`,
      adminHint,
      '',
      '• Browse open raffles and reserve tickets (5-minute lock).',
      '• Pay the exact Birr + santim amount via CBE, Telebirr, or BOA.',
      '• Provably fair draws powered by drand and verifiable scripts.',
      '',
      'Use /rounds to see active rounds or tap the button below to open the Mini App.',
    ]
      .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
      .join('\n');

    await ctx.reply(text, {
      reply_markup: getMiniAppButton('Open Raffle Mini App'),
    });
  });

  bot.command('help', async (ctx) => {
    const text = [
      'Edil Raffle Guide:',
      '/start — Open the Mini App',
      '/rounds — View active & closed rounds',
      '/help — How payments and provably fair draws work',
      '',
      'Rules: You must be 18+ and pay the exact shown amount including santims within 5 minutes.',
    ].join('\n');
    await ctx.reply(text, { reply_markup: getMiniAppButton('Open App') });
  });

  bot.command('rounds', async (ctx) => {
    await syncTelegramUserFromCtx(ctx);
    const activeRounds = await db
      .select()
      .from(rounds)
      .orderBy(desc(rounds.createdAt))
      .limit(5);

    if (activeRounds.length === 0) {
      await ctx.reply('No raffle rounds have been created yet.');
      return;
    }

    const lines = activeRounds.map((r) => {
      const permitLine = r.permitNumber ? `Permit: ${r.permitNumber}` : 'TEST MODE';
      return `• ${r.title} [${r.status}] — ${formatEtb(r.ticketPrice)} (${r.totalTickets} tickets)\n  Deadline (EAT): ${formatAddisAbabaTime(r.salesDeadline)} | ${permitLine}`;
    });

    await ctx.reply(['Active & Recent Rounds:', '', ...lines].join('\n'), {
      reply_markup: getMiniAppButton('Pick Tickets'),
    });
  });

  bot.command('admin', async (ctx) => {
    if (!isAdminContext(ctx)) {
      await ctx.reply('Forbidden: Admin privileges required.');
      return;
    }

    const [pendingSubs] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(paymentSubmissions)
      .where(eq(paymentSubmissions.state, 'PENDING_REVIEW'));

    const [pendingRefunds] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(refunds)
      .where(eq(refunds.status, 'PENDING'));

    const [unfulfilledWins] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(winners)
      .where(eq(winners.claimStatus, 'SUBMITTED'));

    const text = [
      'Admin Summary:',
      `• Pending payment reviews: ${pendingSubs?.count ?? 0}`,
      `• Pending refunds to pay: ${pendingRefunds?.count ?? 0}`,
      `• Submitted winner claims awaiting payout: ${unfulfilledWins?.count ?? 0}`,
    ].join('\n');

    await ctx.reply(text, {
      reply_markup: getMiniAppButton('Open Admin Panel'),
    });
  });

  // Echo photo file_id cleanly so players can reference screenshots if needed
  bot.on('message:photo', async (ctx) => {
    const photos = ctx.message.photo;
    const largest = photos[photos.length - 1];
    if (!largest) return;
    await ctx.reply(
      `Screenshot received. Paste this file ID into your payment submission in the Mini App if requested:\n${largest.file_id}`,
    );
  });

  // Strict Admin-only inline callback handlers
  bot.on('callback_query:data', async (ctx) => {
    if (!isAdminContext(ctx)) {
      await ctx.answerCallbackQuery({
        text: 'Forbidden: Admin access only.',
        show_alert: true,
      });
      return;
    }

    const data = ctx.callbackQuery.data;
    const adminTelegramId = ctx.from.id.toString();

    try {
      // Step 1: Confirmation prompt before approving (screenshots are evidence only)
      if (data.startsWith('rv:ask:')) {
        const submissionId = data.slice('rv:ask:'.length);
        const kb = new InlineKeyboard()
          .text('✅ Confirm: Money Arrived in Bank', `rv:ok:${submissionId}`)
          .row()
          .text('❌ Cancel', `rv:cancel:${submissionId}`);

        await ctx.answerCallbackQuery({
          text: 'Confirm money arrived in bank account first.',
        });
        await ctx.editMessageReplyMarkup({ reply_markup: kb });
        return;
      }

      if (data.startsWith('rv:cancel:')) {
        const submissionId = data.slice('rv:cancel:'.length);
        const kb = new InlineKeyboard()
          .text('✅ Bank Arrived — Approve', `rv:ask:${submissionId}`)
          .row()
          .text('❌ Not Received', `rv:rj:nr:${submissionId}`)
          .text('❌ Wrong Amount', `rv:rj:wa:${submissionId}`)
          .row()
          .text('❌ Duplicate / Invalid', `rv:rj:dup:${submissionId}`);
        await ctx.answerCallbackQuery({ text: 'Cancelled.' });
        await ctx.editMessageReplyMarkup({ reply_markup: kb });
        return;
      }

      // Step 2: Confirmed bank arrival -> Approve
      if (data.startsWith('rv:ok:')) {
        const submissionId = data.slice('rv:ok:'.length);
        const result = await reviewPaymentSubmission(
          {
            submissionId,
            decision: 'APPROVE',
            adminConfirmedBankArrival: true,
          },
          adminTelegramId,
        );
        await ctx.answerCallbackQuery({
          text: `Approved (${result.outcome})`,
        });
        await ctx.editMessageReplyMarkup({ reply_markup: undefined });
        await ctx.reply(
          `✅ Submission ${submissionId} processed: ${result.outcome}`,
        );
        return;
      }

      // Reject with preset reason
      if (data.startsWith('rv:rj:')) {
        const rest = data.slice('rv:rj:'.length);
        const colonIdx = rest.indexOf(':');
        if (colonIdx === -1) {
          await ctx.answerCallbackQuery({ text: 'Invalid action.' });
          return;
        }
        const reasonCode = rest.slice(0, colonIdx);
        const submissionId = rest.slice(colonIdx + 1);
        const rejectionReason =
          REJECTION_REASON_MAP[reasonCode] ?? 'Rejected by admin review';

        await reviewPaymentSubmission(
          {
            submissionId,
            decision: 'REJECT',
            rejectionReason,
          },
          adminTelegramId,
        );
        await ctx.answerCallbackQuery({ text: 'Rejected.' });
        await ctx.editMessageReplyMarkup({ reply_markup: undefined });
        await ctx.reply(
          `❌ Submission ${submissionId} rejected: ${rejectionReason}`,
        );
        return;
      }

      await ctx.answerCallbackQuery({ text: 'Unknown action.' });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Action failed';
      await ctx.answerCallbackQuery({
        text: `Error: ${msg.slice(0, 150)}`,
        show_alert: true,
      });
    }
  });

  bot.catch((err) => {
    console.error('Telegram bot update error:', err.error);
  });

  return bot;
}

let cachedBot: Bot | null = null;
let cachedBotToken: string | null = null;

export function getTelegramBot(): Bot | null {
  const env = getEnv();
  if (!env.TELEGRAM_BOT_TOKEN) {
    return null;
  }
  if (!cachedBot || cachedBotToken !== env.TELEGRAM_BOT_TOKEN) {
    cachedBot = createTelegramBot(env.TELEGRAM_BOT_TOKEN);
    cachedBotToken = env.TELEGRAM_BOT_TOKEN;
  }
  return cachedBot;
}

export async function recordWebhookUpdateIdIfNew(
  updateId: number | bigint,
): Promise<boolean> {
  const idBigInt = BigInt(updateId);
  const inserted = await db
    .insert(telegramWebhookUpdates)
    .values({ updateId: idBigInt })
    .onConflictDoNothing()
    .returning({ updateId: telegramWebhookUpdates.updateId });
  return inserted.length > 0;
}

export async function sendViaGrammyBot(
  msg: OutboundTelegramMessage,
  botOverride?: Bot,
): Promise<void> {
  const bot = botOverride ?? getTelegramBot();
  if (!bot) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }

  if (msg.photoFileId) {
    await bot.api.sendPhoto(msg.chatId, msg.photoFileId, {
      caption: msg.text.slice(0, 1024),
      reply_markup: msg.replyMarkup,
    });
  } else {
    await bot.api.sendMessage(msg.chatId, msg.text, {
      reply_markup: msg.replyMarkup,
    });
  }
}
