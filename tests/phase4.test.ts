import 'dotenv/config';
import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { gte, inArray } from 'drizzle-orm';
import { createApp } from '../server.ts';
import { createPool, db } from '../src/db/index.ts';
import {
  appConfig,
  auditLogs,
  outbox,
  paymentSubmissions,
  refunds,
  reservations,
  roundRuleAcceptances,
  rounds,
  usedTransactions,
  users,
  winners,
} from '../src/db/schema.ts';
import { resetEnvCacheForTest } from '../src/lib/env.ts';
import { executeRoundDraw } from '../src/services/drawService.ts';
import { reviewPaymentSubmission } from '../src/services/paymentService.ts';
import { reserveTicket } from '../src/services/reservationService.ts';
import { acceptRoundRules } from '../src/services/roundService.ts';

const TEST_BOT_TOKEN = '111222333:PHASE4_TEST_BOT_TOKEN_VERIFICATION';
const TEST_ADMIN_TG_ID = '9400000001';
const TEST_ENCRYPTION_KEY =
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

const createdRoundIds: string[] = [];
const createdUserIds: string[] = [];
let prevEnv: Record<string, string | undefined> = {};
let suiteStartedAt = new Date();
let originalTaxRate: string | null = null;
let originalTaxNotes: string | null = null;

before(async () => {
  suiteStartedAt = new Date();
  prevEnv = {
    LIVE_MODE: process.env['LIVE_MODE'],
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    ADMIN_TELEGRAM_ID: process.env['ADMIN_TELEGRAM_ID'],
    ENCRYPTION_KEY: process.env['ENCRYPTION_KEY'],
    APP_URL: process.env['APP_URL'],
  };
  process.env['LIVE_MODE'] = 'false';
  process.env['TELEGRAM_BOT_TOKEN'] = TEST_BOT_TOKEN;
  process.env['ADMIN_TELEGRAM_ID'] = TEST_ADMIN_TG_ID;
  process.env['ENCRYPTION_KEY'] = TEST_ENCRYPTION_KEY;
  process.env['APP_URL'] = 'https://example.test';
  resetEnvCacheForTest();

  const existingCfg = await db.select().from(appConfig).limit(1);
  if (existingCfg[0]) {
    originalTaxRate = existingCfg[0].taxRatePercent;
    originalTaxNotes = existingCfg[0].taxNotes;
  }
});

after(async () => {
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
  if (originalTaxRate !== null) {
    await db.update(appConfig).set({
      taxRatePercent: originalTaxRate,
      taxNotes: originalTaxNotes,
    });
  }
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCacheForTest();
  await createPool().end();
});

test('Phase 4: Mini App HTTP endpoints enforce auth, support Test-Mode preview, and complete player+admin UI workflow', async () => {
  const { app } = await createApp({ skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Test-Mode preview sessions work for player and admin
    const playerSessRes = await fetch(`${baseUrl}/api/dev/test-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'player' }),
    });
    assert.equal(playerSessRes.status, 200);
    const playerSess = (await playerSessRes.json()) as {
      initData: string;
      role: string;
      telegramId: string;
    };
    assert.equal(playerSess.role, 'player');

    const adminSessRes = await fetch(`${baseUrl}/api/dev/test-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(adminSessRes.status, 200);
    const adminSess = (await adminSessRes.json()) as {
      initData: string;
      role: string;
      telegramId: string;
    };
    assert.equal(adminSess.role, 'admin');

    // 2. Forged initData rejected with 401
    const forgedRes = await fetch(`${baseUrl}/api/tg/my-activity`, {
      headers: { 'X-Telegram-Init-Data': `${playerSess.initData}tamper` },
    });
    assert.equal(forgedRes.status, 401);

    // 3. Non-admin blocked from /api/tg/admin/overview and /api/tg/admin/config (403)
    const nonAdminOverview = await fetch(`${baseUrl}/api/tg/admin/overview`, {
      headers: { 'X-Telegram-Init-Data': playerSess.initData },
    });
    assert.equal(nonAdminOverview.status, 403);

    const nonAdminConfig = await fetch(`${baseUrl}/api/tg/admin/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': playerSess.initData,
      },
      body: JSON.stringify({ taxRatePercent: '15.00' }),
    });
    assert.equal(nonAdminConfig.status, 403);

    // 4. Admin updates winnings tax config and creates a round via HTTP
    const taxRes = await fetch(`${baseUrl}/api/tg/admin/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': adminSess.initData,
      },
      body: JSON.stringify({
        taxRatePercent: '10.00',
        taxNotes: 'Configured per tax advisor',
      }),
    });
    assert.equal(taxRes.status, 200);

    const createRoundRes = await fetch(`${baseUrl}/api/tg/admin/rounds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': adminSess.initData,
      },
      body: JSON.stringify({
        title: 'Phase 4 UI Integration Round',
        description: 'Testing Mini App HTTP routes end-to-end',
        prizeType: 'CASH',
        prize1Description: '5000 ETB',
        prize2Description: '1500 ETB',
        prize3Description: '500 ETB',
        ticketPrice: '100.00',
        totalTickets: 10,
        paymentAccounts: [
          {
            provider: 'CBE',
            accountNumber: '1000999888777',
            accountHolderName: 'Edil Test Escrow',
          },
        ],
        salesDeadlineIso: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    assert.equal(createRoundRes.status, 201);
    const createdRound = (await createRoundRes.json()) as {
      roundId: string;
      seedHash: string;
    };
    createdRoundIds.push(createdRound.roundId);

    // Track player/admin DB user IDs for cleanup
    const mePlayerRes = await fetch(`${baseUrl}/api/tg/me`, {
      headers: { 'X-Telegram-Init-Data': playerSess.initData },
    });
    const mePlayer = (await mePlayerRes.json()) as { userId: string };
    createdUserIds.push(mePlayer.userId);

    const meAdminRes = await fetch(`${baseUrl}/api/tg/me`, {
      headers: { 'X-Telegram-Init-Data': adminSess.initData },
    });
    const meAdmin = (await meAdminRes.json()) as { userId: string };
    createdUserIds.push(meAdmin.userId);

    // 5. Player accepts rules, reserves Ticket #1, and submits payment proof
    const acceptRes = await fetch(
      `${baseUrl}/api/tg/rounds/${createdRound.roundId}/accept-rules`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': playerSess.initData,
        },
        body: JSON.stringify({ is18OrOlder: true, acceptsRules: true }),
      },
    );
    assert.equal(acceptRes.status, 200);

    const reserveRes = await fetch(
      `${baseUrl}/api/tg/rounds/${createdRound.roundId}/reserve`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': playerSess.initData,
        },
        body: JSON.stringify({ ticketNumber: 1 }),
      },
    );
    assert.equal(reserveRes.status, 201);
    const reservation = (await reserveRes.json()) as {
      reservationId: string;
      exactAmount: string;
    };
    assert.ok(reservation.exactAmount.startsWith('100.'));

    const submitPayRes = await fetch(`${baseUrl}/api/tg/payments/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': playerSess.initData,
      },
      body: JSON.stringify({
        reservationId: reservation.reservationId,
        provider: 'CBE',
        referenceId: 'FT261211UI001',
        payerName: 'UI Test Player',
      }),
    });
    assert.equal(submitPayRes.status, 201);
    const submitPay = (await submitPayRes.json()) as {
      outcome: string;
      submissionId: string;
    };
    assert.equal(submitPay.outcome, 'PENDING_REVIEW');

    // 6. Player activity view reflects reservation & submission
    const activityRes = await fetch(`${baseUrl}/api/tg/my-activity`, {
      headers: { 'X-Telegram-Init-Data': playerSess.initData },
    });
    assert.equal(activityRes.status, 200);
    const activity = (await activityRes.json()) as {
      reservations: Array<{ id: string }>;
      submissions: Array<{ id: string; state: string }>;
    };
    assert.ok(activity.reservations.some((r) => r.id === reservation.reservationId));
    assert.ok(
      activity.submissions.some(
        (s) => s.id === submitPay.submissionId && s.state === 'PENDING_REVIEW',
      ),
    );

    // 7. Admin overview lists pending submission and config; admin approves with bank confirmation
    const overviewRes = await fetch(`${baseUrl}/api/tg/admin/overview`, {
      headers: { 'X-Telegram-Init-Data': adminSess.initData },
    });
    assert.equal(overviewRes.status, 200);
    const overview = (await overviewRes.json()) as {
      config: { taxRatePercent: string };
      pendingSubmissions: Array<{ id: string }>;
    };
    assert.equal(overview.config.taxRatePercent, '10.00');
    assert.ok(overview.pendingSubmissions.some((s) => s.id === submitPay.submissionId));

    const approveRes = await fetch(`${baseUrl}/api/tg/admin/submissions/review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': adminSess.initData,
      },
      body: JSON.stringify({
        submissionId: submitPay.submissionId,
        decision: 'APPROVE',
        adminConfirmedBankArrival: true,
      }),
    });
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()) as {
      outcome: string;
      ticketNumber: number;
    };
    assert.equal(approved.outcome, 'MANUALLY_APPROVED');
    assert.equal(approved.ticketNumber, 1);

    // 8. Verify-draw endpoint exposes seedHash for transparency
    const verifyRes = await fetch(
      `${baseUrl}/api/tg/rounds/${createdRound.roundId}/verify-draw`,
      {
        headers: { 'X-Telegram-Init-Data': playerSess.initData },
      },
    );
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as { seedHash: string };
    assert.equal(verifyJson.seedHash, createdRound.seedHash);

    // 9. Round detail exposes live soldCount, drawTargetAt, and public winners once drawn
    const midRoundRes = await fetch(
      `${baseUrl}/api/tg/rounds/${createdRound.roundId}`,
      { headers: { 'X-Telegram-Init-Data': playerSess.initData } },
    );
    assert.equal(midRoundRes.status, 200);
    const midRoundJson = (await midRoundRes.json()) as {
      round: { soldCount: number; status: string; winners: unknown[] };
    };
    assert.equal(midRoundJson.round.soldCount, 1);
    assert.equal(midRoundJson.round.status, 'OPEN');
    assert.equal(midRoundJson.round.winners.length, 0);

    // Sell remaining 9 tickets via 5 additional players -> triggers CLOSED + drawTargetAt
    for (let i = 0; i < 5; i++) {
      const pSess = (await (
        await fetch(`${baseUrl}/api/dev/test-session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            role: 'player',
            testerId: `live-sellout-p-${i}`,
            displayName: `LiveP${i}`,
          }),
        })
      ).json()) as { initData: string };

      const pMe = (await (
        await fetch(`${baseUrl}/api/tg/me`, {
          headers: { 'X-Telegram-Init-Data': pSess.initData },
        })
      ).json()) as { userId: string };
      createdUserIds.push(pMe.userId);

      await acceptRoundRules({
        roundId: createdRound.roundId,
        userId: pMe.userId,
        is18OrOlder: true,
        acceptsRules: true,
      });

      const nums = i === 4 ? [10] : [i * 2 + 2, i * 2 + 3];
      for (const ticketNumber of nums) {
        const r = await reserveTicket({
          roundId: createdRound.roundId,
          ticketNumber,
          userId: pMe.userId,
          requesterTelegramId: `99${i}${ticketNumber}`,
        });
        const subRes = await fetch(`${baseUrl}/api/tg/payments/submit`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Init-Data': pSess.initData,
          },
          body: JSON.stringify({
            reservationId: r.reservationId,
            provider: 'CBE',
            referenceId: `FT261211LIVE${ticketNumber}`,
            payerName: `LiveP${i}`,
          }),
        });
        const subBody = (await subRes.json()) as { submissionId: string };
        await reviewPaymentSubmission(
          {
            submissionId: subBody.submissionId,
            decision: 'APPROVE',
            adminConfirmedBankArrival: true,
          },
          TEST_ADMIN_TG_ID,
        );
      }
    }

    const closedRoundJson = (await (
      await fetch(`${baseUrl}/api/tg/rounds/${createdRound.roundId}`, {
        headers: { 'X-Telegram-Init-Data': playerSess.initData },
      })
    ).json()) as {
      round: { soldCount: number; status: string; drawTargetAt: string | null };
    };
    assert.equal(closedRoundJson.round.status, 'CLOSED');
    assert.equal(closedRoundJson.round.soldCount, 10);
    assert.ok(closedRoundJson.round.drawTargetAt !== null);

    // Execute draw with valid mock drand beacon and verify live public winners list
    const crypto = await import('node:crypto');
    const sig = crypto.randomBytes(48).toString('hex');
    const randomness = crypto
      .createHash('sha256')
      .update(Buffer.from(sig, 'hex'))
      .digest('hex');
    await executeRoundDraw(createdRound.roundId, async (targetRound) => ({
      round: targetRound,
      randomness,
      signature: sig,
    }));

    const drawnRoundJson = (await (
      await fetch(`${baseUrl}/api/tg/rounds/${createdRound.roundId}`, {
        headers: { 'X-Telegram-Init-Data': playerSess.initData },
      })
    ).json()) as {
      round: {
        status: string;
        winners: Array<{
          rank: number;
          ticketNumber: number;
          winnerDisplayName: string;
        }>;
      };
    };
    assert.equal(drawnRoundJson.round.status, 'DRAWN');
    assert.equal(drawnRoundJson.round.winners.length, 3);
    assert.deepEqual(
      drawnRoundJson.round.winners.map((w) => w.rank),
      [1, 2, 3],
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('Phase 4: Test-Mode preview endpoint refuses requests when LIVE_MODE=true', async () => {
  process.env['LIVE_MODE'] = 'true';
  process.env['TELEGRAM_WEBHOOK_SECRET'] = 'live-webhook-secret';
  process.env['CRON_SECRET'] = 'live-cron-secret';
  resetEnvCacheForTest();

  const { app } = await createApp({ skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/dev/test-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    process.env['LIVE_MODE'] = 'false';
    delete process.env['TELEGRAM_WEBHOOK_SECRET'];
    delete process.env['CRON_SECRET'];
    resetEnvCacheForTest();
  }
});

test('Phase 4: Simultaneous Test-Mode testers get distinct Telegram IDs, users, and ticket ownership', async () => {
  const { app } = await createApp({ skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const adminSess = (await (
      await fetch(`${baseUrl}/api/dev/test-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'admin' }),
      })
    ).json()) as { initData: string };

    const aliceSess = (await (
      await fetch(`${baseUrl}/api/dev/test-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'player',
          testerId: 'tab-alice-1',
          displayName: 'Alice',
        }),
      })
    ).json()) as { initData: string; telegramId: string; firstName: string };

    const bobSess = (await (
      await fetch(`${baseUrl}/api/dev/test-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'player',
          testerId: 'tab-bob-2',
          displayName: 'Bob',
        }),
      })
    ).json()) as { initData: string; telegramId: string; firstName: string };

    assert.notEqual(aliceSess.telegramId, bobSess.telegramId);
    assert.equal(aliceSess.firstName, 'Alice');
    assert.equal(bobSess.firstName, 'Bob');

    const meAlice = (await (
      await fetch(`${baseUrl}/api/tg/me`, {
        headers: { 'X-Telegram-Init-Data': aliceSess.initData },
      })
    ).json()) as { userId: string; telegramId: string; firstName: string };
    createdUserIds.push(meAlice.userId);

    const meBob = (await (
      await fetch(`${baseUrl}/api/tg/me`, {
        headers: { 'X-Telegram-Init-Data': bobSess.initData },
      })
    ).json()) as { userId: string; telegramId: string; firstName: string };
    createdUserIds.push(meBob.userId);

    assert.notEqual(meAlice.userId, meBob.userId);

    // Create a round and verify Alice reserving ticket #1 shows isYours=true for Alice and isYours=false for Bob
    const roundRes = await fetch(`${baseUrl}/api/tg/admin/rounds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': adminSess.initData,
      },
      body: JSON.stringify({
        title: 'Simultaneous Tester Isolation Round',
        description: 'Ensuring simultaneous testers are distinct users',
        prizeType: 'CASH',
        prize1Description: '1000 ETB',
        prize2Description: '500 ETB',
        prize3Description: '200 ETB',
        ticketPrice: '50.00',
        totalTickets: 10,
        paymentAccounts: [
          {
            provider: 'CBE',
            accountNumber: '1000123456789',
            accountHolderName: 'Edil Test',
          },
        ],
        salesDeadlineIso: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    assert.equal(roundRes.status, 201);
    const { roundId } = (await roundRes.json()) as { roundId: string };
    createdRoundIds.push(roundId);

    for (const sess of [aliceSess, bobSess]) {
      const acceptRes = await fetch(`${baseUrl}/api/tg/rounds/${roundId}/accept-rules`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': sess.initData,
        },
        body: JSON.stringify({ is18OrOlder: true, acceptsRules: true }),
      });
      assert.equal(acceptRes.status, 200);
    }

    const aliceReserve = await fetch(`${baseUrl}/api/tg/rounds/${roundId}/reserve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': aliceSess.initData,
      },
      body: JSON.stringify({ ticketNumber: 1 }),
    });
    assert.equal(aliceReserve.status, 201);

    // Bob should also be able to reserve 2 separate tickets independently
    const bobReserve2 = await fetch(`${baseUrl}/api/tg/rounds/${roundId}/reserve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': bobSess.initData,
      },
      body: JSON.stringify({ ticketNumber: 2 }),
    });
    assert.equal(bobReserve2.status, 201);

    const bobGrid = (await (
      await fetch(`${baseUrl}/api/tg/rounds/${roundId}`, {
        headers: { 'X-Telegram-Init-Data': bobSess.initData },
      })
    ).json()) as {
      tickets: Array<{ ticketNumber: number; status: string; isYours: boolean }>;
    };
    const t1 = bobGrid.tickets.find((t) => t.ticketNumber === 1)!;
    const t2 = bobGrid.tickets.find((t) => t.ticketNumber === 2)!;
    assert.equal(t1.status, 'LOCKED');
    assert.equal(t1.isYours, false);
    assert.equal(t2.status, 'LOCKED');
    assert.equal(t2.isYours, true);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

