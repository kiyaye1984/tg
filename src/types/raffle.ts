export type TicketStatus = 'AVAILABLE' | 'LOCKED' | 'PENDING_REVIEW' | 'SOLD';
export type ProviderCode = 'CBE' | 'TELEBIRR' | 'BOA';

export interface SessionUser {
  userId: string;
  telegramId: string;
  username: string | null;
  firstName: string | null;
  isAdmin: boolean;
  liveMode: boolean;
}

export interface RoundSummary {
  id: string;
  title: string;
  description: string;
  prizeType: 'CASH' | 'PHYSICAL_ITEM';
  prize1Description: string;
  prize2Description: string;
  prize3Description: string;
  ticketPrice: string;
  totalTickets: number;
  permitNumber: string | null;
  salesDeadline: string;
  status: 'OPEN' | 'CLOSED' | 'DRAWN' | 'CANCELLED';
  seedHash: string;
}

export interface PaymentAccountInfo {
  provider: ProviderCode;
  accountNumberMasked: string;
  accountNumber?: string;
  accountHolderName: string;
  notes?: string;
}

export interface RoundPublicWinner {
  rank: number;
  ticketNumber: number;
  winnerDisplayName: string;
  anonymousOwnerId: string;
  isYou: boolean;
  claimStatus: string;
}

export interface RoundDetail extends RoundSummary {
  soldCount: number;
  pickupLocation: string | null;
  salesDeadlineEat: string;
  deadlineLockedAt: string | null;
  revealedSeed: string | null;
  listHash: string | null;
  drandRound: string | null;
  drawTargetAt: string | null;
  drawnAt: string | null;
  beaconValue: string | null;
  paymentAccounts: PaymentAccountInfo[];
  viewerAcceptedRules: boolean;
  winners: RoundPublicWinner[];
}

export interface GridTicket {
  id: string;
  ticketNumber: number;
  status: TicketStatus;
  isYours: boolean;
  anonymousOwnerId: string | null;
  lockedUntil: string | null;
  paidAt: string | null;
}

export interface ActiveReservation {
  reservationId: string;
  roundId: string;
  ticketId: string;
  ticketNumber: number;
  exactAmount: string;
  expiresAt: string;
  paymentAccounts: PaymentAccountInfo[];
}

export interface ActivityReservation {
  id: string;
  roundId: string;
  roundTitle: string;
  ticketId: string;
  ticketNumber: number;
  exactAmount: string;
  state: string;
  createdAt: string;
  expiresAt: string;
  paymentAccounts: PaymentAccountInfo[];
}

export interface ActivitySubmission {
  id: string;
  reservationId: string;
  provider: ProviderCode;
  referenceId: string;
  payerName: string | null;
  payerPhone: string | null;
  state: string;
  rejectionReason: string | null;
  createdAt: string;
}

export interface MyWinItem {
  id: string;
  roundId: string;
  rank: number;
  ticketId: string;
  claimStatus: 'UNCLAIMED' | 'SUBMITTED' | 'FULFILLED';
  payoutLockedAt: string | null;
  pickupCode: string | null;
  taxWithheldAmount: string;
  transferReference: string | null;
  fulfilledAt: string | null;
}

export interface MyRefundItem {
  id: string;
  roundId: string;
  amount: string;
  reason: string;
  status: 'PENDING' | 'PAYOUT_SUBMITTED' | 'PAID';
  transferReference: string | null;
  paidAt: string | null;
}

export interface DrawVerificationData {
  roundId: string;
  status: string;
  seedHash: string;
  revealedSeed: string | null;
  listHash: string | null;
  drandRound: string | null;
  beaconValue: string | null;
  tickets: Array<{ ticketNumber: number; anonymousOwnerId: string }>;
  winners: Array<{ rank: number; ticketNumber: number | null }>;
}

export interface AdminOverviewData {
  config: {
    liveMode: boolean;
    taxRatePercent: string;
    taxNotes: string | null;
  };
  pendingSubmissions: Array<{
    id: string;
    reservationId: string;
    roundId: string | null;
    roundTitle: string | null;
    exactAmount: string | null;
    provider: ProviderCode;
    referenceId: string;
    payerName: string | null;
    payerPhone: string | null;
    screenshotFileId: string | null;
    createdAt: string;
  }>;
  refunds: Array<{
    id: string;
    roundId: string;
    roundTitle: string;
    amount: string;
    reason: string;
    status: 'PENDING' | 'PAYOUT_SUBMITTED' | 'PAID';
    payoutDetails: {
      provider: ProviderCode;
      accountNumber: string;
      accountHolderName: string;
    } | null;
    transferReference: string | null;
    createdAt: string;
  }>;
  winners: Array<{
    id: string;
    roundId: string;
    roundTitle: string;
    prizeType: 'CASH' | 'PHYSICAL_ITEM';
    rank: number;
    claimStatus: 'UNCLAIMED' | 'SUBMITTED' | 'FULFILLED';
    payoutDetails: {
      provider: ProviderCode;
      accountNumber: string;
      accountHolderName: string;
    } | null;
    pickupCodeAttempts: number;
    transferReference: string | null;
    taxWithheldAmount: string;
  }>;
  auditLogs: Array<{
    id: string;
    actor: string;
    action: string;
    target: string;
    metadata: Record<string, unknown> | null;
    createdAt: string;
  }>;
}

export interface LaunchReadinessData {
  liveMode: boolean;
  dbOk: boolean;
  checks: {
    hasTelegramBotToken: boolean;
    hasAdminTelegramId: boolean;
    hasWebhookSecret: boolean;
    hasCronSecret: boolean;
    hasEncryptionKey: boolean;
    hasAppUrl: boolean;
    hasChannelId: boolean;
  };
  taxRatePercent: string;
  pendingOutboxCount: number;
  failingOutboxCount: number;
  utcTime: string;
}

