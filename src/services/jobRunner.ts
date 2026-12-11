import { and, eq, isNotNull } from 'drizzle-orm';
import { getTelegramBot, sendViaGrammyBot } from '../bot/telegramBot.ts';
import { db } from '../db/index.ts';
import { rounds } from '../db/schema.ts';
import {
  cleanupExpiredReservations,
  processRoundDeadlines,
} from './claimRefundService.ts';
import {
  fetchAndVerifyDrandBeacon,
  type DrandBeaconFetcher,
} from './drandClient.ts';
import { executeRoundDraw } from './drawService.ts';
import {
  dispatchOutboxBatch,
  type TelegramMessageSender,
} from './outboxService.ts';
import {
  DRAND_QUICKNET_GENESIS_SEC,
  DRAND_QUICKNET_PERIOD_SEC,
} from './selloutService.ts';

export async function processReadyDraws(
  drandFetcher: DrandBeaconFetcher = fetchAndVerifyDrandBeacon,
  now: Date = new Date(),
) {
  const closedRounds = await db
    .select({
      id: rounds.id,
      drandRound: rounds.drandRound,
    })
    .from(rounds)
    .where(and(eq(rounds.status, 'CLOSED'), isNotNull(rounds.drandRound)));

  const nowSec = Math.floor(now.getTime() / 1000);
  const results: Array<{
    roundId: string;
    status: 'DRAWN' | 'ALREADY_DRAWN' | 'WAITING_BEACON' | 'NOT_YET_DUE' | 'ERROR';
    error?: string;
  }> = [];

  for (const r of closedRounds) {
    if (r.drandRound === null) continue;
    const targetEpochSec =
      DRAND_QUICKNET_GENESIS_SEC +
      Number(r.drandRound) * DRAND_QUICKNET_PERIOD_SEC;

    if (nowSec < targetEpochSec) {
      results.push({ roundId: r.id, status: 'NOT_YET_DUE' });
      continue;
    }

    try {
      const outcome = await executeRoundDraw(r.id, drandFetcher);
      results.push({
        roundId: r.id,
        status: outcome.alreadyDrawn ? 'ALREADY_DRAWN' : 'DRAWN',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Draw error';
      if (message === 'DRAND_BEACON_UNAVAILABLE') {
        results.push({ roundId: r.id, status: 'WAITING_BEACON' });
      } else {
        results.push({ roundId: r.id, status: 'ERROR', error: message });
      }
    }
  }

  return results;
}

export async function runScheduledTick(options?: {
  now?: Date;
  drandFetcher?: DrandBeaconFetcher;
  messageSender?: TelegramMessageSender;
}) {
  const now = options?.now ?? new Date();
  const cleanup = await cleanupExpiredReservations(now);
  const deadlines = await processRoundDeadlines(now);
  const draws = await processReadyDraws(options?.drandFetcher, now);

  let outboxResult:
    | { claimed: number; sentCount: number; failedCount: number; skipped?: boolean }
    | undefined;

  const sender =
    options?.messageSender ??
    (getTelegramBot()
      ? (msg) => sendViaGrammyBot(msg)
      : undefined);

  if (sender) {
    outboxResult = await dispatchOutboxBatch(sender);
  } else {
    outboxResult = { claimed: 0, sentCount: 0, failedCount: 0, skipped: true };
  }

  return {
    utcTime: now.toISOString(),
    cleanup,
    deadlines,
    draws,
    outbox: outboxResult,
  };
}

let inFlightAutoDrawCheck: Promise<void> | null = null;
let lastAutoCheckAtMs = 0;

/**
 * Lightweight coalesced check used when clients poll a CLOSED round or on background interval:
 * runs outside any DB transaction, fetches due drand beacons, executes atomic draw, and dispatches Telegram outbox.
 */
export async function triggerAutoDrawAndOutboxIfDue(
  minIntervalMs = 1500,
): Promise<void> {
  if (inFlightAutoDrawCheck) {
    return inFlightAutoDrawCheck;
  }
  const nowMs = Date.now();
  if (nowMs - lastAutoCheckAtMs < minIntervalMs) {
    return;
  }

  inFlightAutoDrawCheck = (async () => {
    try {
      lastAutoCheckAtMs = Date.now();
      const draws = await processReadyDraws(fetchAndVerifyDrandBeacon, new Date());
      const anyDrawn = draws.some((d) => d.status === 'DRAWN');
      if (anyDrawn && getTelegramBot()) {
        await dispatchOutboxBatch((msg) => sendViaGrammyBot(msg));
      }
    } catch (err) {
      console.error('Auto draw check error:', err);
    } finally {
      inFlightAutoDrawCheck = null;
    }
  })();

  return inFlightAutoDrawCheck;
}
