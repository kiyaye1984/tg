import { asc, eq } from 'drizzle-orm';
import { outbox, rounds, tickets } from '../db/schema.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { getEnv } from '../lib/env.ts';
import type { DbTransaction, LockedRoundRow } from '../lib/locking.ts';
import { anonymousOwnerTag } from './roundService.ts';

// drand League of Entropy quicknet chain parameters
export const DRAND_QUICKNET_CHAIN_HASH =
  '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971';
export const DRAND_QUICKNET_GENESIS_SEC = 1692803367;
export const DRAND_QUICKNET_PERIOD_SEC = 3;

export function getDrandRoundTimestamp(drandRound: bigint | number): Date {
  const epochSec =
    DRAND_QUICKNET_GENESIS_SEC + Number(drandRound) * DRAND_QUICKNET_PERIOD_SEC;
  return new Date(epochSec * 1000);
}

export function computeTargetDrandRound(
  now: Date,
  offsetSeconds?: number,
): bigint {
  const effectiveOffset =
    offsetSeconds !== undefined
      ? offsetSeconds
      : getEnv().LIVE_MODE
        ? 60
        : 12;
  const targetEpochSec = Math.floor(now.getTime() / 1000) + effectiveOffset;
  const roundNum = Math.ceil(
    (targetEpochSec - DRAND_QUICKNET_GENESIS_SEC) / DRAND_QUICKNET_PERIOD_SEC,
  );
  return BigInt(Math.max(1, roundNum));
}

export function buildCanonicalTicketList(
  roundId: string,
  soldTickets: Array<{ ticketNumber: number; ownerId: string | null }>,
): Array<{ ticketNumber: number; anonymousOwnerId: string }> {
  return [...soldTickets]
    .sort((a, b) => a.ticketNumber - b.ticketNumber)
    .map((t) => {
      if (!t.ownerId) {
        throw new Error(`Sold ticket #${t.ticketNumber} is missing ownerId`);
      }
      return {
        ticketNumber: t.ticketNumber,
        anonymousOwnerId: anonymousOwnerTag(roundId, t.ownerId),
      };
    });
}

export function computeTicketListHash(
  canonicalList: Array<{ ticketNumber: number; anonymousOwnerId: string }>,
): string {
  return sha256Hex(JSON.stringify(canonicalList));
}

/**
 * Finalizes sell-out inside the same transaction where the last ticket becomes SOLD:
 * - Sets status = CLOSED
 * - Computes and persists listHash of sorted (ticketNumber, anonymousOwnerId)
 * - Fixes a future drandRound ahead (12s in Test Mode, 60s in Live Mode by default)
 * - Writes sell-out commitment notification to Outbox
 */
export async function finalizeRoundSelloutIfCompleteInTx(
  tx: DbTransaction,
  round: LockedRoundRow,
  now: Date = new Date(),
  drandOffsetSeconds?: number,
): Promise<{
  closed: boolean;
  listHash?: string;
  drandRound?: string;
}> {
  if (round.status !== 'OPEN') {
    return { closed: false };
  }

  const allTickets = await tx
    .select({
      ticketNumber: tickets.ticketNumber,
      status: tickets.status,
      ownerId: tickets.ownerId,
    })
    .from(tickets)
    .where(eq(tickets.roundId, round.id))
    .orderBy(asc(tickets.ticketNumber));

  if (allTickets.length !== round.totalTickets) {
    return { closed: false };
  }

  const allSold = allTickets.every((t) => t.status === 'SOLD' && t.ownerId);
  if (!allSold) {
    return { closed: false };
  }

  const canonicalList = buildCanonicalTicketList(round.id, allTickets);
  const listHash = computeTicketListHash(canonicalList);
  const drandRound = computeTargetDrandRound(now, drandOffsetSeconds);

  await tx
    .update(rounds)
    .set({
      status: 'CLOSED',
      listHash,
      drandRound,
      closedAt: now,
      updatedAt: now,
    })
    .where(eq(rounds.id, round.id));

  await tx.insert(outbox).values({
    messageType: 'ROUND_CLOSED_COMMITMENT',
    payload: {
      roundId: round.id,
      title: round.title,
      seedHash: round.seedHash,
      listHash,
      drandRound: drandRound.toString(),
      publicTicketList: canonicalList,
    },
    deduplicationKey: `round_closed:${round.id}`,
  });

  return {
    closed: true,
    listHash,
    drandRound: drandRound.toString(),
  };
}
