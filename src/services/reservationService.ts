import { and, eq, gte, inArray, or } from 'drizzle-orm';
import {
  reservations,
  roundRuleAcceptances,
  tickets,
} from '../db/schema.ts';
import { constantTimeEqual, decryptSensitiveText } from '../lib/crypto.ts';
import { getEnv } from '../lib/env.ts';
import {
  countUserHeldTickets,
  lockRoundForUpdate,
  lockUserForUpdate,
  releaseExpiredLocksInRound,
  withRaffleLockTransaction,
} from '../lib/locking.ts';
import { addSantims } from '../lib/money.ts';
import { addMinutesUtc } from '../lib/time.ts';

const RESERVATION_TTL_MINUTES = 5;
const SANTIM_REUSE_COOLDOWN_MINUTES = 60;
const MAX_ACTIVE_OR_REVIEW_TICKETS_PER_USER = 2;

export async function reserveTicket(params: {
  roundId: string;
  ticketNumber: number;
  userId: string;
  requesterTelegramId: string;
}) {
  const env = getEnv();
  if (
    env.ADMIN_TELEGRAM_ID &&
    constantTimeEqual(params.requesterTelegramId, env.ADMIN_TELEGRAM_ID)
  ) {
    throw new Error('ADMIN_CANNOT_BUY_TICKETS');
  }

  return withRaffleLockTransaction(async (tx) => {
    const now = new Date();

    // Lock order strictly: Round -> User -> Ticket
    const round = await lockRoundForUpdate(tx, params.roundId);
    const user = await lockUserForUpdate(tx, params.userId);

    if (round.status !== 'OPEN') {
      throw new Error('ROUND_NOT_OPEN');
    }
    if (round.deadlineLockedAt !== null || round.salesDeadline <= now) {
      throw new Error('ROUND_SALES_DEADLINE_PASSED');
    }

    if (!user.ageConfirmedAt) {
      throw new Error('AGE_CONFIRMATION_REQUIRED');
    }

    const acceptance = await tx
      .select({ id: roundRuleAcceptances.id })
      .from(roundRuleAcceptances)
      .where(
        and(
          eq(roundRuleAcceptances.roundId, round.id),
          eq(roundRuleAcceptances.userId, user.id),
        ),
      )
      .limit(1);

    if (!acceptance[0]) {
      throw new Error('RULES_ACCEPTANCE_REQUIRED');
    }

    // Release expired locks inside Round lock before checking availability and user count
    await releaseExpiredLocksInRound(tx, round.id, now);

    // Lock the requested ticket row
    const ticketRows = await tx
      .select()
      .from(tickets)
      .where(
        and(
          eq(tickets.roundId, round.id),
          eq(tickets.ticketNumber, params.ticketNumber),
        ),
      )
      .for('update');

    const ticket = ticketRows[0];
    if (!ticket) {
      throw new Error('TICKET_NOT_FOUND');
    }
    if (ticket.status !== 'AVAILABLE') {
      throw new Error('TICKET_NOT_AVAILABLE');
    }

    // Check 2-ticket limit under User lock
    const heldCount = await countUserHeldTickets(tx, user.id);
    if (heldCount >= MAX_ACTIVE_OR_REVIEW_TICKETS_PER_USER) {
      throw new Error('MAX_HELD_TICKETS_REACHED');
    }

    // Pick a unique santim suffix among recent/active reservations in this round
    const cooldownCutoff = new Date(
      now.getTime() - SANTIM_REUSE_COOLDOWN_MINUTES * 60_000,
    );
    const recentRes = await tx
      .select({ santimSuffix: reservations.santimSuffix })
      .from(reservations)
      .where(
        and(
          eq(reservations.roundId, round.id),
          or(
            inArray(reservations.state, ['ACTIVE', 'SUBMITTED']),
            gte(reservations.createdAt, cooldownCutoff),
          ),
        ),
      );

    const usedSuffixes = new Set(recentRes.map((r) => r.santimSuffix));
    let chosenSuffix: number | null = null;
    for (let candidate = 1; candidate <= 999; candidate++) {
      if (candidate % 100 === 0) continue; // Keep non-zero santim suffix
      if (!usedSuffixes.has(candidate)) {
        chosenSuffix = candidate;
        break;
      }
    }

    if (chosenSuffix === null) {
      throw new Error('NO_UNIQUE_SANTIM_SUFFIX_AVAILABLE');
    }

    const exactAmount = addSantims(round.ticketPrice, chosenSuffix);
    const expiresAt = addMinutesUtc(now, RESERVATION_TTL_MINUTES);

    await tx
      .update(tickets)
      .set({
        status: 'LOCKED',
        ownerId: user.id,
        lockedUntil: expiresAt,
        updatedAt: now,
      })
      .where(eq(tickets.id, ticket.id));

    const [reservation] = await tx
      .insert(reservations)
      .values({
        roundId: round.id,
        ticketId: ticket.id,
        userId: user.id,
        exactAmount,
        santimSuffix: chosenSuffix,
        state: 'ACTIVE',
        expiresAt,
      })
      .returning();

    const paymentAccounts = round.paymentInstructions.accounts.map((acc) => ({
      provider: acc.provider,
      accountNumber: decryptSensitiveText(acc.encryptedAccountNumber),
      accountNumberMasked: acc.accountNumberMasked,
      accountHolderName: acc.accountHolderName,
      notes: acc.notes,
    }));

    return {
      reservationId: reservation.id,
      roundId: round.id,
      ticketId: ticket.id,
      ticketNumber: ticket.ticketNumber,
      exactAmount: reservation.exactAmount,
      santimSuffix: reservation.santimSuffix,
      expiresAt: reservation.expiresAt.toISOString(),
      paymentAccounts,
    };
  });
}
