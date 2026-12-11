import { sql, relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// ============================================================================
// Enums (PostgreSQL)
// ============================================================================

export const prizeTypeEnum = pgEnum('prize_type', ['CASH', 'PHYSICAL_ITEM']);

export const roundStatusEnum = pgEnum('round_status', [
  'OPEN',
  'CLOSED',
  'DRAWN',
  'CANCELLED',
]);

export const ticketStatusEnum = pgEnum('ticket_status', [
  'AVAILABLE',
  'LOCKED',
  'PENDING_REVIEW',
  'SOLD',
]);

export const reservationStateEnum = pgEnum('reservation_state', [
  'ACTIVE',
  'SUBMITTED',
  'EXPIRED',
  'COMPLETED',
  'CANCELLED',
  'REFUNDED',
]);

export const paymentProviderEnum = pgEnum('payment_provider', [
  'CBE',
  'TELEBIRR',
  'BOA',
]);

export const submissionStateEnum = pgEnum('submission_state', [
  'PENDING_REVIEW',
  'AUTO_APPROVED',
  'MANUALLY_APPROVED',
  'REJECTED',
  'REFUND_QUEUED',
]);

export const refundStatusEnum = pgEnum('refund_status', [
  'PENDING',
  'PAYOUT_SUBMITTED',
  'PAID',
]);

export const claimStatusEnum = pgEnum('claim_status', [
  'UNCLAIMED',
  'SUBMITTED',
  'FULFILLED',
]);

// ============================================================================
// Firebase Web Account Link (Cloud SQL Auth Requirement)
// ============================================================================

export const webAccounts = pgTable('web_accounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================================
// App Configuration & Launch Gates
// ============================================================================

export const appConfig = pgTable('app_config', {
  id: uuid('id').defaultRandom().primaryKey(),
  liveMode: boolean('live_mode').notNull().default(false),
  taxRatePercent: numeric('tax_rate_percent', { precision: 5, scale: 2 })
    .notNull()
    .default('0.00'),
  taxNotes: text('tax_notes'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================================
// Core Domain Models (UUID keys, BigInt Telegram IDs, Decimal Money, UTC)
// ============================================================================

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    telegramId: bigint('telegram_id', { mode: 'bigint' }).notNull().unique(),
    username: text('username'),
    firstName: text('first_name'),
    phoneNumber: text('phone_number'),
    ageConfirmedAt: timestamp('age_confirmed_at', { withTimezone: true }),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    failedAttemptWindowStart: timestamp('failed_attempt_window_start', {
      withTimezone: true,
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('users_telegram_id_idx').on(table.telegramId)],
);

export const rounds = pgTable(
  'rounds',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    prizeType: prizeTypeEnum('prize_type').notNull(),
    prize1Description: text('prize_1_description').notNull(),
    prize2Description: text('prize_2_description').notNull(),
    prize3Description: text('prize_3_description').notNull(),
    ticketPrice: numeric('ticket_price', { precision: 12, scale: 2 }).notNull(),
    totalTickets: integer('total_tickets').notNull(),
    paymentInstructions: jsonb('payment_instructions')
      .$type<{
        accounts: Array<{
          provider: 'CBE' | 'TELEBIRR' | 'BOA';
          accountNumberMasked: string;
          encryptedAccountNumber: string;
          accountHolderName: string;
          notes?: string;
        }>;
      }>()
      .notNull(),
    pickupLocation: text('pickup_location'),
    permitNumber: text('permit_number'),
    salesDeadline: timestamp('sales_deadline', { withTimezone: true }).notNull(),
    deadlineLockedAt: timestamp('deadline_locked_at', { withTimezone: true }),
    status: roundStatusEnum('status').notNull().default('OPEN'),
    seedHash: text('seed_hash').notNull(),
    encryptedSeed: text('encrypted_seed').notNull(),
    revealedSeed: text('revealed_seed'),
    listHash: text('list_hash'),
    drandRound: bigint('drand_round', { mode: 'bigint' }),
    beaconValue: text('beacon_value'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    drawnAt: timestamp('drawn_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      'rounds_total_tickets_range_check',
      sql`${table.totalTickets} >= 10 AND ${table.totalTickets} <= 500`,
    ),
    index('rounds_status_deadline_idx').on(table.status, table.salesDeadline),
  ],
);

export const roundRuleAcceptances = pgTable(
  'round_rule_acceptances',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roundId: uuid('round_id')
      .notNull()
      .references(() => rounds.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('round_rule_acceptances_round_user_uidx').on(
      table.roundId,
      table.userId,
    ),
  ],
);

export const tickets = pgTable(
  'tickets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roundId: uuid('round_id')
      .notNull()
      .references(() => rounds.id, { onDelete: 'cascade' }),
    ticketNumber: integer('ticket_number').notNull(),
    status: ticketStatusEnum('status').notNull().default('AVAILABLE'),
    ownerId: uuid('owner_id').references(() => users.id),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('tickets_round_number_uidx').on(table.roundId, table.ticketNumber),
    index('tickets_round_status_idx').on(table.roundId, table.status),
    index('tickets_owner_idx').on(table.ownerId),
    index('tickets_locked_until_idx').on(table.status, table.lockedUntil),
  ],
);

export const reservations = pgTable(
  'reservations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roundId: uuid('round_id')
      .notNull()
      .references(() => rounds.id, { onDelete: 'cascade' }),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    exactAmount: numeric('exact_amount', { precision: 12, scale: 2 }).notNull(),
    santimSuffix: integer('santim_suffix').notNull(),
    state: reservationStateEnum('state').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('reservations_round_amount_idx').on(table.roundId, table.exactAmount),
    index('reservations_user_state_idx').on(table.userId, table.state),
    index('reservations_ticket_state_idx').on(table.ticketId, table.state),
    index('reservations_expires_at_idx').on(table.state, table.expiresAt),
  ],
);

export const paymentSubmissions = pgTable(
  'payment_submissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationId: uuid('reservation_id')
      .notNull()
      .references(() => reservations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: paymentProviderEnum('provider').notNull(),
    referenceId: text('reference_id').notNull(),
    payerName: text('payer_name'),
    payerPhone: text('payer_phone'),
    screenshotFileId: text('screenshot_file_id'),
    providerPayload: jsonb('provider_payload'),
    state: submissionStateEnum('state').notNull().default('PENDING_REVIEW'),
    rejectionReason: text('rejection_reason'),
    reviewedBy: text('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('payment_submissions_reservation_idx').on(table.reservationId),
    index('payment_submissions_state_idx').on(table.state),
    index('payment_submissions_provider_ref_idx').on(
      table.provider,
      table.referenceId,
    ),
  ],
);

export const usedTransactions = pgTable(
  'used_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    provider: paymentProviderEnum('provider').notNull(),
    referenceId: text('reference_id').notNull(),
    amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
    reservationId: uuid('reservation_id')
      .notNull()
      .references(() => reservations.id),
    verifiedBy: text('verified_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('used_transactions_provider_ref_uidx').on(
      table.provider,
      table.referenceId,
    ),
  ],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roundId: uuid('round_id')
      .notNull()
      .references(() => rounds.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    usedTransactionId: uuid('used_transaction_id').references(
      () => usedTransactions.id,
    ),
    submissionId: uuid('submission_id').references(() => paymentSubmissions.id),
    amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
    reason: text('reason').notNull(),
    status: refundStatusEnum('status').notNull().default('PENDING'),
    encryptedPayoutDetails: text('encrypted_payout_details'),
    transferReference: text('transfer_reference'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('refunds_round_status_idx').on(table.roundId, table.status),
    index('refunds_user_idx').on(table.userId),
  ],
);

export const winners = pgTable(
  'winners',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roundId: uuid('round_id')
      .notNull()
      .references(() => rounds.id),
    rank: integer('rank').notNull(),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    claimStatus: claimStatusEnum('claim_status').notNull().default('UNCLAIMED'),
    encryptedPayoutDetails: text('encrypted_payout_details'),
    payoutLockedAt: timestamp('payout_locked_at', { withTimezone: true }),
    encryptedPickupCode: text('encrypted_pickup_code'),
    pickupCodeAttempts: integer('pickup_code_attempts').notNull().default(0),
    pickupCodeUsedAt: timestamp('pickup_code_used_at', { withTimezone: true }),
    transferReference: text('transfer_reference'),
    taxWithheldAmount: numeric('tax_withheld_amount', { precision: 12, scale: 2 })
      .notNull()
      .default('0.00'),
    fulfilledAt: timestamp('fulfilled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('winners_round_rank_uidx').on(table.roundId, table.rank),
    uniqueIndex('winners_ticket_uidx').on(table.ticketId),
    index('winners_user_idx').on(table.userId),
  ],
);

export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    messageType: text('message_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deduplicationKey: text('deduplication_key').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('outbox_pending_idx').on(table.sentAt, table.nextAttemptAt),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    target: text('target').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('audit_logs_created_at_idx').on(table.createdAt)],
);

export const telegramWebhookUpdates = pgTable('telegram_webhook_updates', {
  updateId: bigint('update_id', { mode: 'bigint' }).primaryKey(),
  processedAt: timestamp('processed_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================================
// Relations
// ============================================================================

export const usersRelations = relations(users, ({ many }) => ({
  tickets: many(tickets),
  reservations: many(reservations),
  submissions: many(paymentSubmissions),
  refunds: many(refunds),
  wins: many(winners),
  ruleAcceptances: many(roundRuleAcceptances),
}));

export const roundsRelations = relations(rounds, ({ many }) => ({
  tickets: many(tickets),
  reservations: many(reservations),
  refunds: many(refunds),
  winners: many(winners),
  ruleAcceptances: many(roundRuleAcceptances),
}));

export const ticketsRelations = relations(tickets, ({ one, many }) => ({
  round: one(rounds, { fields: [tickets.roundId], references: [rounds.id] }),
  owner: one(users, { fields: [tickets.ownerId], references: [users.id] }),
  reservations: many(reservations),
}));

export const reservationsRelations = relations(reservations, ({ one, many }) => ({
  round: one(rounds, { fields: [reservations.roundId], references: [rounds.id] }),
  ticket: one(tickets, { fields: [reservations.ticketId], references: [tickets.id] }),
  user: one(users, { fields: [reservations.userId], references: [users.id] }),
  submissions: many(paymentSubmissions),
}));
