import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { eq, gte, inArray } from 'drizzle-orm';
import { createApp } from '../server.ts';
import {
  createTelegramBot,
  recordWebhookUpdateIdIfNew,
} from '../src/bot/telegramBot.ts';
import { createPool, db } from '../src/db/index.ts';
import {
  auditLogs,
  outbox,
  paymentSubmissions,
  refunds,
  reservations,
  roundRuleAcceptances,
  rounds,
  telegramWebhookUpdates,
  tickets,
  usedTransactions,
  users,
  winners,
} from '../src/db/schema.ts';
import { resetEnvCacheForTest } from '../src/lib/env.ts';
import { runScheduledTick } from '../src/services/jobRunner.ts';
import {
  dispatchOutboxBatch,
  type OutboundTelegramMessage,
} from '../src/services/outboxService.ts';
import { submitPaymentProof } from '../src/services/paymentService.ts';
import type {
  ProviderAdapter,
  ProviderRegistry,
} from '../src/services/providers/index.ts';
import { reserveTicket } from '../src/services/reservationService.ts';
import { acceptRoundRules, createRound } from '../src/services/roundService.ts';

const TEST_BOT_TOKEN = '111222333:PHASE3_TEST_BOT_TOKEN_VERIFICATION';
const TEST_ADMIN_TG_ID = '9300000001';
const TEST_WEBHOOK_SECRET = 'phase3-webhook-secret-token';
const TEST_CRON_SECRET = 'phase3-cron-secret-token';
const TEST_ENCRYPTION_KEY =
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

const createdRoundIds: string[] = [];
const createdUserIds: string[] = [];
const createdUpdateIds: bigint[] = [];
const createdOutboxKeys: string[] = [];

let prevEnv: Record<string, string | undefined> = {};
let suiteStartedAt = new Date();

before(() => {
  suiteStartedAt = new Date();
  prevEnv = {
    LIVE_MODE: process.env['LIVE_MODE'],
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    ADMIN_TELEGRAM_ID: process.env['ADMIN_TELEGRAM_ID'],
    TELEGRAM_WEBHOOK_SECRET: process.env['TELEGRAM_WEBHOOK_SECRET'],
    CRON_SECRET: process.env['CRON_SECRET'],
    ENCRYPTION_KEY: process.env['ENCRYPTION_KEY'],
    APP_URL: process.env['APP_URL'],
  };
  process.env['LIVE_MODE'] = 'false';
  process.env['TELEGRAM_BOT_TOKEN'] = TEST_BOT_TOKEN;
  process.env['ADMIN_TELEGRAM_ID'] = TEST_ADMIN_TG_ID;
  process.env['TELEGRAM_WEBHOOK_SECRET'] = TEST_WEBHOOK_SECRET;
  process.env['CRON_SECRET'] = TEST_CRON_SECRET;
  process.env['ENCRYPTION_KEY'] = TEST_ENCRYPTION_KEY;
  process.env['APP_URL'] = 'https://example.test';
  resetEnvCacheForTest();
});

after(async () => {
  if (createdUpdateIds.length > 0) {
    await db
      .delete(telegramWebhookUpdates)
      .where(inArray(telegramWebhookUpdates.updateId, createdUpdateIds));
  }
  if (createdOutboxKeys.length > 0) {
    await db
      .delete(outbox)
      .where(inArray(outbox.deduplicationKey, createdOutboxKeys));
  }
  if (createdRoundIds.length > 0) {
    await db.delete(winners).where(inArray(winners.roundId, createdRoundIds));
    await db.delete(refunds).where(inArray(refunds.roundId, createdRoundIds));
    const resRows = await db
      .select({ id: reservations.id })
      .from(reservations)
      .where(inArray(reservations.roundId, createdRoundIds));
    const resIds = resRows.map((r) => r.id);
    if (resIds.length > 0) {
      await db
        .delete(usedTransactions)
        .where(inArray(usedTransactions.reservationId, resIds));
      await db
        .delete(paymentSubmissions)
        .where(inArray(paymentSubmissions.reservationId, resIds));
    }
    await db
      .delete(roundRuleAcceptances)
      .where(inArray(roundRuleAcceptances.roundId, createdRoundIds));
    await db.delete(rounds).where(inArray(rounds.id, createdRoundIds));
  }
  await db.delete(outbox).where(gte(outbox.createdAt, suiteStartedAt));
  await db.delete(auditLogs).where(gte(auditLogs.createdAt, suiteStartedAt));
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCacheForTest();
  await createPool().end();
});

test('Phase 3: webhook secret validation, update_id deduplication, and CRON_SECRET guard', async () => {
  const { app } = await createApp({ skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Missing webhook secret -> 401
    const badWebhook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ update_id: 1001 }),
    });
    assert.equal(badWebhook.status, 401);

    // update_id deduplication helper
    const uid = 9998887771n;
    createdUpdateIds.push(uid);
    assert.equal(await recordWebhookUpdateIdIfNew(uid), true);
    assert.equal(await recordWebhookUpdateIdIfNew(uid), false);

    // Duplicate update_id through webhook returns { ok: true, duplicate: true }
    const dupWebhook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': TEST_WEBHOOK_SECRET,
      },
      body: JSON.stringify({ update_id: Number(uid) }),
    });
    assert.equal(dupWebhook.status, 200);
    const dupBody = (await dupWebhook.json()) as { ok: boolean; duplicate?: boolean };
    assert.equal(dupBody.ok, true);
    assert.equal(dupBody.duplicate, true);

    // Missing cron secret -> 401
    const badCron = await fetch(`${baseUrl}/api/cron/tick`, { method: 'POST' });
    assert.equal(badCron.status, 401);

    // Valid cron secret -> 200
    const goodCron = await fetch(`${baseUrl}/api/cron/tick`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_CRON_SECRET}` },
    });
    assert.equal(goodCron.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('Phase 3: bot blocks non-admin callback buttons and lets ADMIN_TELEGRAM_ID approve with bank confirmation', async () => {
  const round = await createRound(
    {
      title: 'Bot Callback Review Round',
      description: 'Testing admin buttons',
      prizeType: 'CASH',
      prize1Description: '1000 ETB',
      prize2Description: '500 ETB',
      prize3Description: '250 ETB',
      ticketPrice: '50.00',
      totalTickets: 10,
      paymentAccounts: [
        {
          provider: 'BOA',
          accountNumber: '12345678901',
          accountHolderName: 'Edil Test',
        },
      ],
      salesDeadlineIso: new Date(Date.now() + 3600_000).toISOString(),
    },
    TEST_ADMIN_TG_ID,
  );
  createdRoundIds.push(round.id);

  const [player] = await db
    .insert(users)
    .values({
      telegramId: 9300000099n,
      firstName: 'BotPlayer',
      username: 'bot_player',
    })
    .onConflictDoUpdate({
      target: users.telegramId,
      set: { firstName: 'BotPlayer', updatedAt: new Date() },
    })
    .returning();
  createdUserIds.push(player.id);

  await acceptRoundRules({
    roundId: round.id,
    userId: player.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  const res = await reserveTicket({
    roundId: round.id,
    ticketNumber: 1,
    userId: player.id,
    requesterTelegramId: player.telegramId.toString(),
  });

  const sub = await submitPaymentProof(
    {
      reservationId: res.reservationId,
      provider: 'BOA',
      referenceId: 'BOA261211BOT1',
      payerName: 'Bot Player',
    },
    player.id,
  );
  assert.equal(sub.outcome, 'PENDING_REVIEW');

  // Create grammy bot with mocked API transformer so zero network calls occur
  const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const bot = createTelegramBot(TEST_BOT_TOKEN);
  bot.botInfo = {
    id: 111222333,
    is_bot: true,
    first_name: 'EdilRaffleTestBot',
    username: 'edil_raffle_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;
  bot.api.config.use(async (_prev, method, payload) => {
    apiCalls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: true } as never;
  });

  // 1. Non-admin trying to click approve callback -> Forbidden, submission stays PENDING_REVIEW
  await bot.handleUpdate({
    update_id: 5001,
    callback_query: {
      id: 'cb-nonadmin',
      from: {
        id: Number(player.telegramId),
        is_bot: false,
        first_name: 'BotPlayer',
      },
      chat_instance: 'ci-1',
      data: `rv:ok:${sub.submissionId}`,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(player.telegramId), type: 'private', first_name: 'BotPlayer' },
        text: 'Review',
      },
    },
  });

  const [stillPending] = await db
    .select()
    .from(paymentSubmissions)
    .where(eq(paymentSubmissions.id, sub.submissionId));
  assert.equal(stillPending.state, 'PENDING_REVIEW');
  assert.ok(
    apiCalls.some(
      (c) =>
        c.method === 'answerCallbackQuery' &&
        String(c.payload['text']).includes('Forbidden'),
    ),
  );

  // 2. Admin clicking rv:ok:<submissionId> -> Approves and marks Ticket #1 SOLD
  await bot.handleUpdate({
    update_id: 5002,
    callback_query: {
      id: 'cb-admin',
      from: {
        id: Number(TEST_ADMIN_TG_ID),
        is_bot: false,
        first_name: 'Admin',
      },
      chat_instance: 'ci-2',
      data: `rv:ok:${sub.submissionId}`,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(TEST_ADMIN_TG_ID), type: 'private', first_name: 'Admin' },
        text: 'Review',
      },
    },
  });

  const [approvedSub] = await db
    .select()
    .from(paymentSubmissions)
    .where(eq(paymentSubmissions.id, sub.submissionId));
  assert.equal(approvedSub.state, 'MANUALLY_APPROVED');

  const [soldTicket] = await db
    .select()
    .from(tickets)
    .where(eq(tickets.id, res.ticketId));
  assert.equal(soldTicket.status, 'SOLD');
});

test('Phase 3: Outbox dispatches with exponential backoff retries and runScheduledTick waits when drand is unavailable', async () => {
  const dedupKey = `test_outbox_retry:${crypto.randomUUID()}`;
  createdOutboxKeys.push(dedupKey);

  const [userRow] = await db
    .insert(users)
    .values({
      telegramId: 9300000077n,
      firstName: 'OutboxPlayer',
      username: 'outbox_p',
    })
    .onConflictDoUpdate({
      target: users.telegramId,
      set: { firstName: 'OutboxPlayer', updatedAt: new Date() },
    })
    .returning();
  createdUserIds.push(userRow.id);

  await db.insert(outbox).values({
    messageType: 'PAYMENT_APPROVED',
    payload: {
      userId: userRow.id,
      ticketNumber: 7,
      amount: '100.05',
    },
    deduplicationKey: dedupKey,
  });

  // First attempt fails -> increments attempts, sets future nextAttemptAt, sentAt remains null
  const failRes = await dispatchOutboxBatch(async () => {
    throw new Error('Telegram 429 simulated');
  }, 200);
  assert.ok(failRes.failedCount >= 1);

  const [afterFail] = await db
    .select()
    .from(outbox)
    .where(eq(outbox.deduplicationKey, dedupKey));
  assert.equal(afterFail.sentAt, null);
  assert.equal(afterFail.attempts, 1);
  assert.ok(afterFail.nextAttemptAt.getTime() > Date.now());

  // Make due again and succeed
  await db
    .update(outbox)
    .set({ nextAttemptAt: new Date(Date.now() - 1000) })
    .where(eq(outbox.id, afterFail.id));

  const delivered: OutboundTelegramMessage[] = [];
  const okRes = await dispatchOutboxBatch(async (msg) => {
    delivered.push(msg);
  }, 200);
  assert.ok(okRes.sentCount >= 1);

  const [afterSuccess] = await db
    .select()
    .from(outbox)
    .where(eq(outbox.id, afterFail.id));
  assert.ok(afterSuccess.sentAt !== null);
  assert.ok(
    delivered.some(
      (m) => m.chatId === '9300000077' && m.text.includes('Ticket #7'),
    ),
  );

  // Also test runScheduledTick when drand beacon is unavailable -> waits cleanly without substituting randomness
  const round = await createRound(
    {
      title: 'Scheduled Draw Wait Round',
      description: 'Testing drand unavailability wait',
      prizeType: 'CASH',
      prize1Description: '1000 ETB',
      prize2Description: '500 ETB',
      prize3Description: '250 ETB',
      ticketPrice: '10.00',
      totalTickets: 10,
      paymentAccounts: [
        {
          provider: 'CBE',
          accountNumber: '1000123456789',
          accountHolderName: 'Edil Test',
        },
      ],
      salesDeadlineIso: new Date(Date.now() + 3600_000).toISOString(),
    },
    TEST_ADMIN_TG_ID,
  );
  createdRoundIds.push(round.id);

  // Fill all 10 tickets using 5 players so round enters CLOSED
  const autoAdapter: ProviderAdapter = {
    provider: 'CBE',
    officialHosts: ['apps.cbe.com.et'],
    normalizeReference: (r) => r.trim().toUpperCase(),
    verify: async (inp) => ({
      status: 'VERIFIED',
      provider: 'CBE',
      normalizedReference: inp.referenceId,
      amount: inp.expectedAmount,
      receiverAccount: inp.expectedReceiverAccount,
      receiverName: inp.expectedReceiverName,
      payerName: inp.submittedPayerName,
      paidAt: new Date(inp.reservationCreatedAt.getTime() + 500),
      rawSummary: { ok: true },
    }),
  };
  const registry: ProviderRegistry = {
    CBE: autoAdapter,
    TELEBIRR: autoAdapter,
    BOA: autoAdapter,
  };

  for (let p = 0; p < 5; p++) {
    const [u] = await db
      .insert(users)
      .values({
        telegramId: BigInt(9300000100 + p),
        firstName: `DrawP${p}`,
        username: `draw_p_${p}`,
      })
      .onConflictDoUpdate({
        target: users.telegramId,
        set: { firstName: `DrawP${p}`, updatedAt: new Date() },
      })
      .returning();
    createdUserIds.push(u.id);
    await acceptRoundRules({
      roundId: round.id,
      userId: u.id,
      is18OrOlder: true,
      acceptsRules: true,
    });
    for (const num of [p * 2 + 1, p * 2 + 2]) {
      const r = await reserveTicket({
        roundId: round.id,
        ticketNumber: num,
        userId: u.id,
        requesterTelegramId: u.telegramId.toString(),
      });
      await submitPaymentProof(
        {
          reservationId: r.reservationId,
          provider: 'CBE',
          referenceId: `FT261211DRW${num}`,
          payerName: `DrawP${p}`,
        },
        u.id,
        registry,
        0, // immediate drand round due now
      );
    }
  }

  const tickWaiting = await runScheduledTick({
    now: new Date(Date.now() + 10_000),
    drandFetcher: async () => {
      throw new Error('DRAND_BEACON_UNAVAILABLE');
    },
    messageSender: async () => {},
  });

  const roundDrawState = tickWaiting.draws.find((d) => d.roundId === round.id);
  assert.equal(roundDrawState?.status, 'WAITING_BEACON');

  const [stillClosed] = await db
    .select()
    .from(rounds)
    .where(eq(rounds.id, round.id));
  assert.equal(stillClosed.status, 'CLOSED');
});
