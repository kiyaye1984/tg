import { sql } from 'drizzle-orm';
import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db } from './src/db/index.ts';
import { getOrCreateWebAccount } from './src/db/webAccounts.ts';
import { getEnv } from './src/lib/env.ts';
import {
  createTestModePreviewInitData,
  requireCronSecret,
  requireTelegramAdmin,
  requireTelegramUser,
  type TelegramAuthenticatedRequest,
} from './src/lib/telegramAuth.ts';
import { ADDIS_ABABA_TIMEZONE, formatAddisAbabaTime } from './src/lib/time.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { createJobRoutes } from './src/routes/jobRoutes.ts';
import { createRaffleRouter } from './src/routes/raffleRoutes.ts';
import { runScheduledTick } from './src/services/jobRunner.ts';

export async function createApp(options?: { skipVite?: boolean }) {
  const env = getEnv();
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    const now = new Date();
    res.json({
      ok: true,
      liveMode: env.LIVE_MODE,
      telegramBotConfigured: Boolean(env.TELEGRAM_BOT_TOKEN),
      adminIdConfigured: Boolean(env.ADMIN_TELEGRAM_ID),
      timezone: ADDIS_ABABA_TIMEZONE,
      addisAbabaTime: formatAddisAbabaTime(now),
      utcTime: now.toISOString(),
    });
  });

  app.get('/api/health/ready', async (_req, res) => {
    const now = new Date();
    try {
      await db.execute(sql`SELECT 1`);
      res.json({
        ok: true,
        dbOk: true,
        liveMode: env.LIVE_MODE,
        utcTime: now.toISOString(),
      });
    } catch {
      res.status(503).json({
        ok: false,
        dbOk: false,
        liveMode: env.LIVE_MODE,
        utcTime: now.toISOString(),
      });
    }
  });

  // Test-Mode-only browser preview session helper (strictly disabled in LIVE_MODE=true)
  const testSessionBodySchema = z.object({
    role: z.enum(['player', 'admin']).default('player'),
    testerId: z.string().trim().min(1).max(128).optional(),
    displayName: z.string().trim().max(32).optional(),
  });

  app.post('/api/dev/test-session', (req, res) => {
    if (env.LIVE_MODE) {
      res.status(403).json({ error: 'Disabled in LIVE_MODE.' });
      return;
    }
    const parsed = testSessionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid test session parameters.' });
      return;
    }
    try {
      const session = createTestModePreviewInitData(parsed.data);
      res.json(session);
    } catch (error) {
      res.status(403).json({
        error: error instanceof Error ? error.message : 'Test session unavailable.',
      });
    }
  });

  // Firebase Auth protected endpoint (Cloud SQL web session verification)
  app.get('/api/web/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const account = await getOrCreateWebAccount(uid, email);
      res.json({ account: { id: account.id, email: account.email } });
    } catch (error) {
      console.error('Failed to load web account:', error);
      res.status(500).json({ error: 'Unable to load account.' });
    }
  });

  // Telegram Mini App authenticated endpoint
  app.get(
    '/api/tg/me',
    requireTelegramUser,
    (req: TelegramAuthenticatedRequest, res) => {
      const tg = req.telegramUser!;
      res.json({
        userId: req.dbUserId,
        telegramId: tg.telegramId.toString(),
        username: tg.username,
        firstName: tg.firstName,
        isAdmin: tg.isAdmin,
        liveMode: env.LIVE_MODE,
      });
    },
  );

  // Telegram Admin protected endpoint
  app.get(
    '/api/tg/admin/ping',
    requireTelegramUser,
    requireTelegramAdmin,
    (req: TelegramAuthenticatedRequest, res) => {
      res.json({
        ok: true,
        adminTelegramId: req.telegramUser!.telegramId.toString(),
      });
    },
  );

  // Phase 2 raffle API routes
  app.use('/api/tg', createRaffleRouter());

  // Phase 3 Telegram webhook and scheduled job routes
  app.use('/api', createJobRoutes());

  // Scheduled job secret protected endpoint
  app.post('/api/cron/ping', requireCronSecret, (_req, res) => {
    res.json({ ok: true, utcTime: new Date().toISOString() });
  });

  if (!options?.skipVite) {
    const isProd = env.NODE_ENV === 'production';
    if (!isProd) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distDir));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) {
          next();
          return;
        }
        const indexFile = path.join(distDir, 'index.html');
        if (fs.existsSync(indexFile)) {
          res.sendFile(indexFile);
        } else {
          res.status(404).send('Not found');
        }
      });
    }
  }

  return { app, env };
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('server.ts');

if (isDirectExecution) {
  createApp()
    .then(({ app, env }) => {
      app.listen(env.PORT, '0.0.0.0', () => {
        console.log(
          `Server listening on http://0.0.0.0:${env.PORT} (LIVE_MODE=${env.LIVE_MODE})`,
        );
      });

      let heartbeatRunning = false;
      const timer = setInterval(() => {
        if (heartbeatRunning) return;
        heartbeatRunning = true;
        void runScheduledTick()
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('Connection terminated unexpectedly')) {
              return;
            }
            console.warn('Background raffle tick warning:', msg);
          })
          .finally(() => {
            heartbeatRunning = false;
          });
      }, 5000);
      timer.unref();
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
