import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { reservations, rounds, tickets, users } from '../db/schema.ts';

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type LockedRoundRow = typeof rounds.$inferSelect;
export type LockedUserRow = typeof users.$inferSelect;
export type LockedTicketRow = typeof tickets.$inferSelect;

export async function withRaffleLockTransaction<T>(
  fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => fn(tx));
}

/**
 * Step 1 of mandatory lock order: Round -> User -> Ticket
 */
export async function lockRoundForUpdate(
  tx: DbTransaction,
  roundId: string,
): Promise<LockedRoundRow> {
  const rows = await tx
    .select()
    .from(rounds)
    .where(eq(rounds.id, roundId))
    .for('update');

  const round = rows[0];
  if (!round) {
    throw new Error('ROUND_NOT_FOUND');
  }
  return round;
}

/**
 * Step 2 of mandatory lock order: Round -> User -> Ticket
 */
export async function lockUserForUpdate(
  tx: DbTransaction,
  userId: string,
): Promise<LockedUserRow> {
  const rows = await tx
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .for('update');

  const user = rows[0];
  if (!user) {
    throw new Error('USER_NOT_FOUND');
  }
  return user;
}

/**
 * Step 3 of mandatory lock order: Round -> User -> Ticket
 * Orders ticket lock acquisition deterministically by ticket_number to avoid deadlocks.
 */
export async function lockTicketsForUpdate(
  tx: DbTransaction,
  roundId: string,
  ticketIds: string[],
): Promise<LockedTicketRow[]> {
  if (ticketIds.length === 0) {
    return [];
  }
  const uniqueIds = Array.from(new Set(ticketIds));
  const rows = await tx
    .select()
    .from(tickets)
    .where(and(eq(tickets.roundId, roundId), inArray(tickets.id, uniqueIds)))
    .orderBy(tickets.ticketNumber)
    .for('update');

  return rows;
}

/**
 * Locks Round, then User, then Tickets (in deterministic order) inside an active transaction.
 * Enforces the spec lock hierarchy: Round -> User -> Ticket.
 */
export async function lockRoundUserTickets(
  tx: DbTransaction,
  params: {
    roundId: string;
    userId: string;
    ticketIds: string[];
  },
): Promise<{
  round: LockedRoundRow;
  user: LockedUserRow;
  tickets: LockedTicketRow[];
}> {
  const round = await lockRoundForUpdate(tx, params.roundId);
  const user = await lockUserForUpdate(tx, params.userId);
  const lockedTickets = await lockTicketsForUpdate(
    tx,
    params.roundId,
    params.ticketIds,
  );
  return { round, user, tickets: lockedTickets };
}

/**
 * Releases expired LOCKED tickets in a round. Must only be called AFTER Round lock is held
 * (and when modifying specific tickets, after User/Ticket locks or across expired rows in deterministic order).
 */
export async function releaseExpiredLocksInRound(
  tx: DbTransaction,
  roundId: string,
  now: Date = new Date(),
): Promise<number> {
  const expiredTickets = await tx
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        eq(tickets.roundId, roundId),
        eq(tickets.status, 'LOCKED'),
        lte(tickets.lockedUntil, now),
      ),
    )
    .orderBy(tickets.ticketNumber)
    .for('update');

  if (expiredTickets.length === 0) {
    return 0;
  }

  const expiredTicketIds = expiredTickets.map((t) => t.id);

  await tx
    .update(tickets)
    .set({
      status: 'AVAILABLE',
      ownerId: null,
      lockedUntil: null,
      updatedAt: now,
    })
    .where(inArray(tickets.id, expiredTicketIds));

  await tx
    .update(reservations)
    .set({
      state: 'EXPIRED',
    })
    .where(
      and(
        inArray(reservations.ticketId, expiredTicketIds),
        eq(reservations.state, 'ACTIVE'),
        lte(reservations.expiresAt, now),
      ),
    );

  return expiredTicketIds.length;
}

/**
 * Counts tickets held by a user in LOCKED or PENDING_REVIEW inside a round or globally.
 * Must be called under the User lock.
 */
export async function countUserHeldTickets(
  tx: DbTransaction,
  userId: string,
  roundId?: string,
): Promise<number> {
  const conditions = [
    eq(tickets.ownerId, userId),
    inArray(tickets.status, ['LOCKED', 'PENDING_REVIEW']),
  ];
  if (roundId) {
    conditions.push(eq(tickets.roundId, roundId));
  }

  const result = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(tickets)
    .where(and(...conditions));

  return result[0]?.count ?? 0;
}
