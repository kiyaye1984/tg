import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.ts';
import {
  appConfig,
  auditLogs,
  outbox,
  paymentSubmissions,
  refunds,
  reservations,
  rounds,
  tickets,
  users,
  winners,
} from '../db/schema.ts';
import { decryptSensitiveText } from '../lib/crypto.ts';
import { getEnv } from '../lib/env.ts';
import {
  requireTelegramAdmin,
  requireTelegramUser,
  type TelegramAuthenticatedRequest,
} from '../lib/telegramAuth.ts';
import {
  adminCorrectWinnerPayout,
  adminFulfillWinner,
  adminMarkRefundPaid,
  submitRefundPayoutDetails,
  submitWinnerPayoutDetails,
} from '../services/claimRefundService.ts';
import { executeRoundDraw } from '../services/drawService.ts';
import {
  runScheduledTick,
  triggerAutoDrawAndOutboxIfDue,
} from '../services/jobRunner.ts';
import {
  reviewPaymentSubmission,
  submitPaymentProof,
} from '../services/paymentService.ts';
import { reserveTicket } from '../services/reservationService.ts';
import {
  acceptRoundRules,
  adminCancelOpenRound,
  createRound,
  getOrInitAppConfig,
  getRoundWithTickets,
  listRounds,
} from '../services/roundService.ts';
import {
  buildCanonicalTicketList,
  getDrandRoundTimestamp,
} from '../services/selloutService.ts';

const acceptRulesBodySchema = z.object({
  is18OrOlder: z.literal(true),
  acceptsRules: z.literal(true),
});

const reserveBodySchema = z.object({
  ticketNumber: z.coerce.number().int().min(1).max(500),
});

const cancelRoundBodySchema = z.object({
  reason: z.string().trim().min(3).max(200).optional(),
});

function handleDomainError(res: Response, error: unknown): void {
  if (error instanceof z.ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }
  const message = error instanceof Error ? error.message : 'Unexpected error';
  const clientErrorMap: Record<string, number> = {
    ROUND_NOT_FOUND: 404,
    TICKET_NOT_FOUND: 404,
    RESERVATION_NOT_FOUND: 404,
    SUBMISSION_NOT_FOUND: 404,
    WINNER_NOT_FOUND: 404,
    REFUND_NOT_FOUND: 404,
    FORBIDDEN_NOT_WINNER_OWNER: 403,
    FORBIDDEN_NOT_REFUND_OWNER: 403,
    ADMIN_CANNOT_BUY_TICKETS: 403,
    AGE_CONFIRMATION_REQUIRED: 400,
    RULES_ACCEPTANCE_REQUIRED: 400,
    PAYER_DETAILS_REQUIRED: 400,
    ROUND_NOT_OPEN: 409,
    ROUND_SALES_DEADLINE_PASSED: 409,
    TICKET_NOT_AVAILABLE: 409,
    MAX_HELD_TICKETS_REACHED: 409,
    RECEIPT_ALREADY_USED: 409,
    RESERVATION_ALREADY_SETTLED: 409,
    SUBMISSION_NOT_PENDING_REVIEW: 409,
    ONLY_OPEN_ROUND_CAN_BE_CANCELLED: 409,
    RESOLVE_PENDING_REVIEWS_BEFORE_CANCEL: 409,
    PAYOUT_DETAILS_LOCKED: 409,
    WINNER_ALREADY_FULFILLED: 409,
    REFUND_ALREADY_PAID: 409,
    TOO_MANY_FAILED_ATTEMPTS: 429,
    PICKUP_CODE_RATE_LIMITED: 429,
    PICKUP_CODE_ALREADY_USED: 409,
    INVALID_PICKUP_CODE: 400,
    TRANSFER_REFERENCE_REQUIRED: 400,
    PICKUP_CODE_REQUIRED: 400,
    REJECTION_REASON_REQUIRED: 400,
    BANK_ARRIVAL_CONFIRMATION_REQUIRED: 400,
    DRAND_BEACON_UNAVAILABLE: 503,
  };
  const status = clientErrorMap[message] ?? 400;
  res.status(status).json({ error: message });
}

export function createRaffleRouter(): Router {
  const router = Router();

  // All Mini App routes require verified Telegram initData
  router.use(requireTelegramUser);

  // Player routes
  router.get('/rounds', async (_req, res) => {
    try {
      const all = await listRounds();
      res.json({
        rounds: all.map((r) => ({
          id: r.id,
          title: r.title,
          description: r.description,
          prizeType: r.prizeType,
          prize1Description: r.prize1Description,
          prize2Description: r.prize2Description,
          prize3Description: r.prize3Description,
          ticketPrice: r.ticketPrice,
          totalTickets: r.totalTickets,
          permitNumber: r.permitNumber,
          salesDeadline: r.salesDeadline.toISOString(),
          status: r.status,
          seedHash: r.seedHash,
        })),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.get('/rounds/:roundId', async (req: TelegramAuthenticatedRequest, res) => {
    try {
      const roundId = String(req.params['roundId']);
      const [statusCheck] = await db
        .select({ status: rounds.status, drandRound: rounds.drandRound })
        .from(rounds)
        .where(eq(rounds.id, roundId))
        .limit(1);

      if (
        statusCheck &&
        statusCheck.status === 'CLOSED' &&
        statusCheck.drandRound !== null &&
        Date.now() >= getDrandRoundTimestamp(statusCheck.drandRound).getTime()
      ) {
        await triggerAutoDrawAndOutboxIfDue();
      }

      const data = await getRoundWithTickets(roundId, req.dbUserId);
      res.json(data);
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.post(
    '/rounds/:roundId/accept-rules',
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const body = acceptRulesBodySchema.parse(req.body);
        const result = await acceptRoundRules({
          roundId: String(req.params['roundId']),
          userId: req.dbUserId!,
          is18OrOlder: body.is18OrOlder,
          acceptsRules: body.acceptsRules,
        });
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/rounds/:roundId/reserve',
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const body = reserveBodySchema.parse(req.body);
        const result = await reserveTicket({
          roundId: String(req.params['roundId']),
          ticketNumber: body.ticketNumber,
          userId: req.dbUserId!,
          requesterTelegramId: req.telegramUser!.telegramId.toString(),
        });
        res.status(201).json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post('/payments/submit', async (req: TelegramAuthenticatedRequest, res) => {
    try {
      const result = await submitPaymentProof(req.body, req.dbUserId!);
      res.status(201).json(result);
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.get('/my-wins', async (req: TelegramAuthenticatedRequest, res) => {
    try {
      const myWins = await db
        .select()
        .from(winners)
        .where(eq(winners.userId, req.dbUserId!))
        .orderBy(desc(winners.createdAt));

      res.json({
        wins: myWins.map((w) => ({
          id: w.id,
          roundId: w.roundId,
          rank: w.rank,
          ticketId: w.ticketId,
          claimStatus: w.claimStatus,
          payoutLockedAt: w.payoutLockedAt?.toISOString() ?? null,
          pickupCode:
            w.encryptedPickupCode && w.pickupCodeUsedAt === null
              ? decryptSensitiveText(w.encryptedPickupCode)
              : null,
          taxWithheldAmount: w.taxWithheldAmount,
          transferReference: w.transferReference,
          fulfilledAt: w.fulfilledAt?.toISOString() ?? null,
        })),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.post(
    '/winners/:winnerId/claim',
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const result = await submitWinnerPayoutDetails({
          winnerId: String(req.params['winnerId']),
          userId: req.dbUserId!,
          payoutDetails: req.body,
        });
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.get('/my-activity', async (req: TelegramAuthenticatedRequest, res) => {
    try {
      const userId = req.dbUserId!;
      const myReservations = await db
        .select()
        .from(reservations)
        .where(eq(reservations.userId, userId))
        .orderBy(desc(reservations.createdAt))
        .limit(30);

      const mySubmissions = await db
        .select()
        .from(paymentSubmissions)
        .where(eq(paymentSubmissions.userId, userId))
        .orderBy(desc(paymentSubmissions.createdAt))
        .limit(30);

      const roundIds = Array.from(new Set(myReservations.map((r) => r.roundId)));
      const ticketIds = Array.from(new Set(myReservations.map((r) => r.ticketId)));

      const roundRows =
        roundIds.length > 0
          ? await db.select().from(rounds).where(inArray(rounds.id, roundIds))
          : [];
      const ticketRows =
        ticketIds.length > 0
          ? await db.select().from(tickets).where(inArray(tickets.id, ticketIds))
          : [];

      const roundMap = new Map(roundRows.map((r) => [r.id, r]));
      const ticketMap = new Map(ticketRows.map((t) => [t.id, t]));

      res.json({
        reservations: myReservations.map((r) => {
          const rd = roundMap.get(r.roundId);
          const tk = ticketMap.get(r.ticketId);
          const isActive =
            r.state === 'ACTIVE' && r.expiresAt.getTime() > Date.now();
          return {
            id: r.id,
            roundId: r.roundId,
            roundTitle: rd?.title ?? 'Round',
            ticketId: r.ticketId,
            ticketNumber: tk?.ticketNumber ?? 0,
            exactAmount: r.exactAmount,
            state: r.state,
            createdAt: r.createdAt.toISOString(),
            expiresAt: r.expiresAt.toISOString(),
            paymentAccounts:
              isActive && rd
                ? rd.paymentInstructions.accounts.map((acc) => ({
                    provider: acc.provider,
                    accountNumber: decryptSensitiveText(acc.encryptedAccountNumber),
                    accountNumberMasked: acc.accountNumberMasked,
                    accountHolderName: acc.accountHolderName,
                    notes: acc.notes,
                  }))
                : [],
          };
        }),
        submissions: mySubmissions.map((s) => ({
          id: s.id,
          reservationId: s.reservationId,
          provider: s.provider,
          referenceId: s.referenceId,
          payerName: s.payerName,
          payerPhone: s.payerPhone,
          state: s.state,
          rejectionReason: s.rejectionReason,
          createdAt: s.createdAt.toISOString(),
        })),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.post('/profile/phone', async (req: TelegramAuthenticatedRequest, res) => {
    try {
      const parsed = z
        .object({ phoneNumber: z.string().trim().min(6).max(32) })
        .parse(req.body);
      await db
        .update(users)
        .set({ phoneNumber: parsed.phoneNumber, updatedAt: new Date() })
        .where(eq(users.id, req.dbUserId!));
      res.json({ saved: true });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.get('/my-refunds', async (req: TelegramAuthenticatedRequest, res) => {
    try {
      const myRefunds = await db
        .select()
        .from(refunds)
        .where(eq(refunds.userId, req.dbUserId!))
        .orderBy(desc(refunds.createdAt));

      res.json({
        refunds: myRefunds.map((rf) => ({
          id: rf.id,
          roundId: rf.roundId,
          amount: rf.amount,
          reason: rf.reason,
          status: rf.status,
          transferReference: rf.transferReference,
          paidAt: rf.paidAt?.toISOString() ?? null,
        })),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.post(
    '/refunds/:refundId/payout',
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const result = await submitRefundPayoutDetails({
          refundId: String(req.params['refundId']),
          userId: req.dbUserId!,
          payoutDetails: req.body,
        });
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.get('/rounds/:roundId/verify-draw', async (req, res) => {
    try {
      const roundId = String(req.params['roundId']);
      const roundRows = await db
        .select()
        .from(rounds)
        .where(eq(rounds.id, roundId))
        .limit(1);
      const round = roundRows[0];
      if (!round) {
        res.status(404).json({ error: 'ROUND_NOT_FOUND' });
        return;
      }

      const soldTickets = await db
        .select()
        .from(tickets)
        .where(eq(tickets.roundId, round.id))
        .orderBy(asc(tickets.ticketNumber));

      const roundWinners = await db
        .select()
        .from(winners)
        .where(eq(winners.roundId, round.id))
        .orderBy(asc(winners.rank));

      res.json({
        roundId: round.id,
        status: round.status,
        seedHash: round.seedHash,
        revealedSeed: round.status === 'DRAWN' ? round.revealedSeed : null,
        listHash: round.listHash,
        drandRound: round.drandRound?.toString() ?? null,
        beaconValue: round.beaconValue,
        tickets:
          round.status === 'CLOSED' || round.status === 'DRAWN'
            ? buildCanonicalTicketList(round.id, soldTickets)
            : [],
        winners: roundWinners.map((w) => ({
          rank: w.rank,
          ticketNumber:
            soldTickets.find((t) => t.id === w.ticketId)?.ticketNumber ?? null,
        })),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  // ============================================================================
  // Admin-only routes (sender ID strictly checked against ADMIN_TELEGRAM_ID)
  // ============================================================================

  router.post(
    '/admin/rounds',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const created = await createRound(
          req.body,
          req.telegramUser!.telegramId.toString(),
        );
        res.status(201).json({ roundId: created.id, seedHash: created.seedHash });
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/rounds/:roundId/cancel',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const body = cancelRoundBodySchema.parse(req.body ?? {});
        const result = await adminCancelOpenRound(
          String(req.params['roundId']),
          req.telegramUser!.telegramId.toString(),
          body.reason,
        );
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.get(
    '/admin/submissions/pending',
    requireTelegramAdmin,
    async (_req, res) => {
      try {
        const rows = await db
          .select()
          .from(paymentSubmissions)
          .where(eq(paymentSubmissions.state, 'PENDING_REVIEW'))
          .orderBy(asc(paymentSubmissions.createdAt));
        res.json({ submissions: rows });
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/submissions/review',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const result = await reviewPaymentSubmission(
          req.body,
          req.telegramUser!.telegramId.toString(),
        );
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/rounds/:roundId/draw',
    requireTelegramAdmin,
    async (req, res) => {
      try {
        const result = await executeRoundDraw(String(req.params['roundId']));
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/winners/correct-payout',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const result = await adminCorrectWinnerPayout(
          req.body,
          req.telegramUser!.telegramId.toString(),
        );
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/winners/fulfill',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const result = await adminFulfillWinner(
          req.body,
          req.telegramUser!.telegramId.toString(),
        );
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/refunds/mark-paid',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const result = await adminMarkRefundPaid(
          req.body,
          req.telegramUser!.telegramId.toString(),
        );
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.get('/admin/overview', requireTelegramAdmin, async (_req, res) => {
    try {
      const config = await getOrInitAppConfig();
      const pendingSubs = await db
        .select()
        .from(paymentSubmissions)
        .where(eq(paymentSubmissions.state, 'PENDING_REVIEW'))
        .orderBy(asc(paymentSubmissions.createdAt));

      const resIds = pendingSubs.map((s) => s.reservationId);
      const resRows =
        resIds.length > 0
          ? await db
              .select()
              .from(reservations)
              .where(inArray(reservations.id, resIds))
          : [];
      const resMap = new Map(resRows.map((r) => [r.id, r]));

      const allRefunds = await db
        .select()
        .from(refunds)
        .orderBy(desc(refunds.createdAt))
        .limit(50);

      const allWinners = await db
        .select()
        .from(winners)
        .orderBy(desc(winners.createdAt))
        .limit(50);

      const allRounds = await listRounds();
      const roundTitleMap = new Map(allRounds.map((r) => [r.id, r]));

      const logs = await db
        .select()
        .from(auditLogs)
        .orderBy(desc(auditLogs.createdAt))
        .limit(50);

      res.json({
        config: {
          liveMode: config.liveMode,
          taxRatePercent: config.taxRatePercent,
          taxNotes: config.taxNotes,
        },
        pendingSubmissions: pendingSubs.map((s) => {
          const resRow = resMap.get(s.reservationId);
          return {
            id: s.id,
            reservationId: s.reservationId,
            roundId: resRow?.roundId ?? null,
            roundTitle: resRow ? roundTitleMap.get(resRow.roundId)?.title : null,
            exactAmount: resRow?.exactAmount ?? null,
            provider: s.provider,
            referenceId: s.referenceId,
            payerName: s.payerName,
            payerPhone: s.payerPhone,
            screenshotFileId: s.screenshotFileId,
            createdAt: s.createdAt.toISOString(),
          };
        }),
        refunds: allRefunds.map((rf) => ({
          id: rf.id,
          roundId: rf.roundId,
          roundTitle: roundTitleMap.get(rf.roundId)?.title ?? 'Round',
          amount: rf.amount,
          reason: rf.reason,
          status: rf.status,
          payoutDetails: rf.encryptedPayoutDetails
            ? JSON.parse(decryptSensitiveText(rf.encryptedPayoutDetails))
            : null,
          transferReference: rf.transferReference,
          createdAt: rf.createdAt.toISOString(),
        })),
        winners: allWinners.map((w) => {
          const rd = roundTitleMap.get(w.roundId);
          return {
            id: w.id,
            roundId: w.roundId,
            roundTitle: rd?.title ?? 'Round',
            prizeType: rd?.prizeType ?? 'CASH',
            rank: w.rank,
            claimStatus: w.claimStatus,
            payoutDetails: w.encryptedPayoutDetails
              ? JSON.parse(decryptSensitiveText(w.encryptedPayoutDetails))
              : null,
            pickupCodeAttempts: w.pickupCodeAttempts,
            transferReference: w.transferReference,
            taxWithheldAmount: w.taxWithheldAmount,
          };
        }),
        auditLogs: logs.map((l) => ({
          id: l.id,
          actor: l.actor,
          action: l.action,
          target: l.target,
          metadata: l.metadata,
          createdAt: l.createdAt.toISOString(),
        })),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.post(
    '/admin/config',
    requireTelegramAdmin,
    async (req: TelegramAuthenticatedRequest, res) => {
      try {
        const body = z
          .object({
            taxRatePercent: z
              .string()
              .trim()
              .regex(/^\d+(\.\d{1,2})?$/),
            taxNotes: z.string().trim().max(400).optional(),
          })
          .parse(req.body);
        const cfg = await getOrInitAppConfig();
        await db
          .update(appConfig)
          .set({
            taxRatePercent: body.taxRatePercent,
            taxNotes: body.taxNotes ?? cfg.taxNotes,
            updatedAt: new Date(),
          })
          .where(eq(appConfig.id, cfg.id));
        await db.insert(auditLogs).values({
          actor: `ADMIN:${req.telegramUser!.telegramId.toString()}`,
          action: 'UPDATE_TAX_CONFIG',
          target: cfg.id,
          metadata: { taxRatePercent: body.taxRatePercent },
        });
        res.json({ updated: true, taxRatePercent: body.taxRatePercent });
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.post(
    '/admin/run-tick',
    requireTelegramAdmin,
    async (_req, res) => {
      try {
        const result = await runScheduledTick();
        res.json(result);
      } catch (error) {
        handleDomainError(res, error);
      }
    },
  );

  router.get('/admin/audit-logs', requireTelegramAdmin, async (_req, res) => {
    try {
      const logs = await db
        .select()
        .from(auditLogs)
        .orderBy(desc(auditLogs.createdAt))
        .limit(100);
      res.json({ auditLogs: logs });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  router.get('/admin/launch-readiness', requireTelegramAdmin, async (_req, res) => {
    try {
      const env = getEnv();
      const cfg = await getOrInitAppConfig();
      await db.execute(sql`SELECT 1`);

      const [pendingOutboxRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(outbox)
        .where(isNull(outbox.sentAt));

      const [failingOutboxRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(outbox)
        .where(and(isNull(outbox.sentAt), gte(outbox.attempts, 3)));

      res.json({
        liveMode: env.LIVE_MODE || cfg.liveMode,
        dbOk: true,
        checks: {
          hasTelegramBotToken: Boolean(env.TELEGRAM_BOT_TOKEN),
          hasAdminTelegramId: Boolean(env.ADMIN_TELEGRAM_ID),
          hasWebhookSecret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
          hasCronSecret: Boolean(env.CRON_SECRET),
          hasEncryptionKey: Boolean(env.ENCRYPTION_KEY),
          hasAppUrl: Boolean(env.APP_URL),
          hasChannelId: Boolean(env.TELEGRAM_CHANNEL_ID),
        },
        taxRatePercent: cfg.taxRatePercent,
        pendingOutboxCount: pendingOutboxRow?.count ?? 0,
        failingOutboxCount: failingOutboxRow?.count ?? 0,
        utcTime: new Date().toISOString(),
      });
    } catch (error) {
      handleDomainError(res, error);
    }
  });

  return router;
}
