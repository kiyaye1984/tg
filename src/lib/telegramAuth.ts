import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.ts';
import { users } from '../db/schema.ts';
import { constantTimeEqual } from './crypto.ts';
import { getEnv } from './env.ts';

const MAX_INIT_DATA_AGE_SECONDS = 3600; // 1 hour per spec
const MAX_FUTURE_SKEW_SECONDS = 60;

const telegramUserPayloadSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
  language_code: z.string().optional(),
});

export interface VerifiedTelegramUser {
  telegramId: bigint;
  firstName: string | null;
  username: string | null;
  authDate: number;
  isAdmin: boolean;
}

export interface TelegramAuthResult {
  ok: true;
  user: VerifiedTelegramUser;
}

export interface TelegramAuthFailure {
  ok: false;
  reason: string;
}

export function verifyTelegramInitData(
  rawInitData: string,
  botToken: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000),
  adminTelegramId?: string,
): TelegramAuthResult | TelegramAuthFailure {
  if (!rawInitData || !rawInitData.trim()) {
    return { ok: false, reason: 'Missing Telegram initData' };
  }
  if (!botToken) {
    return { ok: false, reason: 'Telegram bot token is not configured' };
  }

  const params = new URLSearchParams(rawInitData);
  const providedHash = params.get('hash');
  const authDateRaw = params.get('auth_date');
  const userRaw = params.get('user');

  if (!providedHash || !/^[0-9a-fA-F]{64}$/.test(providedHash)) {
    return { ok: false, reason: 'Missing or invalid initData hash' };
  }
  if (!authDateRaw || !/^\d+$/.test(authDateRaw)) {
    return { ok: false, reason: 'Missing or invalid auth_date' };
  }

  const authDate = Number(authDateRaw);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, reason: 'Invalid auth_date' };
  }
  if (nowEpochSeconds - authDate > MAX_INIT_DATA_AGE_SECONDS) {
    return { ok: false, reason: 'Telegram initData expired (older than 1 hour)' };
  }
  if (authDate - nowEpochSeconds > MAX_FUTURE_SKEW_SECONDS) {
    return { ok: false, reason: 'Telegram initData auth_date is in the future' };
  }

  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    pairs.push(`${key}=${value}`);
  }
  pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const expectedHashBuf = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest();

  const providedHashBuf = Buffer.from(providedHash, 'hex');
  if (
    expectedHashBuf.length !== providedHashBuf.length ||
    !crypto.timingSafeEqual(expectedHashBuf, providedHashBuf)
  ) {
    return { ok: false, reason: 'Invalid Telegram initData signature' };
  }

  if (!userRaw) {
    return { ok: false, reason: 'Missing user payload in initData' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(userRaw);
  } catch {
    return { ok: false, reason: 'Malformed user JSON in initData' };
  }

  const parsedUser = telegramUserPayloadSchema.safeParse(parsedJson);
  if (!parsedUser.success) {
    return { ok: false, reason: 'Invalid user fields in initData' };
  }

  const telegramId = BigInt(parsedUser.data.id);
  const isAdmin = Boolean(
    adminTelegramId && constantTimeEqual(telegramId.toString(), adminTelegramId),
  );

  return {
    ok: true,
    user: {
      telegramId,
      firstName: parsedUser.data.first_name ?? null,
      username: parsedUser.data.username ?? null,
      authDate,
      isAdmin,
    },
  };
}

export function buildSignedInitDataForTest(params: {
  botToken: string;
  telegramId: bigint | number | string;
  firstName?: string;
  username?: string;
  authDate?: number;
}): string {
  const authDate = params.authDate ?? Math.floor(Date.now() / 1000);
  const userObj = {
    id: Number(params.telegramId),
    first_name: params.firstName ?? 'TestPlayer',
    username: params.username ?? 'test_player',
  };
  const sp = new URLSearchParams();
  sp.set('auth_date', String(authDate));
  sp.set('query_id', 'AAHdF6IQAAAAAN0XohDhrOrc');
  sp.set('user', JSON.stringify(userObj));

  const pairs = Array.from(sp.entries())
    .map(([k, v]) => `${k}=${v}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(params.botToken)
    .digest();

  const hash = crypto
    .createHmac('sha256', secretKey)
    .update(pairs.join('\n'))
    .digest('hex');

  sp.set('hash', hash);
  return sp.toString();
}

let ephemeralPreviewBotToken: string | null = null;
const PREVIEW_ADMIN_FALLBACK_ID = '9990000001';

export function resolveTelegramVerificationConfig() {
  const env = getEnv();
  if (env.LIVE_MODE) {
    return {
      botToken: env.TELEGRAM_BOT_TOKEN ?? null,
      adminTelegramId: env.ADMIN_TELEGRAM_ID,
      isEphemeralPreview: false,
    };
  }
  if (!env.TELEGRAM_BOT_TOKEN && !ephemeralPreviewBotToken) {
    ephemeralPreviewBotToken = `000000000:${crypto.randomBytes(24).toString('hex')}`;
  }
  return {
    botToken: env.TELEGRAM_BOT_TOKEN ?? ephemeralPreviewBotToken,
    adminTelegramId: env.ADMIN_TELEGRAM_ID ?? PREVIEW_ADMIN_FALLBACK_ID,
    isEphemeralPreview: !env.TELEGRAM_BOT_TOKEN,
  };
}

function deriveTestPlayerIdentity(options?: {
  testerId?: string;
  displayName?: string;
}): { telegramId: string; firstName: string; username: string } {
  const seed = options?.testerId?.trim() || crypto.randomUUID();
  const digestHex = crypto.createHash('sha256').update(seed).digest('hex');
  // Generate deterministic 10-digit Telegram ID in 8880000000..8889999999
  const offset = BigInt(`0x${digestHex.slice(0, 10)}`) % 9999999n;
  const telegramId = (8880000000n + 100n + offset).toString();
  const tag = telegramId.slice(-4);

  const rawName = options?.displayName?.trim().replace(/\s+/g, ' ').slice(0, 32);
  const firstName = rawName && rawName.length >= 2 ? rawName : `Tester ${tag}`;
  const slug = firstName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 16);
  const username = `${slug || 'tester'}_${tag}`;

  return { telegramId, firstName, username };
}

export function createTestModePreviewInitData(
  roleOrOptions:
    | 'player'
    | 'admin'
    | { role: 'player' | 'admin'; testerId?: string; displayName?: string },
): {
  initData: string;
  role: 'player' | 'admin';
  telegramId: string;
  firstName: string;
} {
  const opts =
    typeof roleOrOptions === 'string'
      ? { role: roleOrOptions }
      : roleOrOptions;
  const env = getEnv();
  if (env.LIVE_MODE) {
    throw new Error('TEST_SESSION_DISABLED_IN_LIVE_MODE');
  }
  const cfg = resolveTelegramVerificationConfig();
  if (!cfg.botToken) {
    throw new Error('BOT_TOKEN_UNAVAILABLE');
  }

  let telegramId: string;
  let firstName: string;
  let username: string;

  if (opts.role === 'admin') {
    telegramId = cfg.adminTelegramId ?? PREVIEW_ADMIN_FALLBACK_ID;
    firstName = 'Yoseph (Admin)';
    username = 'yoseph_admin';
  } else {
    const playerIdentity = deriveTestPlayerIdentity({
      testerId: opts.testerId,
      displayName: opts.displayName,
    });
    telegramId = playerIdentity.telegramId;
    firstName = playerIdentity.firstName;
    username = playerIdentity.username;
  }

  const initData = buildSignedInitDataForTest({
    botToken: cfg.botToken,
    telegramId,
    firstName,
    username,
  });
  return { initData, role: opts.role, telegramId, firstName };
}

export interface TelegramAuthenticatedRequest extends Request {
  telegramUser?: VerifiedTelegramUser;
  dbUserId?: string;
}

export async function requireTelegramUser(
  req: TelegramAuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const cfg = resolveTelegramVerificationConfig();
  if (!cfg.botToken) {
    res.status(503).json({ error: 'Telegram bot authentication is not configured.' });
    return;
  }

  const rawInitData = req.header('X-Telegram-Init-Data') ?? '';
  const verification = verifyTelegramInitData(
    rawInitData,
    cfg.botToken,
    Math.floor(Date.now() / 1000),
    cfg.adminTelegramId,
  );

  if (!verification.ok) {
    const errorMsg =
      cfg.isEphemeralPreview &&
      verification.reason === 'Invalid Telegram initData signature'
        ? 'Detected Telegram Mini App session, but TELEGRAM_BOT_TOKEN is not configured in Secrets yet. Add TELEGRAM_BOT_TOKEN and ADMIN_TELEGRAM_ID in Secrets, then re-publish.'
        : verification.reason;
    res.status(401).json({ error: errorMsg });
    return;
  }

  try {
    const upserted = await db
      .insert(users)
      .values({
        telegramId: verification.user.telegramId,
        username: verification.user.username,
        firstName: verification.user.firstName,
      })
      .onConflictDoUpdate({
        target: users.telegramId,
        set: {
          username: verification.user.username,
          firstName: verification.user.firstName,
          updatedAt: new Date(),
        },
      })
      .returning({ id: users.id });

    req.telegramUser = verification.user;
    req.dbUserId = upserted[0].id;
    next();
  } catch (error) {
    console.error('Failed to sync Telegram user:', error);
    res.status(500).json({ error: 'Authentication storage error.' });
  }
}

export function requireTelegramAdmin(
  req: TelegramAuthenticatedRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.telegramUser || !req.telegramUser.isAdmin) {
    res.status(403).json({ error: 'Forbidden: Admin privileges required.' });
    return;
  }
  next();
}

export function requireCronSecret(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const env = getEnv();
  if (!env.CRON_SECRET) {
    res.status(503).json({ error: 'Scheduled job secret is not configured.' });
    return;
  }
  const authHeader = req.header('Authorization') ?? '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : '';
  const headerSecret = req.header('X-Cron-Secret') ?? '';
  const candidate = bearerToken || headerSecret;

  if (!candidate || !constantTimeEqual(candidate, env.CRON_SECRET)) {
    res.status(401).json({ error: 'Unauthorized scheduled job request.' });
    return;
  }
  next();
}

export function verifyWebhookSecretHeader(headerValue: string | undefined): boolean {
  const env = getEnv();
  if (!env.TELEGRAM_WEBHOOK_SECRET || !headerValue) {
    return false;
  }
  return constantTimeEqual(headerValue, env.TELEGRAM_WEBHOOK_SECRET);
}
