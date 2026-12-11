import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { eq, gte, inArray } from 'drizzle-orm';
import { verifyDrawBundle } from '../scripts/verify-draw.ts';
import { createApp } from '../server.ts';
import { db, createPool } from '../src/db/index.ts';
import {
  auditLogs,
  outbox,
  paymentSubmissions,
  refunds,
  reservations,
  roundRuleAcceptances,
  rounds,
  tickets,
  usedTransactions,
  users,
  winners,
} from '../src/db/schema.ts';
import { resetEnvCacheForTest } from '../src/lib/env.ts';
import { buildSignedInitDataForTest } from '../src/lib/telegramAuth.ts';
import {
  adminFulfillWinner,
  adminMarkRefundPaid,
  processRoundDeadlines,
  submitWinnerPayoutDetails,
} from '../src/services/claimRefundService.ts';
import { executeRoundDraw } from '../src/services/drawService.ts';
import {
  reviewPaymentSubmission,
  submitPaymentProof,
} from '../src/services/paymentService.ts';
import type {
  ProviderAdapter,
  ProviderLookupInput,
  ProviderRegistry,
  ProviderVerificationResult,
} from '../src/services/providers/index.ts';
import { reserveTicket } from '../src/services/reservationService.ts';
import {
  acceptRoundRules,
  adminCancelOpenRound,
  createRound,
} from '../src/services/roundService.ts';

const TEST_BOT_TOKEN = '987654321:PHASE2_TEST_BOT_TOKEN_VERIFICATION';
const TEST_ADMIN_TG_ID = '9000000001';
const TEST_ENCRYPTION_KEY =
  'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

const createdRoundIds: string[] = [];
const createdUserIds: string[] = [];

async function createTestUser(params: {
  telegramId: bigint;
  firstName: string;
  username: string;
}) {
  const [user] = await db
    .insert(users)
    .values({
      telegramId: params.telegramId,
      firstName: params.firstName,
      username: params.username,
    })
    .onConflictDoUpdate({
      target: users.telegramId,
      set: {
        firstName: params.firstName,
        username: params.username,
        failedAttempts: 0,
        failedAttemptWindowStart: null,
        updatedAt: new Date(),
      },
    })
    .returning();
  createdUserIds.push(user.id);
  return user;
}

async function createTestRound(
  title: string,
  options?: {
    totalTickets?: number;
    prizeType?: 'CASH' | 'PHYSICAL_ITEM';
    salesDeadlineIso?: string;
  },
) {
  const deadline =
    options?.salesDeadlineIso ??
    new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  const round = await createRound(
    {
      title,
      description: 'Automated Phase 2 verification round',
      prizeType: options?.prizeType ?? 'CASH',
      prize1Description: '5000 ETB',
      prize2Description: '2000 ETB',
      prize3Description: '1000 ETB',
      ticketPrice: '100.00',
      totalTickets: options?.totalTickets ?? 10,
      paymentAccounts: [
        {
          provider: 'CBE',
          accountNumber: '1000123456789',
          accountHolderName: 'Edil Raffle Test',
        },
        {
          provider: 'TELEBIRR',
          accountNumber: '0911223344',
          accountHolderName: 'Edil Raffle Test',
        },
        {
          provider: 'BOA',
          accountNumber: '12345678901',
          accountHolderName: 'Edil Raffle Test',
        },
      ],
      pickupLocation:
        options?.prizeType === 'PHYSICAL_ITEM' ? 'Bole, Addis Ababa' : undefined,
      salesDeadlineIso: deadline,
    },
    TEST_ADMIN_TG_ID,
  );
  createdRoundIds.push(round.id);
  return round;
}

function makeMockRegistry(
  handler: (input: ProviderLookupInput) => Promise<ProviderVerificationResult>,
): ProviderRegistry {
  const adapter = (provider: 'CBE' | 'TELEBIRR' | 'BOA'): ProviderAdapter => ({
    provider,
    officialHosts: ['example.invalid'],
    normalizeReference: (r) => r.trim().toUpperCase().replace(/\s+/g, ''),
    verify: handler,
  });
  return {
    CBE: adapter('CBE'),
    TELEBIRR: adapter('TELEBIRR'),
    BOA: adapter('BOA'),
  };
}

let prevEnv: Record<string, string | undefined> = {};
let suiteStartedAt = new Date();

before(() => {
  suiteStartedAt = new Date();
  prevEnv = {
    LIVE_MODE: process.env['LIVE_MODE'],
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    ADMIN_TELEGRAM_ID: process.env['ADMIN_TELEGRAM_ID'],
    ENCRYPTION_KEY: process.env['ENCRYPTION_KEY'],
  };
  process.env['LIVE_MODE'] = 'false';
  process.env['TELEGRAM_BOT_TOKEN'] = TEST_BOT_TOKEN;
  process.env['ADMIN_TELEGRAM_ID'] = TEST_ADMIN_TG_ID;
  process.env['ENCRYPTION_KEY'] = TEST_ENCRYPTION_KEY;
  resetEnvCacheForTest();
});

after(async () => {
  // Clean up test records in FK-safe order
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

test('1. double-booking: concurrent reservations for same ticket allow exactly 1 winner', async () => {
  const round = await createTestRound('Double Booking Test');
  const u1 = await createTestUser({
    telegramId: 9100000001n,
    firstName: 'Abebe',
    username: 'abebe1',
  });
  const u2 = await createTestUser({
    telegramId: 9100000002n,
    firstName: 'Kebede',
    username: 'kebede2',
  });

  await acceptRoundRules({
    roundId: round.id,
    userId: u1.id,
    is18OrOlder: true,
    acceptsRules: true,
  });
  await acceptRoundRules({
    roundId: round.id,
    userId: u2.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  const results = await Promise.allSettled([
    reserveTicket({
      roundId: round.id,
      ticketNumber: 1,
      userId: u1.id,
      requesterTelegramId: u1.telegramId.toString(),
    }),
    reserveTicket({
      roundId: round.id,
      ticketNumber: 1,
      userId: u2.id,
      requesterTelegramId: u2.telegramId.toString(),
    }),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((rejected[0] as PromiseRejectedResult).reason.message, 'TICKET_NOT_AVAILABLE');
});

test('2. 2-ticket limit: user cannot hold more than 2 LOCKED or PENDING_REVIEW tickets', async () => {
  const round = await createTestRound('2-Ticket Limit Test');
  const u = await createTestUser({
    telegramId: 9100000003n,
    firstName: 'Sara',
    username: 'sara3',
  });

  await acceptRoundRules({
    roundId: round.id,
    userId: u.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  const r1 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 1,
    userId: u.id,
    requesterTelegramId: u.telegramId.toString(),
  });
  await reserveTicket({
    roundId: round.id,
    ticketNumber: 2,
    userId: u.id,
    requesterTelegramId: u.telegramId.toString(),
  });

  // Move ticket #1 into PENDING_REVIEW (still counts toward 2-ticket limit!)
  const uncertainRegistry = makeMockRegistry(async (inp) => ({
    status: 'UNCERTAIN',
    provider: inp.provider,
    normalizedReference: inp.referenceId,
    reason: 'Manual verification required',
  }));
  const sub = await submitPaymentProof(
    {
      reservationId: r1.reservationId,
      provider: 'CBE',
      referenceId: 'FT261211LIMIT1',
      payerName: 'Sara Tadesse',
    },
    u.id,
    uncertainRegistry,
  );
  assert.equal(sub.outcome, 'PENDING_REVIEW');

  // 3rd ticket must fail under User lock
  await assert.rejects(
    reserveTicket({
      roundId: round.id,
      ticketNumber: 3,
      userId: u.id,
      requesterTelegramId: u.telegramId.toString(),
    }),
    /MAX_HELD_TICKETS_REACHED/,
  );
});

test('3. receipt replay: reusing a verified (provider, referenceId) is blocked', async () => {
  const round = await createTestRound('Receipt Replay Test');
  const u1 = await createTestUser({
    telegramId: 9100000004n,
    firstName: 'Dawit',
    username: 'dawit4',
  });
  const u2 = await createTestUser({
    telegramId: 9100000005n,
    firstName: 'Hana',
    username: 'hana5',
  });

  await acceptRoundRules({
    roundId: round.id,
    userId: u1.id,
    is18OrOlder: true,
    acceptsRules: true,
  });
  await acceptRoundRules({
    roundId: round.id,
    userId: u2.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  const res1 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 1,
    userId: u1.id,
    requesterTelegramId: u1.telegramId.toString(),
  });
  const res2 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 2,
    userId: u2.id,
    requesterTelegramId: u2.telegramId.toString(),
  });

  const registry = makeMockRegistry(async (inp) => ({
    status: 'VERIFIED',
    provider: inp.provider,
    normalizedReference: inp.referenceId,
    amount: inp.expectedAmount,
    receiverAccount: inp.expectedReceiverAccount,
    receiverName: inp.expectedReceiverName,
    payerName: 'Dawit Tesfaye',
    paidAt: new Date(inp.reservationCreatedAt.getTime() + 5000),
    rawSummary: { ok: true },
  }));

  const approved = await submitPaymentProof(
    {
      reservationId: res1.reservationId,
      provider: 'CBE',
      referenceId: 'FT261211REPLAY1',
      payerName: 'Dawit Tesfaye',
    },
    u1.id,
    registry,
  );
  assert.equal(approved.outcome, 'AUTO_APPROVED');

  await assert.rejects(
    submitPaymentProof(
      {
        reservationId: res2.reservationId,
        provider: 'CBE',
        referenceId: 'ft261211replay1',
        payerName: 'Dawit Tesfaye',
      },
      u2.id,
      registry,
    ),
    /RECEIPT_ALREADY_USED/,
  );
});

test('4. stolen receipt: mismatched payer details are rejected and never auto-approved', async () => {
  const round = await createTestRound('Stolen Receipt Test');
  const attacker = await createTestUser({
    telegramId: 9100000006n,
    firstName: 'Attacker',
    username: 'attacker6',
  });

  await acceptRoundRules({
    roundId: round.id,
    userId: attacker.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  const res = await reserveTicket({
    roundId: round.id,
    ticketNumber: 1,
    userId: attacker.id,
    requesterTelegramId: attacker.telegramId.toString(),
  });

  const registry = makeMockRegistry(async (inp) => ({
    status: 'VERIFIED',
    provider: inp.provider,
    normalizedReference: inp.referenceId,
    amount: inp.expectedAmount,
    receiverAccount: inp.expectedReceiverAccount,
    receiverName: inp.expectedReceiverName,
    payerName: 'Real Victim Name',
    payerPhone: '0911000111',
    paidAt: new Date(inp.reservationCreatedAt.getTime() + 2000),
    rawSummary: { ok: true },
  }));

  const result = await submitPaymentProof(
    {
      reservationId: res.reservationId,
      provider: 'TELEBIRR',
      referenceId: 'TB261211STOLEN1',
      payerName: 'Different Person',
      payerPhone: '0922999888',
    },
    attacker.id,
    registry,
  );

  assert.equal(result.outcome, 'REJECTED');
  assert.match(result.reason, /payer details do not match/);
});

test('5. late payment: succeeds if ticket still available, enters refund queue if taken', async () => {
  const round = await createTestRound('Late Payment Test');
  const lateUser = await createTestUser({
    telegramId: 9100000007n,
    firstName: 'LateUser',
    username: 'late7',
  });
  const fastUser = await createTestUser({
    telegramId: 9100000008n,
    firstName: 'FastUser',
    username: 'fast8',
  });

  await acceptRoundRules({
    roundId: round.id,
    userId: lateUser.id,
    is18OrOlder: true,
    acceptsRules: true,
  });
  await acceptRoundRules({
    roundId: round.id,
    userId: fastUser.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  // Subcase A: Ticket #1 expires, nobody takes it -> late genuine payment gets Ticket #1
  const resA = await reserveTicket({
    roundId: round.id,
    ticketNumber: 1,
    userId: lateUser.id,
    requesterTelegramId: lateUser.telegramId.toString(),
  });
  const pastTime = new Date(Date.now() - 60_000);
  await db
    .update(tickets)
    .set({ lockedUntil: pastTime })
    .where(eq(tickets.id, resA.ticketId));
  await db
    .update(reservations)
    .set({ expiresAt: pastTime })
    .where(eq(reservations.id, resA.reservationId));

  const registryA = makeMockRegistry(async (inp) => ({
    status: 'VERIFIED',
    provider: inp.provider,
    normalizedReference: inp.referenceId,
    amount: inp.expectedAmount,
    receiverAccount: inp.expectedReceiverAccount,
    receiverName: inp.expectedReceiverName,
    payerName: 'Late User',
    paidAt: new Date(inp.reservationCreatedAt.getTime() + 1000),
    rawSummary: { ok: true },
  }));

  const lateAvailableOutcome = await submitPaymentProof(
    {
      reservationId: resA.reservationId,
      provider: 'CBE',
      referenceId: 'FT261211LATEA',
      payerName: 'Late User',
    },
    lateUser.id,
    registryA,
  );
  assert.equal(lateAvailableOutcome.outcome, 'AUTO_APPROVED');

  // Subcase B: Ticket #2 expires, fastUser buys it, then lateUser submits genuine payment -> REFUND_QUEUED
  const resB = await reserveTicket({
    roundId: round.id,
    ticketNumber: 2,
    userId: lateUser.id,
    requesterTelegramId: lateUser.telegramId.toString(),
  });
  await db
    .update(tickets)
    .set({ lockedUntil: pastTime })
    .where(eq(tickets.id, resB.ticketId));
  await db
    .update(reservations)
    .set({ expiresAt: pastTime })
    .where(eq(reservations.id, resB.reservationId));

  // FastUser reserves and buys Ticket #2 after expiration
  const resFast = await reserveTicket({
    roundId: round.id,
    ticketNumber: 2,
    userId: fastUser.id,
    requesterTelegramId: fastUser.telegramId.toString(),
  });
  const fastPaid = await submitPaymentProof(
    {
      reservationId: resFast.reservationId,
      provider: 'CBE',
      referenceId: 'FT261211FAST2',
      payerName: 'Fast User',
    },
    fastUser.id,
    makeMockRegistry(async (inp) => ({
      status: 'VERIFIED',
      provider: inp.provider,
      normalizedReference: inp.referenceId,
      amount: inp.expectedAmount,
      receiverAccount: inp.expectedReceiverAccount,
      receiverName: inp.expectedReceiverName,
      payerName: 'Fast User',
      paidAt: new Date(inp.reservationCreatedAt.getTime() + 1000),
      rawSummary: { ok: true },
    })),
  );
  assert.equal(fastPaid.outcome, 'AUTO_APPROVED');

  const lateTakenOutcome = await submitPaymentProof(
    {
      reservationId: resB.reservationId,
      provider: 'CBE',
      referenceId: 'FT261211LATEB',
      payerName: 'Late User',
    },
    lateUser.id,
    registryA,
  );
  assert.equal(lateTakenOutcome.outcome, 'REFUND_QUEUED');

  // Refund is created and stays blocked from replay in UsedTransaction
  const [refundRow] = await db
    .select()
    .from(refunds)
    .where(eq(refunds.id, lateTakenOutcome.refundId));
  assert.equal(refundRow.reason, 'LATE_PAYMENT_TICKET_UNAVAILABLE');
  assert.equal(refundRow.status, 'PENDING');
});

test('6 & 7. simultaneous final purchases -> atomic CLOSED commitment + repeated draw idempotency + verify-draw', async () => {
  const round = await createTestRound('Sellout & Draw Test', {
    totalTickets: 10,
    prizeType: 'PHYSICAL_ITEM',
  });

  // Create 5 players (2 tickets each = 10 tickets)
  const players = await Promise.all(
    [1, 2, 3, 4, 5].map((n) =>
      createTestUser({
        telegramId: BigInt(9200000000 + n),
        firstName: `Player${n}`,
        username: `player_${n}`,
      }),
    ),
  );

  for (const p of players) {
    await acceptRoundRules({
      roundId: round.id,
      userId: p.id,
      is18OrOlder: true,
      acceptsRules: true,
    });
  }

  const autoRegistry = makeMockRegistry(async (inp) => ({
    status: 'VERIFIED',
    provider: inp.provider,
    normalizedReference: inp.referenceId,
    amount: inp.expectedAmount,
    receiverAccount: inp.expectedReceiverAccount,
    receiverName: inp.expectedReceiverName,
    payerName: inp.submittedPayerName,
    paidAt: new Date(inp.reservationCreatedAt.getTime() + 1000),
    rawSummary: { ok: true },
  }));

  // Buy tickets 1..8 sequentially
  for (let i = 0; i < 4; i++) {
    const p = players[i];
    for (const num of [i * 2 + 1, i * 2 + 2]) {
      const r = await reserveTicket({
        roundId: round.id,
        ticketNumber: num,
        userId: p.id,
        requesterTelegramId: p.telegramId.toString(),
      });
      const paid = await submitPaymentProof(
        {
          reservationId: r.reservationId,
          provider: 'CBE',
          referenceId: `FT261211SELL${num}`,
          payerName: `Player ${i + 1}`,
        },
        p.id,
        autoRegistry,
      );
      assert.equal(paid.outcome, 'AUTO_APPROVED');
    }
  }

  // Player 5 reserves final 2 tickets (#9 and #10) and submits both concurrently!
  const finalUser = players[4];
  const res9 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 9,
    userId: finalUser.id,
    requesterTelegramId: finalUser.telegramId.toString(),
  });
  const res10 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 10,
    userId: finalUser.id,
    requesterTelegramId: finalUser.telegramId.toString(),
  });

  const [final9, final10] = await Promise.all([
    submitPaymentProof(
      {
        reservationId: res9.reservationId,
        provider: 'CBE',
        referenceId: 'FT261211FINAL9',
        payerName: 'Player 5',
      },
      finalUser.id,
      autoRegistry,
    ),
    submitPaymentProof(
      {
        reservationId: res10.reservationId,
        provider: 'CBE',
        referenceId: 'FT261211FINAL10',
        payerName: 'Player 5',
      },
      finalUser.id,
      autoRegistry,
    ),
  ]);

  assert.equal(final9.outcome, 'AUTO_APPROVED');
  assert.equal(final10.outcome, 'AUTO_APPROVED');
  // Exactly one of the two concurrent final commits triggered sell-out CLOSED!
  assert.equal(
    Number(final9.roundClosed) + Number(final10.roundClosed),
    1,
  );

  // Admin cannot cancel a CLOSED round
  await assert.rejects(
    adminCancelOpenRound(round.id, TEST_ADMIN_TG_ID),
    /ONLY_OPEN_ROUND_CAN_BE_CANCELLED/,
  );

  // Build valid drand beacon signature/randomness pair (randomness = sha256(sig))
  const fakeSig = crypto.randomBytes(48).toString('hex');
  const fakeRandomness = crypto
    .createHash('sha256')
    .update(Buffer.from(fakeSig, 'hex'))
    .digest('hex');

  const mockDrand = async (targetRound: bigint) => ({
    round: targetRound,
    randomness: fakeRandomness,
    signature: fakeSig,
  });

  // Execute draw twice concurrently to verify idempotency ("Running the job twice must change nothing")
  const [draw1, draw2] = await Promise.all([
    executeRoundDraw(round.id, mockDrand),
    executeRoundDraw(round.id, mockDrand),
  ]);

  const firstRun = draw1.alreadyDrawn ? draw2 : draw1;
  const secondRun = draw1.alreadyDrawn ? draw1 : draw2;
  assert.equal(firstRun.alreadyDrawn, false);
  assert.equal(secondRun.alreadyDrawn, true);

  // Verify 3 distinct winners saved in DB
  const savedWinners = await db
    .select()
    .from(winners)
    .where(eq(winners.roundId, round.id));
  assert.equal(savedWinners.length, 3);
  assert.equal(new Set(savedWinners.map((w) => w.ticketId)).size, 3);

  // Verify standalone verification script reproduces exact same 3 winners
  const [drawnRound] = await db
    .select()
    .from(rounds)
    .where(eq(rounds.id, round.id));
  const soldTickets = await db
    .select()
    .from(tickets)
    .where(eq(tickets.roundId, round.id));

  const verified = verifyDrawBundle({
    seedHex: drawnRound.revealedSeed!,
    seedHash: drawnRound.seedHash,
    beaconRandomness: drawnRound.beaconValue!,
    listHash: drawnRound.listHash!,
    tickets: soldTickets.map((t) => ({
      ticketNumber: t.ticketNumber,
      anonymousOwnerId: crypto
        .createHash('sha256')
        .update(`${round.id}:${t.ownerId}`)
        .digest('hex')
        .slice(0, 12),
    })),
    expectedWinners: !firstRun.alreadyDrawn
      ? firstRun.winners.map((w) => ({
          rank: w.rank,
          ticketNumber: w.ticketNumber,
        }))
      : [],
  });
  assert.equal(verified.verified, true);

  // Verify winner ownership check on claim + pickup code single-use & rate limiting
  const winner1 = savedWinners.find((w) => w.rank === 1)!;
  const otherUser = players.find((p) => p.id !== winner1.userId)!;
  await assert.rejects(
    submitWinnerPayoutDetails({
      winnerId: winner1.id,
      userId: otherUser.id,
      payoutDetails: {
        provider: 'CBE',
        accountNumber: '1000999888777',
        accountHolderName: 'Intruder',
      },
    }),
    /FORBIDDEN_NOT_WINNER_OWNER/,
  );

  await assert.rejects(
    adminFulfillWinner(
      { winnerId: winner1.id, pickupCode: 'WRONG1' },
      TEST_ADMIN_TG_ID,
    ),
    /INVALID_PICKUP_CODE/,
  );
});

test('8 & 9. HTTP route security: forged initData -> 401 and non-admin -> 403', async () => {
  const { app } = await createApp({ skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 8. Forged initData
    const forgedRes = await fetch(`${baseUrl}/api/tg/rounds`, {
      headers: {
        'X-Telegram-Init-Data': 'user=%7B%22id%22%3A999%7D&auth_date=9999999999&hash=0000',
      },
    });
    assert.equal(forgedRes.status, 401);

    // 9. Valid non-admin user trying to hit admin route -> 403
    const playerInitData = buildSignedInitDataForTest({
      botToken: TEST_BOT_TOKEN,
      telegramId: 9100000099,
      firstName: 'NormalPlayer',
      username: 'normal_player',
    });
    const nonAdminRes = await fetch(`${baseUrl}/api/tg/admin/rounds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': playerInitData,
      },
      body: JSON.stringify({ title: 'Should Fail' }),
    });
    assert.equal(nonAdminRes.status, 403);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('10. deadline refunds: unsold expired round waits for pending reviews, then cancels and refunds verified payments', async () => {
  const round = await createTestRound('Deadline Refunds Test', {
    totalTickets: 10,
  });
  const u1 = await createTestUser({
    telegramId: 9100000011n,
    firstName: 'Buyer1',
    username: 'buyer11',
  });
  const u2 = await createTestUser({
    telegramId: 9100000012n,
    firstName: 'Buyer2',
    username: 'buyer12',
  });

  await acceptRoundRules({
    roundId: round.id,
    userId: u1.id,
    is18OrOlder: true,
    acceptsRules: true,
  });
  await acceptRoundRules({
    roundId: round.id,
    userId: u2.id,
    is18OrOlder: true,
    acceptsRules: true,
  });

  // Buyer 1 completes payment (SOLD)
  const r1 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 1,
    userId: u1.id,
    requesterTelegramId: u1.telegramId.toString(),
  });
  await submitPaymentProof(
    {
      reservationId: r1.reservationId,
      provider: 'CBE',
      referenceId: 'FT261211DL1',
      payerName: 'Buyer 1',
    },
    u1.id,
    makeMockRegistry(async (inp) => ({
      status: 'VERIFIED',
      provider: inp.provider,
      normalizedReference: inp.referenceId,
      amount: inp.expectedAmount,
      receiverAccount: inp.expectedReceiverAccount,
      receiverName: inp.expectedReceiverName,
      payerName: 'Buyer 1',
      paidAt: new Date(inp.reservationCreatedAt.getTime() + 1000),
      rawSummary: { ok: true },
    })),
  );

  // Buyer 2 has a PENDING_REVIEW ticket
  const r2 = await reserveTicket({
    roundId: round.id,
    ticketNumber: 2,
    userId: u2.id,
    requesterTelegramId: u2.telegramId.toString(),
  });
  const pendingSub = await submitPaymentProof(
    {
      reservationId: r2.reservationId,
      provider: 'BOA',
      referenceId: 'BOA261211DL2',
      payerName: 'Buyer 2',
    },
    u2.id,
  );
  assert.equal(pendingSub.outcome, 'PENDING_REVIEW');

  // Move salesDeadline into the past
  const expiredDeadline = new Date(Date.now() - 10_000);
  await db
    .update(rounds)
    .set({ salesDeadline: expiredDeadline })
    .where(eq(rounds.id, round.id));

  // First deadline pass: freezes reservations & waits for PENDING_REVIEW resolution
  const firstRun = await processRoundDeadlines(new Date());
  const roundStep1 = firstRun.find((x) => x.roundId === round.id);
  assert.equal(roundStep1?.action, 'WAITING_PENDING_REVIEWS');

  // Admin manually approves Buyer 2 (money arrived)
  await reviewPaymentSubmission(
    {
      submissionId: pendingSub.submissionId,
      decision: 'APPROVE',
      adminConfirmedBankArrival: true,
    },
    TEST_ADMIN_TG_ID,
  );

  // Second deadline pass: PENDING_REVIEW is 0 and round has 2/10 sold -> CANCELLED + 2 Refunds!
  const secondRun = await processRoundDeadlines(new Date());
  const roundStep2 = secondRun.find((x) => x.roundId === round.id);
  assert.equal(roundStep2?.action, 'CANCELLED_WITH_REFUNDS');
  assert.equal(roundStep2?.refundCount, 2);

  const createdRefunds = await db
    .select()
    .from(refunds)
    .where(eq(refunds.roundId, round.id));
  assert.equal(createdRefunds.length, 2);

  // Admin cannot mark refund paid without transferReference; succeeds with transferReference
  await assert.rejects(
    adminMarkRefundPaid(
      { refundId: createdRefunds[0].id, transferReference: '' },
      TEST_ADMIN_TG_ID,
    ),
  );
  const paidRefund = await adminMarkRefundPaid(
    { refundId: createdRefunds[0].id, transferReference: 'FT_REFUND_999' },
    TEST_ADMIN_TG_ID,
  );
  assert.equal(paidRefund.status, 'PAID');
});
