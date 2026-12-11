import { Router } from 'express';
import { z } from 'zod';
import {
  getTelegramBot,
  recordWebhookUpdateIdIfNew,
  sendViaGrammyBot,
} from '../bot/telegramBot.ts';
import {
  requireCronSecret,
  verifyWebhookSecretHeader,
} from '../lib/telegramAuth.ts';
import {
  cleanupExpiredReservations,
  processRoundDeadlines,
} from '../services/claimRefundService.ts';
import { processReadyDraws, runScheduledTick } from '../services/jobRunner.ts';
import { dispatchOutboxBatch } from '../services/outboxService.ts';

const telegramUpdateEnvelopeSchema = z
  .object({
    update_id: z.number().int().nonnegative(),
  })
  .passthrough();

export function createJobRoutes(): Router {
  const router = Router();

  // Telegram Bot Webhook endpoint
  router.post('/telegram/webhook', async (req, res) => {
    const secretHeader = req.header('X-Telegram-Bot-Api-Secret-Token');
    if (!verifyWebhookSecretHeader(secretHeader)) {
      res.status(401).json({ error: 'Unauthorized webhook request.' });
      return;
    }

    const bot = getTelegramBot();
    if (!bot) {
      res.status(503).json({ error: 'Telegram bot token is not configured.' });
      return;
    }

    const parsed = telegramUpdateEnvelopeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Telegram update payload.' });
      return;
    }

    try {
      const isNew = await recordWebhookUpdateIdIfNew(parsed.data.update_id);
      if (!isNew) {
        res.json({ ok: true, duplicate: true });
        return;
      }

      if (!bot.isInited()) {
        await bot.init();
      }
      await bot.handleUpdate(req.body);
      res.json({ ok: true });
    } catch (error) {
      console.error('Webhook processing error:', error);
      res.status(500).json({ error: 'Webhook processing failed.' });
    }
  });

  // Scheduled Job Routes (protected by CRON_SECRET)
  router.post('/cron/tick', requireCronSecret, async (_req, res) => {
    try {
      const summary = await runScheduledTick();
      res.json(summary);
    } catch (error) {
      console.error('Cron tick error:', error);
      res.status(500).json({ error: 'Scheduled tick failed.' });
    }
  });

  router.post('/cron/cleanup', requireCronSecret, async (_req, res) => {
    try {
      const result = await cleanupExpiredReservations();
      res.json(result);
    } catch (error) {
      console.error('Cleanup job error:', error);
      res.status(500).json({ error: 'Cleanup job failed.' });
    }
  });

  router.post('/cron/deadlines', requireCronSecret, async (_req, res) => {
    try {
      const result = await processRoundDeadlines();
      res.json({ deadlines: result });
    } catch (error) {
      console.error('Deadline job error:', error);
      res.status(500).json({ error: 'Deadline job failed.' });
    }
  });

  router.post('/cron/draws', requireCronSecret, async (_req, res) => {
    try {
      const result = await processReadyDraws();
      res.json({ draws: result });
    } catch (error) {
      console.error('Draw job error:', error);
      res.status(500).json({ error: 'Draw job failed.' });
    }
  });

  router.post('/cron/outbox', requireCronSecret, async (_req, res) => {
    try {
      const bot = getTelegramBot();
      if (!bot) {
        res.json({ claimed: 0, sentCount: 0, failedCount: 0, skipped: true });
        return;
      }
      const result = await dispatchOutboxBatch((msg) => sendViaGrammyBot(msg, bot));
      res.json(result);
    } catch (error) {
      console.error('Outbox job error:', error);
      res.status(500).json({ error: 'Outbox job failed.' });
    }
  });

  return router;
}
