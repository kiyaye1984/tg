import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.ts';
import {
  appConfig,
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
} from '../db/schema.ts';
import {
  decryptSensitiveText,
  encryptSensitiveText,
  generateServerSeed,
  maskAccountNumber,
  sha256Hex,
} from '../lib/crypto.ts';
import { getEnv } from '../lib/env.ts';
import {
  lockRoundForUpdate,
  lockUserForUpdate,
  releaseExpiredLocksInRound,
  withRaffleLockTransaction,
} from '../lib/locking.ts';
import { formatMoneyDb, toDecimal } from '../lib/money.ts';
import { formatAddisAbabaTime } from '../lib/time.ts';
import { getDrandRoundTimestamp } from './selloutService.ts';

export const paymentAccountInputSchema = z.object({
  provider: z.enum(['CBE', 'TELEBIRR', 'BOA']),
  accountNumber: z.string().trim().min(4).max(40),
  accountHolderName: z.string().trim().min(2).max(120),
  notes: z.string().trim().max(240).optional(),
});

export const createRoundSchema = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(5).max(2000),
  prizeType: z.enum(['CASH', 'PHYSICAL_ITEM']),
  prize1Description: z.string().trim().min(2).max(300),
  prize2Description: z.string().trim().min(2).max(300),
  prize3Description: z.string().trim().min(2).max(300),
  ticketPrice: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'ticketPrice must be a valid decimal amount'),
  totalTickets: z.coerce.number().int().min(10).max(500),
  paymentAccounts: z.array(paymentAccountInputSchema).min(1).max(3),
  pickupLocation: z.string().trim().max(300).optional(),
  permitNumber: z.string().trim().max(120).optional(),
  permitAllowsOnlineConfirmed: z.boolean().optional(),
  salesDeadlineIso: z.string().datetime({ offset: true }),
});

export type CreateRoundInput = z.infer<typeof createRoundSchema>;

export function anonymousOwnerTag(roundId: string, ownerId: string): string {
  return sha256Hex(`${roundId}:${ownerId}`).slice(0, 12);
}

export async function getOrInitAppConfig() {
  const existing = await db.select().from(appConfig).limit(1);
  if (existing[0]) {
    return existing[0];
  }
  const env = getEnv();
  const inserted = await db
    .insert(appConfig)
    .values({
      liveMode: env.LIVE_MODE,
      taxRatePercent: env.DEFAULT_TAX_RATE_PERCENT,
      taxNotes: 'Configure winnings withholding per Ethiopian tax advisor guidance.',
    })
    .returning();
  return inserted[0];
}

export async function createRound(
  rawInput: unknown,
  adminTelegramId: string,
) {
  const input = createRoundSchema.parse(rawInput);
  const env = getEnv();
  const config = await getOrInitAppConfig();
  const isLive = env.LIVE_MODE || config.liveMode;

  const price = toDecimal(input.ticketPrice);
  if (price.lte(0)) {
    throw new Error('Ticket price must be greater than zero.');
  }

  const deadline = new Date(input.salesDeadlineIso);
  if (deadline.getTime() <= Date.now()) {
    throw new Error('Sales deadline must be in the future.');
  }

  if (isLive) {
    if (!input.permitNumber || input.permitNumber.trim().length < 3) {
      throw new Error(
        'LIVE_MODE requires a valid Ethiopian Lottery Service permit number.',
      );
    }
    if (!input.permitAllowsOnlineConfirmed) {
      throw new Error(
        'LIVE_MODE requires confirming the permit allows online Telegram sales.',
      );
    }
  }

  if (input.prizeType === 'PHYSICAL_ITEM' && !input.pickupLocation?.trim()) {
    throw new Error('Physical item rounds require a pickupLocation.');
  }

  const encryptedAccounts = input.paymentAccounts.map((acc) => ({
    provider: acc.provider,
    accountNumberMasked: maskAccountNumber(acc.accountNumber),
    encryptedAccountNumber: encryptSensitiveText(acc.accountNumber),
    accountHolderName: acc.accountHolderName,
    notes: acc.notes,
  }));

  const { seedHash, encryptedSeed } = generateServerSeed();

  return withRaffleLockTransaction(async (tx) => {
    const [createdRound] = await tx
      .insert(rounds)
      .values({
        title: input.title,
        description: input.description,
        prizeType: input.prizeType,
        prize1Description: input.prize1Description,
        prize2Description: input.prize2Description,
        prize3Description: input.prize3Description,
        ticketPrice: formatMoneyDb(price),
        totalTickets: input.totalTickets,
        paymentInstructions: { accounts: encryptedAccounts },
        pickupLocation: input.pickupLocation ?? null,
        permitNumber: input.permitNumber?.trim() || null,
        salesDeadline: deadline,
        status: 'OPEN',
        seedHash,
        encryptedSeed,
      })
      .returning();

    const ticketRows = Array.from({ length: input.totalTickets }, (_, i) => ({
      roundId: createdRound.id,
      ticketNumber: i + 1,
      status: 'AVAILABLE' as const,
    }));
    await tx.insert(tickets).values(ticketRows);

    await tx.insert(outbox).values({
      messageType: 'NEW_ROUND',
      payload: {
        roundId: createdRound.id,
        title: createdRound.title,
        ticketPrice: createdRound.ticketPrice,
        totalTickets: createdRound.totalTickets,
        permitNumber: createdRound.permitNumber,
        salesDeadlineUtc: createdRound.salesDeadline.toISOString(),
        salesDeadlineEat: formatAddisAbabaTime(createdRound.salesDeadline),
        seedHash: createdRound.seedHash,
      },
      deduplicationKey: `new_round:${createdRound.id}`,
    });

    await tx.insert(auditLogs).values({
      actor: `ADMIN:${adminTelegramId}`,
      action: 'CREATE_ROUND',
      target: createdRound.id,
      metadata: {
        title: createdRound.title,
        totalTickets: createdRound.totalTickets,
        ticketPrice: createdRound.ticketPrice,
        prizeType: createdRound.prizeType,
        permitNumber: createdRound.permitNumber,
      },
    });

    return createdRound;
  });
}

export async function listRounds() {
  return db.select().from(rounds).orderBy(desc(rounds.createdAt));
}

export async function acceptRoundRules(params: {
  roundId: string;
  userId: string;
  is18OrOlder: boolean;
  acceptsRules: boolean;
}) {
  if (!params.is18OrOlder) {
    throw new Error('AGE_CONFIRMATION_REQUIRED');
  }
  if (!params.acceptsRules) {
    throw new Error('RULES_ACCEPTANCE_REQUIRED');
  }

  return withRaffleLockTransaction(async (tx) => {
    const round = await lockRoundForUpdate(tx, params.roundId);
    const user = await lockUserForUpdate(tx, params.userId);
    const now = new Date();

    if (!user.ageConfirmedAt) {
      await tx
        .update(users)
        .set({ ageConfirmedAt: now, updatedAt: now })
        .where(eq(users.id, user.id));
    }

    await tx
      .insert(roundRuleAcceptances)
      .values({
        roundId: round.id,
        userId: user.id,
        acceptedAt: now,
      })
      .onConflictDoNothing();

    return { accepted: true, roundId: round.id };
  });
}

/**
 * Reads a round and its ticket grid.
 * Per spec: "Expired reservations are released when read or reserved".
 */
export async function getRoundWithTickets(
  roundId: string,
  viewerUserId?: string,
) {
  return withRaffleLockTransaction(async (tx) => {
    const round = await lockRoundForUpdate(tx, roundId);
    const now = new Date();

    if (round.status === 'OPEN') {
      await releaseExpiredLocksInRound(tx, round.id, now);
    }

    const roundTickets = await tx
      .select()
      .from(tickets)
      .where(eq(tickets.roundId, round.id))
      .orderBy(asc(tickets.ticketNumber));

    let viewerAcceptedRules = false;
    let viewerHasActiveLock = false;

    if (viewerUserId) {
      const acceptance = await tx
        .select({ id: roundRuleAcceptances.id })
        .from(roundRuleAcceptances)
        .where(
          and(
            eq(roundRuleAcceptances.roundId, round.id),
            eq(roundRuleAcceptances.userId, viewerUserId),
          ),
        )
        .limit(1);
      viewerAcceptedRules = Boolean(acceptance[0]);

      viewerHasActiveLock = roundTickets.some(
        (t) =>
          t.ownerId === viewerUserId &&
          (t.status === 'LOCKED' || t.status === 'PENDING_REVIEW'),
      );
    }

    const safeInstructions = round.paymentInstructions.accounts.map((acc) => ({
      provider: acc.provider,
      accountNumberMasked: acc.accountNumberMasked,
      accountNumber: viewerHasActiveLock
        ? decryptSensitiveText(acc.encryptedAccountNumber)
        : undefined,
      accountHolderName: acc.accountHolderName,
      notes: acc.notes,
    }));

    const soldCount = roundTickets.filter((t) => t.status === 'SOLD').length;
    const drawTargetAt =
      round.drandRound !== null
        ? getDrandRoundTimestamp(round.drandRound).toISOString()
        : null;

    let roundWinnersList: Array<{
      rank: number;
      ticketNumber: number;
      winnerDisplayName: string;
      anonymousOwnerId: string;
      isYou: boolean;
      claimStatus: string;
    }> = [];

    if (round.status === 'DRAWN') {
      const winnerRows = await tx
        .select({
          rank: winners.rank,
          ticketId: winners.ticketId,
          userId: winners.userId,
          claimStatus: winners.claimStatus,
          firstName: users.firstName,
          username: users.username,
          telegramId: users.telegramId,
        })
        .from(winners)
        .innerJoin(users, eq(winners.userId, users.id))
        .where(eq(winners.roundId, round.id))
        .orderBy(asc(winners.rank));

      const ticketMap = new Map(roundTickets.map((t) => [t.id, t]));
      roundWinnersList = winnerRows.map((w) => {
        const tk = ticketMap.get(w.ticketId);
        const tag = anonymousOwnerTag(round.id, w.userId);
        const displayName = w.firstName
          ? w.firstName
          : w.username
            ? `@${w.username}`
            : `Player #${w.telegramId.toString().slice(-4)}`;
        return {
          rank: w.rank,
          ticketNumber: tk?.ticketNumber ?? 0,
          winnerDisplayName: displayName,
          anonymousOwnerId: tag,
          isYou: viewerUserId ? w.userId === viewerUserId : false,
          claimStatus: w.claimStatus,
        };
      });
    }

    return {
      round: {
        id: round.id,
        title: round.title,
        description: round.description,
        prizeType: round.prizeType,
        prize1Description: round.prize1Description,
        prize2Description: round.prize2Description,
        prize3Description: round.prize3Description,
        ticketPrice: round.ticketPrice,
        totalTickets: round.totalTickets,
        soldCount,
        pickupLocation: round.pickupLocation,
        permitNumber: round.permitNumber,
        salesDeadline: round.salesDeadline.toISOString(),
        salesDeadlineEat: formatAddisAbabaTime(round.salesDeadline),
        deadlineLockedAt: round.deadlineLockedAt?.toISOString() ?? null,
        status: round.status,
        seedHash: round.seedHash,
        revealedSeed: round.revealedSeed,
        listHash: round.listHash,
        drandRound: round.drandRound?.toString() ?? null,
        drawTargetAt,
        drawnAt: round.drawnAt?.toISOString() ?? null,
        beaconValue: round.beaconValue,
        paymentAccounts: safeInstructions,
        viewerAcceptedRules,
        winners: roundWinnersList,
      },
      tickets: roundTickets.map((t) => ({
        id: t.id,
        ticketNumber: t.ticketNumber,
        status: t.status,
        isYours: viewerUserId ? t.ownerId === viewerUserId : false,
        anonymousOwnerId: t.ownerId
          ? anonymousOwnerTag(round.id, t.ownerId)
          : null,
        lockedUntil: t.lockedUntil?.toISOString() ?? null,
        paidAt: t.paidAt?.toISOString() ?? null,
      })),
    };
  });
}

/**
 * Admin cancellation: only OPEN rounds may be cancelled, never CLOSED/DRAWN rounds.
 * Creates Refund records for all verified payments in the round.
 */
export async function adminCancelOpenRound(
  roundId: string,
  adminTelegramId: string,
  reason = 'ADMIN_CANCELLED_ROUND',
) {
  return withRaffleLockTransaction(async (tx) => {
    const round = await lockRoundForUpdate(tx, roundId);
    if (round.status !== 'OPEN') {
      throw new Error('ONLY_OPEN_ROUND_CAN_BE_CANCELLED');
    }

    const now = new Date();
    await releaseExpiredLocksInRound(tx, round.id, now);

    const pendingCountRows = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(tickets)
      .where(
        and(eq(tickets.roundId, round.id), eq(tickets.status, 'PENDING_REVIEW')),
      );
    if ((pendingCountRows[0]?.count ?? 0) > 0) {
      throw new Error('RESOLVE_PENDING_REVIEWS_BEFORE_CANCEL');
    }

    // Lock all tickets in deterministic order
    const allTickets = await tx
      .select()
      .from(tickets)
      .where(eq(tickets.roundId, round.id))
      .orderBy(asc(tickets.ticketNumber))
      .for('update');

    const lockedTicketIds = allTickets
      .filter((t) => t.status === 'LOCKED')
      .map((t) => t.id);

    if (lockedTicketIds.length > 0) {
      await tx
        .update(tickets)
        .set({
          status: 'AVAILABLE',
          ownerId: null,
          lockedUntil: null,
          updatedAt: now,
        })
        .where(inArray(tickets.id, lockedTicketIds));

      await tx
        .update(reservations)
        .set({ state: 'CANCELLED' })
        .where(
          and(
            inArray(reservations.ticketId, lockedTicketIds),
            eq(reservations.state, 'ACTIVE'),
          ),
        );
    }

    // Refund every verified payment in this round (SOLD tickets)
    const soldTickets = allTickets.filter((t) => t.status === 'SOLD');
    let createdRefunds = 0;

    if (soldTickets.length > 0) {
      const completedReservations = await tx
        .select()
        .from(reservations)
        .where(
          and(
            eq(reservations.roundId, round.id),
            eq(reservations.state, 'COMPLETED'),
          ),
        );

      for (const resRow of completedReservations) {
        const usedTxRows = await tx
          .select()
          .from(usedTransactions)
          .where(eq(usedTransactions.reservationId, resRow.id))
          .limit(1);
        const usedTx = usedTxRows[0];

        const subRows = await tx
          .select()
          .from(paymentSubmissions)
          .where(
            and(
              eq(paymentSubmissions.reservationId, resRow.id),
              inArray(paymentSubmissions.state, [
                'AUTO_APPROVED',
                'MANUALLY_APPROVED',
              ]),
            ),
          )
          .limit(1);
        const submission = subRows[0];

        const refundAmount = usedTx?.amount ?? resRow.exactAmount;
        const [refundRow] = await tx
          .insert(refunds)
          .values({
            roundId: round.id,
            userId: resRow.userId,
            usedTransactionId: usedTx?.id ?? null,
            submissionId: submission?.id ?? null,
            amount: refundAmount,
            reason,
            status: 'PENDING',
          })
          .returning();

        createdRefunds++;
        await tx.insert(outbox).values({
          messageType: 'REFUND_CREATED',
          payload: {
            refundId: refundRow.id,
            roundId: round.id,
            userId: resRow.userId,
            amount: refundAmount,
            reason,
          },
          deduplicationKey: `refund_created:${refundRow.id}`,
        });
      }
    }

    await tx
      .update(rounds)
      .set({
        status: 'CANCELLED',
        cancelledAt: now,
        updatedAt: now,
      })
      .where(eq(rounds.id, round.id));

    await tx.insert(outbox).values({
      messageType: 'ROUND_CANCELLED',
      payload: {
        roundId: round.id,
        title: round.title,
        reason,
        refundCount: createdRefunds,
      },
      deduplicationKey: `round_cancelled:${round.id}`,
    });

    await tx.insert(auditLogs).values({
      actor: `ADMIN:${adminTelegramId}`,
      action: 'CANCEL_ROUND',
      target: round.id,
      metadata: { reason, createdRefunds },
    });

    return {
      roundId: round.id,
      status: 'CANCELLED' as const,
      createdRefunds,
    };
  });
}
