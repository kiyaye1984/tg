import { z } from 'zod';

function cleanSecretString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed || /^MY_[A-Z0-9_]+$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LIVE_MODE: z
    .string()
    .optional()
    .transform((v) => cleanSecretString(v) === 'true'),
  TELEGRAM_BOT_TOKEN: z.string().trim().optional(),
  ADMIN_TELEGRAM_ID: z.string().trim().optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().trim().optional(),
  TELEGRAM_CHANNEL_ID: z.string().trim().optional(),
  CRON_SECRET: z.string().trim().optional(),
  ENCRYPTION_KEY: z.string().trim().optional(),
  DEFAULT_TAX_RATE_PERCENT: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'DEFAULT_TAX_RATE_PERCENT must be a decimal percentage')
    .default('0.00'),
  APP_URL: z.string().trim().optional(),
});

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv) {
    return cachedEnv;
  }

  const rawAdminId = cleanSecretString(process.env['ADMIN_TELEGRAM_ID']);
  const isValidNumericAdminId = rawAdminId !== undefined && /^\d+$/.test(rawAdminId);
  const liveModeRequested = cleanSecretString(process.env['LIVE_MODE']) === 'true';

  if (rawAdminId && !isValidNumericAdminId) {
    if (liveModeRequested) {
      throw new Error(
        'Invalid server environment configuration: ADMIN_TELEGRAM_ID must be a numeric Telegram user ID (get it from @userinfobot, not your @username).',
      );
    }
    console.warn(
      'Warning: ADMIN_TELEGRAM_ID is not a numeric Telegram user ID; ignoring it in Test Mode. Use your numeric ID from @userinfobot.',
    );
  }

  const rawTax = cleanSecretString(process.env['DEFAULT_TAX_RATE_PERCENT']);

  const parsed = envSchema.safeParse({
    NODE_ENV: process.env['NODE_ENV'],
    PORT: process.env['PORT'],
    LIVE_MODE: process.env['LIVE_MODE'],
    TELEGRAM_BOT_TOKEN: cleanSecretString(process.env['TELEGRAM_BOT_TOKEN']),
    ADMIN_TELEGRAM_ID: isValidNumericAdminId ? rawAdminId : undefined,
    TELEGRAM_WEBHOOK_SECRET: cleanSecretString(process.env['TELEGRAM_WEBHOOK_SECRET']),
    TELEGRAM_CHANNEL_ID: cleanSecretString(process.env['TELEGRAM_CHANNEL_ID']),
    CRON_SECRET: cleanSecretString(process.env['CRON_SECRET']),
    ENCRYPTION_KEY: cleanSecretString(process.env['ENCRYPTION_KEY']),
    DEFAULT_TAX_RATE_PERCENT: rawTax ?? '0.00',
    APP_URL: cleanSecretString(process.env['APP_URL']),
  });

  if (!parsed.success) {
    throw new Error(
      `Invalid server environment configuration: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }

  const env = parsed.data;
  if (env.LIVE_MODE) {
    const missing: string[] = [];
    if (!env.TELEGRAM_BOT_TOKEN) missing.push('TELEGRAM_BOT_TOKEN');
    if (!env.ADMIN_TELEGRAM_ID) missing.push('ADMIN_TELEGRAM_ID');
    if (!env.TELEGRAM_WEBHOOK_SECRET) missing.push('TELEGRAM_WEBHOOK_SECRET');
    if (!env.CRON_SECRET) missing.push('CRON_SECRET');
    if (!env.ENCRYPTION_KEY) missing.push('ENCRYPTION_KEY');
    if (missing.length > 0) {
      throw new Error(
        `LIVE_MODE=true requires all security secrets configured: ${missing.join(', ')}`,
      );
    }
  }

  cachedEnv = env;
  return env;
}

export function resetEnvCacheForTest(): void {
  cachedEnv = null;
}
