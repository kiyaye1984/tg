import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { inArray } from 'drizzle-orm';
import { createApp } from '../server.ts';
import { createPool, db } from '../src/db/index.ts';
import { users } from '../src/db/schema.ts';
import { resetEnvCacheForTest } from '../src/lib/env.ts';

const TEST_BOT_TOKEN = '111222333:PHASE5_SECRET_TOKEN_NEVER_LEAK';
const TEST_ADMIN_TG_ID = '9500000001';
const TEST_WEBHOOK_SECRET = 'phase5-webhook-secret-never-leak';
const TEST_CRON_SECRET = 'phase5-cron-secret-never-leak';
const TEST_ENCRYPTION_KEY =
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

const createdUserIds: string[] = [];
let prevEnv: Record<string, string | undefined> = {};

before(() => {
  prevEnv = {
    LIVE_MODE: process.env['LIVE_MODE'],
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    ADMIN_TELEGRAM_ID: process.env['ADMIN_TELEGRAM_ID'],
    TELEGRAM_WEBHOOK_SECRET: process.env['TELEGRAM_WEBHOOK_SECRET'],
    CRON_SECRET: process.env['CRON_SECRET'],
    ENCRYPTION_KEY: process.env['ENCRYPTION_KEY'],
    APP_URL: process.env['APP_URL'],
  };
  process.env['LIVE_MODE'] = 'false';
  process.env['TELEGRAM_BOT_TOKEN'] = TEST_BOT_TOKEN;
  process.env['ADMIN_TELEGRAM_ID'] = TEST_ADMIN_TG_ID;
  process.env['TELEGRAM_WEBHOOK_SECRET'] = TEST_WEBHOOK_SECRET;
  process.env['CRON_SECRET'] = TEST_CRON_SECRET;
  process.env['ENCRYPTION_KEY'] = TEST_ENCRYPTION_KEY;
  process.env['APP_URL'] = 'https://example.test';
  resetEnvCacheForTest();
});

after(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCacheForTest();
  await createPool().end();
});

test('Phase 5: /api/health/ready verifies live DB and /admin/launch-readiness enforces admin auth without leaking secrets', async () => {
  const { app } = await createApp({ skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Live database readiness probe
    const readyRes = await fetch(`${baseUrl}/api/health/ready`);
    assert.equal(readyRes.status, 200);
    const readyBody = (await readyRes.json()) as {
      ok: boolean;
      dbOk: boolean;
      liveMode: boolean;
    };
    assert.equal(readyBody.ok, true);
    assert.equal(readyBody.dbOk, true);
    assert.equal(readyBody.liveMode, false);

    // 2. Obtain player & admin Test-Mode sessions
    const playerSess = (await (
      await fetch(`${baseUrl}/api/dev/test-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'player' }),
      })
    ).json()) as { initData: string };

    const adminSess = (await (
      await fetch(`${baseUrl}/api/dev/test-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'admin' }),
      })
    ).json()) as { initData: string };

    const mePlayer = (await (
      await fetch(`${baseUrl}/api/tg/me`, {
        headers: { 'X-Telegram-Init-Data': playerSess.initData },
      })
    ).json()) as { userId: string };
    createdUserIds.push(mePlayer.userId);

    const meAdmin = (await (
      await fetch(`${baseUrl}/api/tg/me`, {
        headers: { 'X-Telegram-Init-Data': adminSess.initData },
      })
    ).json()) as { userId: string };
    createdUserIds.push(meAdmin.userId);

    // 3. Unauthenticated or player access is blocked
    const unauthRes = await fetch(`${baseUrl}/api/tg/admin/launch-readiness`);
    assert.equal(unauthRes.status, 401);

    const playerRes = await fetch(`${baseUrl}/api/tg/admin/launch-readiness`, {
      headers: { 'X-Telegram-Init-Data': playerSess.initData },
    });
    assert.equal(playerRes.status, 403);

    // 4. Admin receives readiness booleans without any secret values leaked
    const adminRes = await fetch(`${baseUrl}/api/tg/admin/launch-readiness`, {
      headers: { 'X-Telegram-Init-Data': adminSess.initData },
    });
    assert.equal(adminRes.status, 200);
    const rawText = await adminRes.text();
    assert.equal(rawText.includes(TEST_BOT_TOKEN), false);
    assert.equal(rawText.includes(TEST_WEBHOOK_SECRET), false);
    assert.equal(rawText.includes(TEST_CRON_SECRET), false);
    assert.equal(rawText.includes(TEST_ENCRYPTION_KEY), false);

    const parsed = JSON.parse(rawText) as {
      dbOk: boolean;
      checks: Record<string, boolean>;
    };
    assert.equal(parsed.dbOk, true);
    assert.equal(parsed.checks.hasTelegramBotToken, true);
    assert.equal(parsed.checks.hasAdminTelegramId, true);
    assert.equal(parsed.checks.hasWebhookSecret, true);
    assert.equal(parsed.checks.hasCronSecret, true);
    assert.equal(parsed.checks.hasEncryptionKey, true);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('Phase 5: .env.example and LAUNCH_GUIDE.md exist with safe LIVE_MODE=false default and complete documentation', () => {
  const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
  assert.match(envExample, /LIVE_MODE="false"/);
  assert.match(envExample, /TELEGRAM_BOT_TOKEN=/);
  assert.match(envExample, /ADMIN_TELEGRAM_ID=/);
  assert.match(envExample, /TELEGRAM_WEBHOOK_SECRET=/);
  assert.match(envExample, /CRON_SECRET=/);
  assert.match(envExample, /ENCRYPTION_KEY=/);
  assert.match(envExample, /DEFAULT_TAX_RATE_PERCENT=/);

  const guide = fs.readFileSync(
    path.resolve(process.cwd(), 'docs/LAUNCH_GUIDE.md'),
    'utf8',
  );
  assert.match(guide, /Ethiopian Lottery Service/i);
  assert.match(guide, /Cloud Scheduler/i);
  assert.match(guide, /Automated Daily Backups|Automated daily backups/i);
  assert.match(guide, /Restore Verification Drill/i);
  assert.match(guide, /\/api\/health\/ready/);
});
