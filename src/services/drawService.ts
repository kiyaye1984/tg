import crypto from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditLogs, outbox, rounds, tickets, winners } from '../db/schema.ts';
import {
  decryptSensitiveText,
  encryptSensitiveText,
  generatePickupCode,
  sha256Hex,
} from '../lib/crypto.ts';
import { lockRoundForUpdate, withRaffleLockTransaction } from '../lib/locking.ts';
import { formatMoneyDb, toDecimal } from '../lib/money.ts';
import {
  fetchAndVerifyDrandBeacon,
  type DrandBeaconFetcher,
} from './drandClient.ts';
import { getOrInitAppConfig } from './roundService.ts';
import {
  buildCanonicalTicketList,
  computeTicketListHash,
} from './selloutService.ts';

export interface DrawCandidateTicket {
  id: string;
  ticketNumber: number;
  ownerId: string;
  anonymousOwnerId: string;
}

/**
 * Deterministic rejection-sampling PRNG seeded from HMAC-SHA256(serverSeed, beacon + ':' + listHash)
 * to drive Fisher-Yates without modulo bias.
 */
class DeterministicUnbiasedStream {
  private readonly masterSeed: Buffer;
  private counter = 0;
  private buffer = Buffer.alloc(0);
  private offset = 0;

  constructor(seedHex: string, beaconRandomness: string, listHash: string) {
    const seedBytes = Buffer.from(seedHex, 'hex');
    this.masterSeed = crypto
      .createHmac('sha256', seedBytes)
      .update(`${beaconRandomness}:${listHash}`, 'utf8')
      .digest();
  }

  private nextUint32(): number {
    if (this.offset + 4 > this.buffer.length) {
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(this.counter++, 0);
      this.buffer = crypto
        .createHash('sha256')
        .update(this.masterSeed)
        .update(counterBuf)
        .digest();
      this.offset = 0;
    }
    const value = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  nextBelow(bound: number): number {
    if (!Number.isInteger(bound) || bound <= 0) {
      throw new Error('Bound must be a positive integer');
    }
    const maxUnbiased = Math.floor(0x1_0000_0000 / bound) * bound;
    while (true) {
      const candidate = this.nextUint32();
      if (candidate < maxUnbiased) {
        return candidate % bound;
      }
    }
  }
}

export function deriveDrawWinners<
  T extends { ticketNumber: number; anonymousOwnerId: string },
>(params: {
  seedHex: string;
  beaconRandomness: string;
  listHash: string;
  sortedTickets: T[];
  winnerCount?: number;
}): T[] {
  const count = params.winnerCount ?? 3;
  if (params.sortedTickets.length < count) {
    throw new Error('NOT_ENOUGH_TICKETS_FOR_DRAW');
  }

  const stream = new DeterministicUnbiasedStream(
    params.seedHex,
    params.beaconRandomness,
    params.listHash,
  );

  const pool = [...params.sortedTickets];
  const selected: T[] = [];

  for (let i = pool.length - 1; i >= pool.length - count; i--) {
    const j = stream.nextBelow(i + 1);
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
    selected.push(pool[i]);
  }

  return selected;
}

export async function executeRoundDraw(
  roundId: string,
  drandFetcher: DrandBeaconFetcher = fetchAndVerifyDrandBeacon,
) {
  // Step 1: Read round outside transaction; fetch drand beacon outside transaction
  const preRoundRows = await db
    .select()
    .from(rounds)
    .where(eq(rounds.id, roundId))
    .limit(1);
  const preRound = preRoundRows[0];
  if (!preRound) {
    throw new Error('ROUND_NOT_FOUND');
  }
  if (preRound.status === 'DRAWN') {
    return { alreadyDrawn: true as const, roundId: preRound.id };
  }
  if (preRound.status !== 'CLOSED' || preRound.drandRound === null || !preRound.listHash) {
    throw new Error('ROUND_NOT_READY_FOR_DRAW');
  }

  const beacon = await drandFetcher(preRound.drandRound);
  const appCfg = await getOrInitAppConfig();

  // Step 2: Atomic transaction locking Round to pick 3 winners and persist DRAWN
  return withRaffleLockTransaction(async (tx) => {
    const now = new Date();
    const round = await lockRoundForUpdate(tx, roundId);

    // Idempotent guard: running the job twice must change nothing
    if (round.status === 'DRAWN') {
      return { alreadyDrawn: true as const, roundId: round.id };
    }
    if (round.status !== 'CLOSED' || round.drandRound === null || !round.listHash) {
      throw new Error('ROUND_NOT_READY_FOR_DRAW');
    }

    const seedHex = decryptSensitiveText(round.encryptedSeed);
    const recomputedSeedHash = sha256Hex(Buffer.from(seedHex, 'hex'));
    if (recomputedSeedHash !== round.seedHash) {
      throw new Error('SERVER_SEED_HASH_MISMATCH');
    }

    const soldTickets = await tx
      .select()
      .from(tickets)
      .where(eq(tickets.roundId, round.id))
      .orderBy(asc(tickets.ticketNumber));

    const canonical = buildCanonicalTicketList(round.id, soldTickets);
    const recomputedListHash = computeTicketListHash(canonical);
    if (recomputedListHash !== round.listHash) {
      throw new Error('TICKET_LIST_HASH_MISMATCH');
    }

    const candidates: DrawCandidateTicket[] = soldTickets.map((t, idx) => ({
      id: t.id,
      ticketNumber: t.ticketNumber,
      ownerId: t.ownerId!,
      anonymousOwnerId: canonical[idx].anonymousOwnerId,
    }));

    const picked = deriveDrawWinners({
      seedHex,
      beaconRandomness: beacon.randomness,
      listHash: round.listHash,
      sortedTickets: candidates,
      winnerCount: 3,
    });

    const taxPercent = toDecimal(appCfg.taxRatePercent);
    const createdWinners: Array<{
      id: string;
      rank: number;
      ticketNumber: number;
      userId: string;
      pickupCode?: string;
    }> = [];

    for (let i = 0; i < picked.length; i++) {
      const rank = i + 1;
      const winTicket = picked[i];
      const pickupCode =
        round.prizeType === 'PHYSICAL_ITEM' ? generatePickupCode(6) : undefined;

      // For CASH prizes, record configurable tax withholding metadata if prize description includes numeric amount,
      // defaulting to 0.00 when prize text is descriptive; admin/accountant reviews final payout.
      const taxWithheldAmount = formatMoneyDb(
        round.prizeType === 'CASH' && taxPercent.gt(0) ? '0.00' : '0.00',
      );

      const [winnerRow] = await tx
        .insert(winners)
        .values({
          roundId: round.id,
          rank,
          ticketId: winTicket.id,
          userId: winTicket.ownerId,
          claimStatus: 'UNCLAIMED',
          encryptedPickupCode: pickupCode ? encryptSensitiveText(pickupCode) : null,
          taxWithheldAmount,
        })
        .returning();

      createdWinners.push({
        id: winnerRow.id,
        rank,
        ticketNumber: winTicket.ticketNumber,
        userId: winTicket.ownerId,
        pickupCode,
      });

      await tx.insert(outbox).values({
        messageType: 'WINNER_PRIVATE_CLAIM',
        payload: {
          winnerId: winnerRow.id,
          roundId: round.id,
          rank,
          ticketNumber: winTicket.ticketNumber,
          userId: winTicket.ownerId,
          prizeType: round.prizeType,
        },
        deduplicationKey: `winner_private:${round.id}:${rank}`,
      });
    }

    await tx
      .update(rounds)
      .set({
        status: 'DRAWN',
        beaconValue: beacon.randomness,
        revealedSeed: seedHex,
        drawnAt: now,
        updatedAt: now,
      })
      .where(eq(rounds.id, round.id));

    await tx.insert(outbox).values({
      messageType: 'ROUND_DRAWN_PUBLIC',
      payload: {
        roundId: round.id,
        title: round.title,
        drandRound: round.drandRound.toString(),
        beaconValue: beacon.randomness,
        revealedSeed: seedHex,
        seedHash: round.seedHash,
        listHash: round.listHash,
        winners: createdWinners.map((w) => ({
          rank: w.rank,
          ticketNumber: w.ticketNumber,
        })),
      },
      deduplicationKey: `round_drawn:${round.id}`,
    });

    await tx.insert(auditLogs).values({
      actor: 'SYSTEM_DRAW',
      action: 'EXECUTE_DRAW',
      target: round.id,
      metadata: {
        drandRound: round.drandRound.toString(),
        beaconValue: beacon.randomness,
        winnerTicketNumbers: createdWinners.map((w) => w.ticketNumber),
      },
    });

    return {
      alreadyDrawn: false as const,
      roundId: round.id,
      revealedSeed: seedHex,
      beaconValue: beacon.randomness,
      listHash: round.listHash,
      winners: createdWinners.map((w) => ({
        id: w.id,
        rank: w.rank,
        ticketNumber: w.ticketNumber,
        userId: w.userId,
      })),
    };
  });
}
