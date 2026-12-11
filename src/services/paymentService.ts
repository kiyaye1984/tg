import { and, eq } from 'drizzle-orm';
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
  users,
} from '../db/schema.ts';
import { decryptSensitiveText } from '../lib/crypto.ts';
import {
  lockRoundUserTickets,
  lockUserForUpdate,
  releaseExpiredLocksInRound,
  withRaffleLockTransaction,
} from '../lib/locking.ts';
import { formatMoneyDb, moneyEquals, toDecimal } from '../lib/money.ts';
import {
  defaultProviderRegistry,
  getProviderAdapter,
  type ProviderRegistry,
  type ProviderVerificationResult,
} from './providers/index.ts';
import { finalizeRoundSelloutIfCompleteInTx } from './selloutService.ts';

const FAILED_ATTEMPT_LIMIT = 5;
const FAILED_ATTEMPT_WINDOW_MS = 15 * 60_000;

export const submitPaymentSchema = z.object({
  reservationId: z.string().uuid(),
  provider: z.enum(['CBE', 'TELEBIRR', 'BOA']),
  referenceId: z.string().trim().min(4).max(64),
  payerName: z.string().trim().min(2).max(120).optional(),
  payerPhone: z.string().trim().min(6).max(32).optional(),
  screenshotFileId: z.string().trim().max(256).optional(),
});

export const adminReviewSchema = z.object({
  submissionId: z.string().uuid(),
  decision: z.enum(['APPROVE', 'REJECT']),
  adminConfirmedBankArrival: z.boolean().optional(),
  verifiedAmount: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/)
    .optional(),
  rejectionReason: z.string().trim().min(3).max(400).optional(),
});

function normalizePhoneTail(phone: string | undefined): string {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : digits;
}

function normalizeName(name: string | undefined): string {
  return (name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function accountsMatch(a: string, b: string): boolean {
  const cleanA = a.replace(/\s+/g, '').toLowerCase();
  const cleanB = b.replace(/\s+/g, '').toLowerCase();
  if (!cleanA || !cleanB) return false;
  return cleanA === cleanB || normalizePhoneTail(cleanA) === normalizePhoneTail(cleanB);
}

function payerMatches(params: {
  verifiedName?: string;
  verifiedPhone?: string;
  submittedName?: string;
  submittedPhone?: string;
}): boolean {
  const vPhone = normalizePhoneTail(params.verifiedPhone);
  const sPhone = normalizePhoneTail(params.submittedPhone);
  if (vPhone && sPhone && vPhone === sPhone) {
    return true;
  }
  const vName = normalizeName(params.verifiedName);
  const sName = normalizeName(params.submittedName);
  if (vName && sName && vName === sName) {
    return true;
  }
  return false;
}

async function incrementFailedAttemptsInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userRow: typeof users.$inferSelect,
  now: Date,
) {
  const windowExpired =
    !userRow.failedAttemptWindowStart ||
    now.getTime() - userRow.failedAttemptWindowStart.getTime() >
      FAILED_ATTEMPT_WINDOW_MS;

  const nextCount = windowExpired ? 1 : userRow.failedAttempts + 1;
  const nextWindowStart = windowExpired ? now : userRow.failedAttemptWindowStart;

  await tx
    .update(users)
    .set({
      failedAttempts: nextCount,
      failedAttemptWindowStart: nextWindowStart,
      updatedAt: now,
    })
    .where(eq(users.id, userRow.id));
}

function isRateLimited(userRow: typeof users.$inferSelect, now: Date): boolean {
  if (!userRow.failedAttemptWindowStart) return false;
  if (
    now.getTime() - userRow.failedAttemptWindowStart.getTime() >
    FAILED_ATTEMPT_WINDOW_MS
  ) {
    return false;
  }
  return userRow.failedAttempts >= FAILED_ATTEMPT_LIMIT;
}

export async function submitPaymentProof(
  rawInput: unknown,
  userId: string,
  registry: ProviderRegistry = defaultProviderRegistry,
  drandOffsetSeconds?: number,
) {
  const input = submitPaymentSchema.parse(rawInput);
  if (!input.payerName && !input.payerPhone) {
    throw new Error('PAYER_DETAILS_REQUIRED');
  }

  const adapter = getProviderAdapter(input.provider, registry);
  const normalizedRef = adapter.normalizeReference(input.referenceId);

  // Step 1: Read-only pre-check outside DB lock (no external calls in transaction!)
  const preResRows = await db
    .select()
    .from(reservations)
    .where(eq(reservations.id, input.reservationId))
    .limit(1);
  const preReservation = preResRows[0];
  if (!preReservation || preReservation.userId !== userId) {
    throw new Error('RESERVATION_NOT_FOUND');
  }

  const preRoundRows = await db
    .select()
    .from(rounds)
    .where(eq(rounds.id, preReservation.roundId))
    .limit(1);
  const preRound = preRoundRows[0];
  if (!preRound) {
    throw new Error('ROUND_NOT_FOUND');
  }

  const preUserRows = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const preUser = preUserRows[0];
  if (!preUser) {
    throw new Error('USER_NOT_FOUND');
  }

  if (isRateLimited(preUser, new Date())) {
    throw new Error('TOO_MANY_FAILED_ATTEMPTS');
  }

  // Check replay before calling provider
  const existingUsed = await db
    .select({ id: usedTransactions.id })
    .from(usedTransactions)
    .where(
      and(
        eq(usedTransactions.provider, input.provider),
        eq(usedTransactions.referenceId, normalizedRef),
      ),
    )
    .limit(1);

  if (existingUsed[0]) {
    await withRaffleLockTransaction(async (tx) => {
      const lockedUser = await lockUserForUpdate(tx, userId);
      await incrementFailedAttemptsInTx(tx, lockedUser, new Date());
    });
    throw new Error('RECEIPT_ALREADY_USED');
  }

  const receiverAccountConfig = preRound.paymentInstructions.accounts.find(
    (acc) => acc.provider === input.provider,
  );
  if (!receiverAccountConfig) {
    throw new Error('PROVIDER_NOT_ENABLED_FOR_ROUND');
  }

  const expectedReceiverAccount = decryptSensitiveText(
    receiverAccountConfig.encryptedAccountNumber,
  );

  // Step 2: External bank/provider verification OUTSIDE database transaction
  const verification: ProviderVerificationResult = await adapter.verify({
    provider: input.provider,
    referenceId: normalizedRef,
    expectedAmount: preReservation.exactAmount,
    expectedReceiverAccount,
    expectedReceiverName: receiverAccountConfig.accountHolderName,
    submittedPayerName: input.payerName,
    submittedPayerPhone: input.payerPhone,
    reservationCreatedAt: preReservation.createdAt,
  });

  // Step 3: Atomic database mutation under Round -> User -> Ticket lock
  return withRaffleLockTransaction(async (tx) => {
    const now = new Date();
    const { round, user, tickets: lockedTickets } = await lockRoundUserTickets(
      tx,
      {
        roundId: preReservation.roundId,
        userId,
        ticketIds: [preReservation.ticketId],
      },
    );

    if (isRateLimited(user, now)) {
      throw new Error('TOO_MANY_FAILED_ATTEMPTS');
    }

    // Re-read reservation under lock
    const resRows = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, preReservation.id))
      .limit(1);
    const reservation = resRows[0];
    if (!reservation || reservation.userId !== user.id) {
      throw new Error('RESERVATION_NOT_FOUND');
    }

    if (reservation.state === 'COMPLETED' || reservation.state === 'REFUNDED') {
      throw new Error('RESERVATION_ALREADY_SETTLED');
    }

    // Re-check receipt replay inside lock
    const replayCheck = await tx
      .select({ id: usedTransactions.id })
      .from(usedTransactions)
      .where(
        and(
          eq(usedTransactions.provider, input.provider),
          eq(usedTransactions.referenceId, normalizedRef),
        ),
      )
      .limit(1);

    if (replayCheck[0]) {
      await incrementFailedAttemptsInTx(tx, user, now);
      throw new Error('RECEIPT_ALREADY_USED');
    }

    const ticket = lockedTickets[0];
    if (!ticket) {
      throw new Error('TICKET_NOT_FOUND');
    }

    // Release expired locks in round before evaluating late availability
    await releaseExpiredLocksInRound(tx, round.id, now);
    const [freshTicket] = await tx
      .select()
      .from(tickets)
      .where(eq(tickets.id, ticket.id))
      .limit(1);

    // Handle explicit provider failure
    if (verification.status === 'FAILED') {
      await incrementFailedAttemptsInTx(tx, user, now);
      const [rejected] = await tx
        .insert(paymentSubmissions)
        .values({
          reservationId: reservation.id,
          userId: user.id,
          provider: input.provider,
          referenceId: normalizedRef,
          payerName: input.payerName ?? null,
          payerPhone: input.payerPhone ?? null,
          screenshotFileId: input.screenshotFileId ?? null,
          state: 'REJECTED',
          rejectionReason: verification.reason,
          reviewedBy: 'AUTO_ADAPTER',
          reviewedAt: now,
        })
        .returning();

      return {
        outcome: 'REJECTED' as const,
        submissionId: rejected.id,
        reason: verification.reason,
      };
    }

    // Evaluate strict auto-approve criteria when adapter returned VERIFIED
    if (verification.status === 'VERIFIED') {
      const receiverMatches =
        accountsMatch(verification.receiverAccount, expectedReceiverAccount) &&
        normalizeName(verification.receiverName) ===
          normalizeName(receiverAccountConfig.accountHolderName);
      const amountMatches = moneyEquals(
        verification.amount,
        reservation.exactAmount,
      );
      const timeValid =
        verification.paidAt.getTime() >= reservation.createdAt.getTime();
      const payerValid = payerMatches({
        verifiedName: verification.payerName,
        verifiedPhone: verification.payerPhone,
        submittedName: input.payerName,
        submittedPhone: input.payerPhone,
      });

      // Stolen receipt or mismatched fields -> NEVER auto-approve!
      if (!receiverMatches || !amountMatches || !timeValid || !payerValid) {
        await incrementFailedAttemptsInTx(tx, user, now);
        const mismatchReasons: string[] = [];
        if (!receiverMatches) mismatchReasons.push('receiver mismatch');
        if (!amountMatches) mismatchReasons.push('exact amount mismatch');
        if (!timeValid) mismatchReasons.push('payment predates reservation');
        if (!payerValid) mismatchReasons.push('payer details do not match receipt');

        const reason = `Verification mismatch (${mismatchReasons.join(', ')})`;

        const [flaggedSub] = await tx
          .insert(paymentSubmissions)
          .values({
            reservationId: reservation.id,
            userId: user.id,
            provider: input.provider,
            referenceId: normalizedRef,
            payerName: input.payerName ?? null,
            payerPhone: input.payerPhone ?? null,
            screenshotFileId: input.screenshotFileId ?? null,
            providerPayload: verification.rawSummary,
            state: 'REJECTED',
            rejectionReason: reason,
            reviewedBy: 'AUTO_ADAPTER',
            reviewedAt: now,
          })
          .returning();

        await tx.insert(auditLogs).values({
          actor: `USER:${user.telegramId.toString()}`,
          action: 'PAYMENT_VERIFICATION_MISMATCH',
          target: flaggedSub.id,
          metadata: { reason, provider: input.provider },
        });

        return {
          outcome: 'REJECTED' as const,
          submissionId: flaggedSub.id,
          reason,
        };
      }

      // All bank fields verified! Record UsedTransaction so this receipt can never be replayed
      const [usedTx] = await tx
        .insert(usedTransactions)
        .values({
          provider: input.provider,
          referenceId: normalizedRef,
          amount: formatMoneyDb(verification.amount),
          reservationId: reservation.id,
          verifiedBy: 'AUTO_ADAPTER',
        })
        .returning();

      const ticketOwnedOnTime =
        round.status === 'OPEN' &&
        round.deadlineLockedAt === null &&
        ((freshTicket.status === 'LOCKED' && freshTicket.ownerId === user.id) ||
          freshTicket.status === 'AVAILABLE');

      if (ticketOwnedOnTime) {
        const [approvedSub] = await tx
          .insert(paymentSubmissions)
          .values({
            reservationId: reservation.id,
            userId: user.id,
            provider: input.provider,
            referenceId: normalizedRef,
            payerName: input.payerName ?? null,
            payerPhone: input.payerPhone ?? null,
            screenshotFileId: input.screenshotFileId ?? null,
            providerPayload: verification.rawSummary,
            state: 'AUTO_APPROVED',
            reviewedBy: 'AUTO_ADAPTER',
            reviewedAt: now,
          })
          .returning();

        await tx
          .update(reservations)
          .set({ state: 'COMPLETED' })
          .where(eq(reservations.id, reservation.id));

        await tx
          .update(tickets)
          .set({
            status: 'SOLD',
            ownerId: user.id,
            lockedUntil: null,
            paidAt: now,
            updatedAt: now,
          })
          .where(eq(tickets.id, freshTicket.id));

        await tx.insert(outbox).values({
          messageType: 'PAYMENT_APPROVED',
          payload: {
            userId: user.id,
            roundId: round.id,
            ticketNumber: freshTicket.ticketNumber,
            amount: usedTx.amount,
          },
          deduplicationKey: `payment_approved:${approvedSub.id}`,
        });

        await tx.insert(auditLogs).values({
          actor: 'AUTO_ADAPTER',
          action: 'AUTO_APPROVE_PAYMENT',
          target: approvedSub.id,
          metadata: {
            roundId: round.id,
            ticketNumber: freshTicket.ticketNumber,
            provider: input.provider,
          },
        });

        const sellout = await finalizeRoundSelloutIfCompleteInTx(
          tx,
          round,
          now,
          drandOffsetSeconds,
        );

        return {
          outcome: 'AUTO_APPROVED' as const,
          submissionId: approvedSub.id,
          ticketNumber: freshTicket.ticketNumber,
          roundClosed: sellout.closed,
        };
      }

      // Genuine late payment where ticket is no longer available -> Refund Queue!
      const [refundQueuedSub] = await tx
        .insert(paymentSubmissions)
        .values({
          reservationId: reservation.id,
          userId: user.id,
          provider: input.provider,
          referenceId: normalizedRef,
          payerName: input.payerName ?? null,
          payerPhone: input.payerPhone ?? null,
          screenshotFileId: input.screenshotFileId ?? null,
          providerPayload: verification.rawSummary,
          state: 'REFUND_QUEUED',
          rejectionReason: 'Late payment: ticket no longer available.',
          reviewedBy: 'AUTO_ADAPTER',
          reviewedAt: now,
        })
        .returning();

      await tx
        .update(reservations)
        .set({ state: 'REFUNDED' })
        .where(eq(reservations.id, reservation.id));

      const [refundRow] = await tx
        .insert(refunds)
        .values({
          roundId: round.id,
          userId: user.id,
          usedTransactionId: usedTx.id,
          submissionId: refundQueuedSub.id,
          amount: usedTx.amount,
          reason: 'LATE_PAYMENT_TICKET_UNAVAILABLE',
          status: 'PENDING',
        })
        .returning();

      await tx.insert(outbox).values({
        messageType: 'REFUND_CREATED',
        payload: {
          refundId: refundRow.id,
          roundId: round.id,
          userId: user.id,
          amount: usedTx.amount,
          reason: refundRow.reason,
        },
        deduplicationKey: `refund_created:${refundRow.id}`,
      });

      return {
        outcome: 'REFUND_QUEUED' as const,
        submissionId: refundQueuedSub.id,
        refundId: refundRow.id,
      };
    }

    // Uncertain -> Manual review (PENDING_REVIEW does not expire!)
    const canHoldTicketForReview =
      round.status === 'OPEN' &&
      round.deadlineLockedAt === null &&
      ((freshTicket.status === 'LOCKED' && freshTicket.ownerId === user.id) ||
        freshTicket.status === 'AVAILABLE');

    if (canHoldTicketForReview) {
      await tx
        .update(tickets)
        .set({
          status: 'PENDING_REVIEW',
          ownerId: user.id,
          lockedUntil: null,
          updatedAt: now,
        })
        .where(eq(tickets.id, freshTicket.id));

      await tx
        .update(reservations)
        .set({ state: 'SUBMITTED' })
        .where(eq(reservations.id, reservation.id));
    }

    const [pendingSub] = await tx
      .insert(paymentSubmissions)
      .values({
        reservationId: reservation.id,
        userId: user.id,
        provider: input.provider,
        referenceId: normalizedRef,
        payerName: input.payerName ?? null,
        payerPhone: input.payerPhone ?? null,
        screenshotFileId: input.screenshotFileId ?? null,
        providerPayload: verification.rawSummary ?? null,
        state: 'PENDING_REVIEW',
      })
      .returning();

    await tx.insert(outbox).values({
      messageType: 'ADMIN_REVIEW_NEEDED',
      payload: {
        submissionId: pendingSub.id,
        roundId: round.id,
        ticketNumber: freshTicket.ticketNumber,
        provider: input.provider,
        referenceId: normalizedRef,
        exactAmount: reservation.exactAmount,
        lateWithoutHold: !canHoldTicketForReview,
      },
      deduplicationKey: `admin_review:${pendingSub.id}`,
    });

    return {
      outcome: 'PENDING_REVIEW' as const,
      submissionId: pendingSub.id,
      ticketNumber: freshTicket.ticketNumber,
      reason: verification.reason,
    };
  });
}

export async function reviewPaymentSubmission(
  rawInput: unknown,
  adminTelegramId: string,
  drandOffsetSeconds?: number,
) {
  const input = adminReviewSchema.parse(rawInput);

  const subPreRows = await db
    .select()
    .from(paymentSubmissions)
    .where(eq(paymentSubmissions.id, input.submissionId))
    .limit(1);
  const preSub = subPreRows[0];
  if (!preSub) {
    throw new Error('SUBMISSION_NOT_FOUND');
  }

  const resPreRows = await db
    .select()
    .from(reservations)
    .where(eq(reservations.id, preSub.reservationId))
    .limit(1);
  const preRes = resPreRows[0];
  if (!preRes) {
    throw new Error('RESERVATION_NOT_FOUND');
  }

  return withRaffleLockTransaction(async (tx) => {
    const now = new Date();
    const { round, user, tickets: lockedTickets } = await lockRoundUserTickets(
      tx,
      {
        roundId: preRes.roundId,
        userId: preSub.userId,
        ticketIds: [preRes.ticketId],
      },
    );

    const [submission] = await tx
      .select()
      .from(paymentSubmissions)
      .where(eq(paymentSubmissions.id, preSub.id))
      .limit(1);
    if (!submission || submission.state !== 'PENDING_REVIEW') {
      throw new Error('SUBMISSION_NOT_PENDING_REVIEW');
    }

    const [reservation] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, preRes.id))
      .limit(1);

    const ticket = lockedTickets[0];
    const actor = `ADMIN:${adminTelegramId}`;

    if (input.decision === 'REJECT') {
      if (!input.rejectionReason) {
        throw new Error('REJECTION_REASON_REQUIRED');
      }

      await incrementFailedAttemptsInTx(tx, user, now);

      await tx
        .update(paymentSubmissions)
        .set({
          state: 'REJECTED',
          rejectionReason: input.rejectionReason,
          reviewedBy: actor,
          reviewedAt: now,
        })
        .where(eq(paymentSubmissions.id, submission.id));

      if (
        ticket &&
        ticket.status === 'PENDING_REVIEW' &&
        ticket.ownerId === user.id
      ) {
        await tx
          .update(tickets)
          .set({
            status: 'AVAILABLE',
            ownerId: null,
            lockedUntil: null,
            updatedAt: now,
          })
          .where(eq(tickets.id, ticket.id));

        await tx
          .update(reservations)
          .set({ state: 'CANCELLED' })
          .where(eq(reservations.id, reservation.id));
      }

      await tx.insert(outbox).values({
        messageType: 'PAYMENT_REJECTED',
        payload: {
          submissionId: submission.id,
          userId: user.id,
          roundId: round.id,
          ticketNumber: ticket?.ticketNumber,
          reason: input.rejectionReason,
        },
        deduplicationKey: `payment_rejected:${submission.id}`,
      });

      await tx.insert(auditLogs).values({
        actor,
        action: 'REJECT_PAYMENT',
        target: submission.id,
        metadata: { reason: input.rejectionReason },
      });

      return {
        outcome: 'REJECTED' as const,
        submissionId: submission.id,
      };
    }

    // APPROVE path: Admin must confirm money arrived in bank account
    if (!input.adminConfirmedBankArrival) {
      throw new Error('BANK_ARRIVAL_CONFIRMATION_REQUIRED');
    }

    // Prevent receipt replay
    const existingUsed = await tx
      .select({ id: usedTransactions.id })
      .from(usedTransactions)
      .where(
        and(
          eq(usedTransactions.provider, submission.provider),
          eq(usedTransactions.referenceId, submission.referenceId),
        ),
      )
      .limit(1);

    if (existingUsed[0]) {
      throw new Error('RECEIPT_ALREADY_USED');
    }

    const verifiedAmount = formatMoneyDb(
      toDecimal(input.verifiedAmount ?? reservation.exactAmount),
    );

    const [usedTx] = await tx
      .insert(usedTransactions)
      .values({
        provider: submission.provider,
        referenceId: submission.referenceId,
        amount: verifiedAmount,
        reservationId: reservation.id,
        verifiedBy: actor,
      })
      .returning();

    const exactAmountMatch = moneyEquals(verifiedAmount, reservation.exactAmount);
    const canAssignTicket =
      exactAmountMatch &&
      round.status === 'OPEN' &&
      ticket &&
      ((ticket.status === 'PENDING_REVIEW' && ticket.ownerId === user.id) ||
        ticket.status === 'AVAILABLE');

    if (canAssignTicket) {
      await tx
        .update(paymentSubmissions)
        .set({
          state: 'MANUALLY_APPROVED',
          reviewedBy: actor,
          reviewedAt: now,
        })
        .where(eq(paymentSubmissions.id, submission.id));

      await tx
        .update(reservations)
        .set({ state: 'COMPLETED' })
        .where(eq(reservations.id, reservation.id));

      await tx
        .update(tickets)
        .set({
          status: 'SOLD',
          ownerId: user.id,
          lockedUntil: null,
          paidAt: now,
          updatedAt: now,
        })
        .where(eq(tickets.id, ticket.id));

      await tx.insert(outbox).values({
        messageType: 'PAYMENT_APPROVED',
        payload: {
          userId: user.id,
          roundId: round.id,
          ticketNumber: ticket.ticketNumber,
          amount: verifiedAmount,
        },
        deduplicationKey: `payment_approved:${submission.id}`,
      });

      await tx.insert(auditLogs).values({
        actor,
        action: 'MANUAL_APPROVE_PAYMENT',
        target: submission.id,
        metadata: {
          roundId: round.id,
          ticketNumber: ticket.ticketNumber,
          provider: submission.provider,
          verifiedAmount,
        },
      });

      const sellout = await finalizeRoundSelloutIfCompleteInTx(
        tx,
        round,
        now,
        drandOffsetSeconds,
      );

      return {
        outcome: 'MANUALLY_APPROVED' as const,
        submissionId: submission.id,
        ticketNumber: ticket.ticketNumber,
        roundClosed: sellout.closed,
      };
    }

    // Genuine payment could not be placed on ticket (late/taken/round closed/amount mismatch) -> Refund queue
    if (ticket && ticket.status === 'PENDING_REVIEW' && ticket.ownerId === user.id) {
      await tx
        .update(tickets)
        .set({
          status: 'AVAILABLE',
          ownerId: null,
          lockedUntil: null,
          updatedAt: now,
        })
        .where(eq(tickets.id, ticket.id));
    }

    await tx
      .update(paymentSubmissions)
      .set({
        state: 'REFUND_QUEUED',
        rejectionReason: exactAmountMatch
          ? 'Ticket unavailable or round no longer open.'
          : 'Amount mismatch on genuine transfer; queued for refund.',
        reviewedBy: actor,
        reviewedAt: now,
      })
      .where(eq(paymentSubmissions.id, submission.id));

    await tx
      .update(reservations)
      .set({ state: 'REFUNDED' })
      .where(eq(reservations.id, reservation.id));

    const [refundRow] = await tx
      .insert(refunds)
      .values({
        roundId: round.id,
        userId: user.id,
        usedTransactionId: usedTx.id,
        submissionId: submission.id,
        amount: verifiedAmount,
        reason: exactAmountMatch
          ? 'UNPLACED_GENUINE_PAYMENT'
          : 'AMOUNT_MISMATCH_GENUINE_PAYMENT',
        status: 'PENDING',
      })
      .returning();

    await tx.insert(outbox).values({
      messageType: 'REFUND_CREATED',
      payload: {
        refundId: refundRow.id,
        roundId: round.id,
        userId: user.id,
        amount: verifiedAmount,
        reason: refundRow.reason,
      },
      deduplicationKey: `refund_created:${refundRow.id}`,
    });

    await tx.insert(auditLogs).values({
      actor,
      action: 'QUEUE_REFUND_ON_REVIEW',
      target: refundRow.id,
      metadata: { submissionId: submission.id, amount: verifiedAmount },
    });

    return {
      outcome: 'REFUND_QUEUED' as const,
      submissionId: submission.id,
      refundId: refundRow.id,
    };
  });
}
