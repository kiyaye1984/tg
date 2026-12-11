import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.ts';
import {
  auditLogs,
  outbox,
  paymentSubmissions,
  refunds,
  reservations,
  rounds,
  tickets,
  usedTransactions,
  winners,
} from '../db/schema.ts';
import {
  constantTimeEqual,
  decryptSensitiveText,
  encryptSensitiveText,
} from '../lib/crypto.ts';
import {
  lockRoundForUpdate,
  releaseExpiredLocksInRound,
  withRaffleLockTransaction,
} from '../lib/locking.ts';
import { formatMoneyDb, toDecimal } from '../lib/money.ts';
import { finalizeRoundSelloutIfCompleteInTx } from './selloutService.ts';

const MAX_PICKUP_CODE_ATTEMPTS = 5;

export const payoutDetailsSchema = z.object({
  provider: z.enum(['CBE', 'TELEBIRR', 'BOA']),
  accountNumber: z.string().trim().min(4).max(40),
  accountHolderName: z.string().trim().min(2).max(120),
});

export const adminCorrectPayoutSchema = z.object({
  winnerId: z.string().uuid(),
  payoutDetails: payoutDetailsSchema,
  correctionReason: z.string().trim().min(5).max(400),
});

export const adminFulfillWinnerSchema = z.object({
  winnerId: z.string().uuid(),
  transferReference: z.string().trim().min(3).max(80).optional(),
  pickupCode: z.string().trim().length(6).optional(),
  taxWithheldAmount: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/)
    .optional(),
});

export const adminPayRefundSchema = z.object({
  refundId: z.string().uuid(),
  transferReference: z.string().trim().min(3).max(80),
});

export async function submitWinnerPayoutDetails(params: {
  winnerId: string;
  userId: string;
  payoutDetails: unknown;
}) {
  const details = payoutDetailsSchema.parse(params.payoutDetails);

  return withRaffleLockTransaction(async (tx) => {
    const rows = await tx
      .select()
      .from(winners)
      .where(eq(winners.id, params.winnerId))
      .for('update');
    const winner = rows[0];
    if (!winner) {
      throw new Error('WINNER_NOT_FOUND');
    }
    if (winner.userId !== params.userId) {
      throw new Error('FORBIDDEN_NOT_WINNER_OWNER');
    }
    if (winner.payoutLockedAt !== null || winner.claimStatus !== 'UNCLAIMED') {
      throw new Error('PAYOUT_DETAILS_LOCKED');
    }

    const now = new Date();
    const encrypted = encryptSensitiveText(JSON.stringify(details));

    await tx
      .update(winners)
      .set({
        claimStatus: 'SUBMITTED',
        encryptedPayoutDetails: encrypted,
        payoutLockedAt: now,
        updatedAt: now,
      })
      .where(eq(winners.id, winner.id));

    await tx.insert(outbox).values({
      messageType: 'ADMIN_WINNER_CLAIM_SUBMITTED',
      payload: {
        winnerId: winner.id,
        roundId: winner.roundId,
        rank: winner.rank,
      },
      deduplicationKey: `winner_claim_submitted:${winner.id}`,
    });

    return {
      winnerId: winner.id,
      claimStatus: 'SUBMITTED' as const,
      payoutLockedAt: now.toISOString(),
    };
  });
}

export async function adminCorrectWinnerPayout(
  rawInput: unknown,
  adminTelegramId: string,
) {
  const input = adminCorrectPayoutSchema.parse(rawInput);

  return withRaffleLockTransaction(async (tx) => {
    const rows = await tx
      .select()
      .from(winners)
      .where(eq(winners.id, input.winnerId))
      .for('update');
    const winner = rows[0];
    if (!winner) {
      throw new Error('WINNER_NOT_FOUND');
    }
    if (winner.claimStatus === 'FULFILLED') {
      throw new Error('WINNER_ALREADY_FULFILLED');
    }

    const now = new Date();
    const encrypted = encryptSensitiveText(JSON.stringify(input.payoutDetails));

    await tx
      .update(winners)
      .set({
        claimStatus: 'SUBMITTED',
        encryptedPayoutDetails: encrypted,
        payoutLockedAt: winner.payoutLockedAt ?? now,
        updatedAt: now,
      })
      .where(eq(winners.id, winner.id));

    await tx.insert(auditLogs).values({
      actor: `ADMIN:${adminTelegramId}`,
      action: 'CORRECT_WINNER_PAYOUT',
      target: winner.id,
      metadata: {
        roundId: winner.roundId,
        rank: winner.rank,
        reason: input.correctionReason,
      },
    });

    return { winnerId: winner.id, updated: true };
  });
}

export async function adminFulfillWinner(
  rawInput: unknown,
  adminTelegramId: string,
) {
  const input = adminFulfillWinnerSchema.parse(rawInput);

  return withRaffleLockTransaction(async (tx) => {
    const winnerRows = await tx
      .select()
      .from(winners)
      .where(eq(winners.id, input.winnerId))
      .for('update');
    const winner = winnerRows[0];
    if (!winner) {
      throw new Error('WINNER_NOT_FOUND');
    }
    if (winner.claimStatus === 'FULFILLED') {
      throw new Error('WINNER_ALREADY_FULFILLED');
    }

    const roundRows = await tx
      .select()
      .from(rounds)
      .where(eq(rounds.id, winner.roundId))
      .limit(1);
    const round = roundRows[0];
    if (!round) {
      throw new Error('ROUND_NOT_FOUND');
    }

    const now = new Date();

    if (round.prizeType === 'CASH') {
      if (!input.transferReference) {
        throw new Error('TRANSFER_REFERENCE_REQUIRED');
      }
      if (winner.claimStatus !== 'SUBMITTED') {
        throw new Error('WINNER_PAYOUT_DETAILS_NOT_SUBMITTED');
      }
    } else {
      // PHYSICAL_ITEM: single-use, rate-limited 6-character pickup code
      if (!input.pickupCode) {
        throw new Error('PICKUP_CODE_REQUIRED');
      }
      if (winner.pickupCodeUsedAt !== null) {
        throw new Error('PICKUP_CODE_ALREADY_USED');
      }
      if (winner.pickupCodeAttempts >= MAX_PICKUP_CODE_ATTEMPTS) {
        throw new Error('PICKUP_CODE_RATE_LIMITED');
      }
      if (!winner.encryptedPickupCode) {
        throw new Error('PICKUP_CODE_NOT_GENERATED');
      }

      const expectedCode = decryptSensitiveText(winner.encryptedPickupCode);
      const submittedCode = input.pickupCode.toUpperCase();
      if (!constantTimeEqual(submittedCode, expectedCode)) {
        await tx
          .update(winners)
          .set({
            pickupCodeAttempts: winner.pickupCodeAttempts + 1,
            updatedAt: now,
          })
          .where(eq(winners.id, winner.id));
        throw new Error('INVALID_PICKUP_CODE');
      }
    }

    const taxAmount = input.taxWithheldAmount
      ? formatMoneyDb(toDecimal(input.taxWithheldAmount))
      : winner.taxWithheldAmount;

    await tx
      .update(winners)
      .set({
        claimStatus: 'FULFILLED',
        transferReference: input.transferReference ?? 'PHYSICAL_PICKUP_VERIFIED',
        pickupCodeUsedAt: round.prizeType === 'PHYSICAL_ITEM' ? now : null,
        taxWithheldAmount: taxAmount,
        fulfilledAt: now,
        updatedAt: now,
      })
      .where(eq(winners.id, winner.id));

    await tx.insert(outbox).values({
      messageType: 'WINNER_FULFILLED',
      payload: {
        winnerId: winner.id,
        roundId: winner.roundId,
        userId: winner.userId,
        rank: winner.rank,
        transferReference: input.transferReference ?? null,
      },
      deduplicationKey: `winner_fulfilled:${winner.id}`,
    });

    await tx.insert(auditLogs).values({
      actor: `ADMIN:${adminTelegramId}`,
      action: 'FULFILL_WINNER',
      target: winner.id,
      metadata: {
        prizeType: round.prizeType,
        transferReference: input.transferReference ?? null,
        taxWithheldAmount: taxAmount,
      },
    });

    return {
      winnerId: winner.id,
      claimStatus: 'FULFILLED' as const,
    };
  });
}

export async function submitRefundPayoutDetails(params: {
  refundId: string;
  userId: string;
  payoutDetails: unknown;
}) {
  const details = payoutDetailsSchema.parse(params.payoutDetails);

  return withRaffleLockTransaction(async (tx) => {
    const rows = await tx
      .select()
      .from(refunds)
      .where(eq(refunds.id, params.refundId))
      .for('update');
    const refund = rows[0];
    if (!refund) {
      throw new Error('REFUND_NOT_FOUND');
    }
    if (refund.userId !== params.userId) {
      throw new Error('FORBIDDEN_NOT_REFUND_OWNER');
    }
    if (refund.status === 'PAID') {
      throw new Error('REFUND_ALREADY_PAID');
    }

    const now = new Date();
    const encrypted = encryptSensitiveText(JSON.stringify(details));

    await tx
      .update(refunds)
      .set({
        status: 'PAYOUT_SUBMITTED',
        encryptedPayoutDetails: encrypted,
        updatedAt: now,
      })
      .where(eq(refunds.id, refund.id));

    return {
      refundId: refund.id,
      status: 'PAYOUT_SUBMITTED' as const,
    };
  });
}

export async function adminMarkRefundPaid(
  rawInput: unknown,
  adminTelegramId: string,
) {
  const input = adminPayRefundSchema.parse(rawInput);

  return withRaffleLockTransaction(async (tx) => {
    const rows = await tx
      .select()
      .from(refunds)
      .where(eq(refunds.id, input.refundId))
      .for('update');
    const refund = rows[0];
    if (!refund) {
      throw new Error('REFUND_NOT_FOUND');
    }
    if (refund.status === 'PAID') {
      throw new Error('REFUND_ALREADY_PAID');
    }

    const now = new Date();
    await tx
      .update(refunds)
      .set({
        status: 'PAID',
        transferReference: input.transferReference,
        paidAt: now,
        updatedAt: now,
      })
      .where(eq(refunds.id, refund.id));

    await tx.insert(outbox).values({
      messageType: 'REFUND_PAID',
      payload: {
        refundId: refund.id,
        roundId: refund.roundId,
        userId: refund.userId,
        amount: refund.amount,
        transferReference: input.transferReference,
      },
      deduplicationKey: `refund_paid:${refund.id}`,
    });

    await tx.insert(auditLogs).values({
      actor: `ADMIN:${adminTelegramId}`,
      action: 'MARK_REFUND_PAID',
      target: refund.id,
      metadata: {
        amount: refund.amount,
        transferReference: input.transferReference,
      },
    });

    return {
      refundId: refund.id,
      status: 'PAID' as const,
      transferReference: input.transferReference,
    };
  });
}

/**
 * Processes expired OPEN rounds past salesDeadline:
 * 1. Releases expired LOCKED tickets.
 * 2. Freezes new reservations via deadlineLockedAt.
 * 3. If PENDING_REVIEW tickets remain, alerts admin to resolve them before cancelling.
 * 4. When PENDING_REVIEW == 0: sells out (CLOSED) if 100% SOLD, or cancels (CANCELLED)
 *    and creates Refund records for every verified payment.
 */
export async function processRoundDeadlines(now: Date = new Date()) {
  const candidateRounds = await db
    .select({ id: rounds.id })
    .from(rounds)
    .where(and(eq(rounds.status, 'OPEN'), lte(rounds.salesDeadline, now)));

  const results: Array<{
    roundId: string;
    action:
      | 'WAITING_PENDING_REVIEWS'
      | 'CLOSED_SOLD_OUT'
      | 'CANCELLED_WITH_REFUNDS'
      | 'SKIPPED';
    refundCount?: number;
  }> = [];

  for (const candidate of candidateRounds) {
    const outcome = await withRaffleLockTransaction(async (tx) => {
      const round = await lockRoundForUpdate(tx, candidate.id);
      if (round.status !== 'OPEN' || round.salesDeadline > now) {
        return { roundId: round.id, action: 'SKIPPED' as const };
      }

      await releaseExpiredLocksInRound(tx, round.id, now);

      if (!round.deadlineLockedAt) {
        await tx
          .update(rounds)
          .set({ deadlineLockedAt: now, updatedAt: now })
          .where(eq(rounds.id, round.id));
      }

      const pendingRows = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(tickets)
        .where(
          and(
            eq(tickets.roundId, round.id),
            eq(tickets.status, 'PENDING_REVIEW'),
          ),
        );
      const pendingCount = pendingRows[0]?.count ?? 0;

      if (pendingCount > 0) {
        await tx
          .insert(outbox)
          .values({
            messageType: 'ADMIN_DEADLINE_PENDING_REVIEWS',
            payload: {
              roundId: round.id,
              title: round.title,
              pendingCount,
            },
            deduplicationKey: `deadline_pending:${round.id}`,
          })
          .onConflictDoNothing();

        return {
          roundId: round.id,
          action: 'WAITING_PENDING_REVIEWS' as const,
        };
      }

      // Check if round actually sold out
      const sellout = await finalizeRoundSelloutIfCompleteInTx(tx, round, now);
      if (sellout.closed) {
        return { roundId: round.id, action: 'CLOSED_SOLD_OUT' as const };
      }

      // Not sold out -> Cancel round and create refund record for every verified payment
      const allTickets = await tx
        .select()
        .from(tickets)
        .where(eq(tickets.roundId, round.id))
        .orderBy(asc(tickets.ticketNumber))
        .for('update');

      const lockIds = allTickets
        .filter((t) => t.status === 'LOCKED')
        .map((t) => t.id);

      if (lockIds.length > 0) {
        await tx
          .update(tickets)
          .set({
            status: 'AVAILABLE',
            ownerId: null,
            lockedUntil: null,
            updatedAt: now,
          })
          .where(inArray(tickets.id, lockIds));

        await tx
          .update(reservations)
          .set({ state: 'CANCELLED' })
          .where(
            and(
              inArray(reservations.ticketId, lockIds),
              eq(reservations.state, 'ACTIVE'),
            ),
          );
      }

      const completedReservations = await tx
        .select()
        .from(reservations)
        .where(
          and(
            eq(reservations.roundId, round.id),
            eq(reservations.state, 'COMPLETED'),
          ),
        );

      let refundCount = 0;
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
        const sub = subRows[0];

        const refundAmount = usedTx?.amount ?? resRow.exactAmount;
        const [refundRow] = await tx
          .insert(refunds)
          .values({
            roundId: round.id,
            userId: resRow.userId,
            usedTransactionId: usedTx?.id ?? null,
            submissionId: sub?.id ?? null,
            amount: refundAmount,
            reason: 'DEADLINE_NOT_SOLD_OUT',
            status: 'PENDING',
          })
          .returning();

        refundCount++;
        await tx.insert(outbox).values({
          messageType: 'REFUND_CREATED',
          payload: {
            refundId: refundRow.id,
            roundId: round.id,
            userId: resRow.userId,
            amount: refundAmount,
            reason: 'DEADLINE_NOT_SOLD_OUT',
          },
          deduplicationKey: `refund_created:${refundRow.id}`,
        });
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
          reason: 'DEADLINE_NOT_SOLD_OUT',
          refundCount,
        },
        deduplicationKey: `round_cancelled:${round.id}`,
      });

      await tx.insert(auditLogs).values({
        actor: 'SYSTEM_DEADLINE',
        action: 'DEADLINE_CANCEL_ROUND',
        target: round.id,
        metadata: { refundCount },
      });

      return {
        roundId: round.id,
        action: 'CANCELLED_WITH_REFUNDS' as const,
        refundCount,
      };
    });

    results.push(outcome);
  }

  return results;
}

/**
 * Cleanup helper: releases expired LOCKED tickets across all OPEN rounds.
 */
export async function cleanupExpiredReservations(now: Date = new Date()) {
  const openRounds = await db
    .select({ id: rounds.id })
    .from(rounds)
    .where(and(eq(rounds.status, 'OPEN'), isNull(rounds.cancelledAt)));

  let releasedTotal = 0;
  for (const r of openRounds) {
    const released = await withRaffleLockTransaction(async (tx) => {
      await lockRoundForUpdate(tx, r.id);
      return releaseExpiredLocksInRound(tx, r.id, now);
    });
    releasedTotal += released;
  }
  return { releasedTotal };
}
