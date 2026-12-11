import { and, asc, eq, inArray, isNull, lt, lte, sql } from 'drizzle-orm';
import { InlineKeyboard } from 'grammy';
import { db } from '../db/index.ts';
import { outbox, paymentSubmissions, tickets, users } from '../db/schema.ts';
import { getEnv } from '../lib/env.ts';
import { formatEtb } from '../lib/money.ts';

const MAX_OUTBOX_ATTEMPTS = 10;

export interface OutboundTelegramMessage {
  chatId: string;
  text: string;
  photoFileId?: string;
  replyMarkup?: InlineKeyboard;
}

export type TelegramMessageSender = (
  msg: OutboundTelegramMessage,
) => Promise<void>;

async function resolveUserTelegramId(userId: string): Promise<string | null> {
  const rows = await db
    .select({ telegramId: users.telegramId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.telegramId.toString() ?? null;
}

async function resolveRoundParticipantTelegramIds(
  roundId: string,
): Promise<string[]> {
  const rows = await db
    .select({ telegramId: users.telegramId })
    .from(tickets)
    .innerJoin(users, eq(tickets.ownerId, users.id))
    .where(and(eq(tickets.roundId, roundId), eq(tickets.status, 'SOLD')));
  return Array.from(new Set(rows.map((r) => r.telegramId.toString())));
}

function buildMiniAppKeyboard(
  label: string,
  pathSuffix = '',
): InlineKeyboard | undefined {
  const env = getEnv();
  if (!env.APP_URL || !env.APP_URL.startsWith('https://')) {
    return undefined;
  }
  const base = env.APP_URL.replace(/\/+$/, '');
  return new InlineKeyboard().webApp(label, `${base}${pathSuffix}`);
}

function buildAdminReviewKeyboard(submissionId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('✅ Bank Arrived — Approve', `rv:ask:${submissionId}`)
    .row()
    .text('❌ Not Received', `rv:rj:nr:${submissionId}`)
    .text('❌ Wrong Amount', `rv:rj:wa:${submissionId}`)
    .row()
    .text('❌ Duplicate / Invalid', `rv:rj:dup:${submissionId}`);
}

async function buildMessagesForOutboxRow(
  row: typeof outbox.$inferSelect,
): Promise<OutboundTelegramMessage[]> {
  const env = getEnv();
  const payload = row.payload;
  const adminChatId = env.ADMIN_TELEGRAM_ID;
  const channelChatId = env.TELEGRAM_CHANNEL_ID;
  const messages: OutboundTelegramMessage[] = [];

  switch (row.messageType) {
    case 'NEW_ROUND': {
      const roundId = String(payload['roundId'] ?? '');
      const title = String(payload['title'] ?? 'New Raffle');
      const price = formatEtb(String(payload['ticketPrice'] ?? '0'));
      const total = String(payload['totalTickets'] ?? '');
      const permit = payload['permitNumber']
        ? `Permit: ${String(payload['permitNumber'])}`
        : 'Mode: TEST MODE';
      const deadlineEat = String(payload['salesDeadlineEat'] ?? '');
      const seedHash = String(payload['seedHash'] ?? '');
      const text = [
        `🎟️ New Raffle Open: ${title}`,
        `Ticket Price: ${price} | Tickets: ${total}`,
        `Deadline (Addis Ababa): ${deadlineEat}`,
        permit,
        `Seed Commit (SHA-256): ${seedHash.slice(0, 16)}...`,
      ].join('\n');
      const kb = buildMiniAppKeyboard('Open Raffle App', `?round=${roundId}`);
      if (channelChatId) messages.push({ chatId: channelChatId, text, replyMarkup: kb });
      if (adminChatId) messages.push({ chatId: adminChatId, text, replyMarkup: kb });
      break;
    }

    case 'ADMIN_REVIEW_NEEDED': {
      if (!adminChatId) break;
      const submissionId = String(payload['submissionId'] ?? '');
      const subRows = await db
        .select()
        .from(paymentSubmissions)
        .where(eq(paymentSubmissions.id, submissionId))
        .limit(1);
      const sub = subRows[0];
      const text = [
        `🔍 Payment Review Needed`,
        `Ticket #${String(payload['ticketNumber'] ?? '')} | Provider: ${String(payload['provider'] ?? '')}`,
        `Exact Amount: ${formatEtb(String(payload['exactAmount'] ?? '0'))}`,
        `Reference: ${String(payload['referenceId'] ?? '')}`,
        sub?.payerName ? `Payer Name: ${sub.payerName}` : '',
        sub?.payerPhone ? `Payer Phone: ${sub.payerPhone}` : '',
        payload['lateWithoutHold']
          ? `⚠️ Late submission (ticket was no longer held; approval will queue refund if taken).`
          : '',
        `Verify the money arrived in your bank account before approving.`,
      ]
        .filter(Boolean)
        .join('\n');

      messages.push({
        chatId: adminChatId,
        text,
        photoFileId: sub?.screenshotFileId ?? undefined,
        replyMarkup: buildAdminReviewKeyboard(submissionId),
      });
      break;
    }

    case 'PAYMENT_APPROVED': {
      const chatId = await resolveUserTelegramId(String(payload['userId'] ?? ''));
      if (!chatId) break;
      const text = [
        `✅ Payment Approved!`,
        `Your Ticket #${String(payload['ticketNumber'] ?? '')} is now SOLD and confirmed.`,
        `Amount: ${formatEtb(String(payload['amount'] ?? '0'))}`,
      ].join('\n');
      messages.push({
        chatId,
        text,
        replyMarkup: buildMiniAppKeyboard('View My Tickets'),
      });
      break;
    }

    case 'PAYMENT_REJECTED': {
      const chatId = await resolveUserTelegramId(String(payload['userId'] ?? ''));
      if (!chatId) break;
      const text = [
        `❌ Payment Submission Rejected`,
        `Ticket #${String(payload['ticketNumber'] ?? '')}`,
        `Reason: ${String(payload['reason'] ?? 'Verification failed')}`,
      ].join('\n');
      messages.push({ chatId, text });
      break;
    }

    case 'ROUND_CLOSED_COMMITMENT': {
      const roundId = String(payload['roundId'] ?? '');
      const title = String(payload['title'] ?? 'Raffle Round');
      const text = [
        `🔒 Sold Out & Closed: ${title}`,
        `Ticket List Hash: ${String(payload['listHash'] ?? '').slice(0, 20)}...`,
        `Scheduled drand Round: #${String(payload['drandRound'] ?? '')}`,
        `The draw will run automatically once the drand beacon publishes.`,
      ].join('\n');
      const kb = buildMiniAppKeyboard('Verify Commitment', `?round=${roundId}&tab=verify`);
      const targets = new Set<string>();
      if (channelChatId) targets.add(channelChatId);
      if (adminChatId) targets.add(adminChatId);
      for (const pid of await resolveRoundParticipantTelegramIds(roundId)) {
        targets.add(pid);
      }
      for (const chatId of targets) {
        messages.push({ chatId, text, replyMarkup: kb });
      }
      break;
    }

    case 'ROUND_DRAWN_PUBLIC': {
      const roundId = String(payload['roundId'] ?? '');
      const title = String(payload['title'] ?? 'Raffle Round');
      const winnersList = Array.isArray(payload['winners'])
        ? (payload['winners'] as Array<{ rank: number; ticketNumber: number }>)
        : [];
      const winnerLines = winnersList.map(
        (w) => `🏆 Rank #${w.rank}: Ticket #${w.ticketNumber}`,
      );
      const text = [
        `🎉 Draw Completed: ${title}`,
        ...winnerLines,
        `drand Round: #${String(payload['drandRound'] ?? '')}`,
        `Revealed Seed: ${String(payload['revealedSeed'] ?? '').slice(0, 16)}...`,
        `Anyone can reproduce this draw in the Verification screen.`,
      ].join('\n');
      const kb = buildMiniAppKeyboard('Verify Draw Result', `?round=${roundId}&tab=verify`);
      const targets = new Set<string>();
      if (channelChatId) targets.add(channelChatId);
      if (adminChatId) targets.add(adminChatId);
      for (const pid of await resolveRoundParticipantTelegramIds(roundId)) {
        targets.add(pid);
      }
      for (const chatId of targets) {
        messages.push({ chatId, text, replyMarkup: kb });
      }
      break;
    }

    case 'WINNER_PRIVATE_CLAIM': {
      const chatId = await resolveUserTelegramId(String(payload['userId'] ?? ''));
      if (!chatId) break;
      const prizeType = String(payload['prizeType'] ?? 'CASH');
      const text = [
        `🎉 Congratulations! You won Rank #${String(payload['rank'] ?? '')} (Ticket #${String(payload['ticketNumber'] ?? '')})!`,
        prizeType === 'PHYSICAL_ITEM'
          ? `Open My Wins in the app to view your single-use 6-character pickup code.`
          : `Open My Wins in the app to submit and lock your payout account details.`,
      ].join('\n');
      messages.push({
        chatId,
        text,
        replyMarkup: buildMiniAppKeyboard('Claim My Prize', `?tab=wins`),
      });
      break;
    }

    case 'ADMIN_WINNER_CLAIM_SUBMITTED': {
      if (!adminChatId) break;
      const text = [
        `💰 Winner Payout Submitted`,
        `Rank #${String(payload['rank'] ?? '')} | Winner ID: ${String(payload['winnerId'] ?? '')}`,
        `Open the Admin panel to review encrypted payout details and record the transfer reference.`,
      ].join('\n');
      messages.push({
        chatId: adminChatId,
        text,
        replyMarkup: buildMiniAppKeyboard('Open Admin Payouts', `?tab=admin`),
      });
      break;
    }

    case 'WINNER_FULFILLED': {
      const chatId = await resolveUserTelegramId(String(payload['userId'] ?? ''));
      if (!chatId) break;
      const ref = payload['transferReference']
        ? `Reference: ${String(payload['transferReference'])}`
        : '';
      const text = [`✅ Prize Fulfilled (Rank #${String(payload['rank'] ?? '')})`, ref]
        .filter(Boolean)
        .join('\n');
      messages.push({ chatId, text });
      break;
    }

    case 'REFUND_CREATED': {
      const chatId = await resolveUserTelegramId(String(payload['userId'] ?? ''));
      if (!chatId) break;
      const text = [
        `↩️ Refund Queued`,
        `Amount: ${formatEtb(String(payload['amount'] ?? '0'))}`,
        `Reason: ${String(payload['reason'] ?? '')}`,
        `Open the Refunds tab in the app to submit your payout details.`,
      ].join('\n');
      messages.push({
        chatId,
        text,
        replyMarkup: buildMiniAppKeyboard('Submit Refund Details', `?tab=refunds`),
      });
      break;
    }

    case 'REFUND_PAID': {
      const chatId = await resolveUserTelegramId(String(payload['userId'] ?? ''));
      if (!chatId) break;
      const text = [
        `✅ Refund Paid`,
        `Amount: ${formatEtb(String(payload['amount'] ?? '0'))}`,
        `Transfer Reference: ${String(payload['transferReference'] ?? '')}`,
      ].join('\n');
      messages.push({ chatId, text });
      break;
    }

    case 'ROUND_CANCELLED': {
      const roundId = String(payload['roundId'] ?? '');
      const text = [
        `⚠️ Round Cancelled: ${String(payload['title'] ?? '')}`,
        `Reason: ${String(payload['reason'] ?? '')}`,
        `Refunds created for verified payments: ${String(payload['refundCount'] ?? 0)}`,
      ].join('\n');
      const targets = new Set<string>();
      if (channelChatId) targets.add(channelChatId);
      if (adminChatId) targets.add(adminChatId);
      for (const pid of await resolveRoundParticipantTelegramIds(roundId)) {
        targets.add(pid);
      }
      for (const chatId of targets) {
        messages.push({ chatId, text });
      }
      break;
    }

    case 'ADMIN_DEADLINE_PENDING_REVIEWS': {
      if (!adminChatId) break;
      const text = [
        `⏳ Deadline Reached with Pending Reviews`,
        `Round: ${String(payload['title'] ?? '')}`,
        `Pending Reviews Remaining: ${String(payload['pendingCount'] ?? 0)}`,
        `New reservations are paused. Resolve all pending reviews so this round can close or cancel cleanly.`,
      ].join('\n');
      messages.push({
        chatId: adminChatId,
        text,
        replyMarkup: buildMiniAppKeyboard('Review Pending Payments', `?tab=admin`),
      });
      break;
    }

    default:
      break;
  }

  return messages;
}

/**
 * Dispatches pending Outbox rows with exponential backoff retries.
 * Never calls Telegram inside a database transaction.
 */
export async function dispatchOutboxBatch(
  sender: TelegramMessageSender,
  batchSize = 25,
) {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 60_000);

  // Claim a batch atomically with a short lease, then release transaction before network I/O
  const claimedRows = await db.transaction(async (tx) => {
    const candidates = await tx
      .select()
      .from(outbox)
      .where(
        and(
          isNull(outbox.sentAt),
          lte(outbox.nextAttemptAt, now),
          lt(outbox.attempts, MAX_OUTBOX_ATTEMPTS),
        ),
      )
      .orderBy(asc(outbox.createdAt))
      .limit(batchSize)
      .for('update', { skipLocked: true });

    if (candidates.length === 0) {
      return [];
    }

    const ids = candidates.map((c) => c.id);
    await tx
      .update(outbox)
      .set({ nextAttemptAt: leaseUntil })
      .where(inArray(outbox.id, ids));

    return candidates;
  });

  let sentCount = 0;
  let failedCount = 0;

  for (const row of claimedRows) {
    try {
      const outboundMessages = await buildMessagesForOutboxRow(row);
      for (const msg of outboundMessages) {
        await sender(msg);
      }

      await db
        .update(outbox)
        .set({
          sentAt: new Date(),
          attempts: sql`${outbox.attempts} + 1`,
          lastError: null,
        })
        .where(eq(outbox.id, row.id));
      sentCount++;
    } catch (error) {
      failedCount++;
      const errMsg =
        error instanceof Error ? error.message.slice(0, 400) : 'Send failed';
      const nextAttempts = row.attempts + 1;
      const backoffSec = Math.min(3600, 30 * 2 ** Math.min(nextAttempts, 7));
      const nextAttemptAt = new Date(Date.now() + backoffSec * 1000);

      await db
        .update(outbox)
        .set({
          attempts: nextAttempts,
          lastError: errMsg,
          nextAttemptAt,
        })
        .where(eq(outbox.id, row.id));
    }
  }

  return {
    claimed: claimedRows.length,
    sentCount,
    failedCount,
  };
}
