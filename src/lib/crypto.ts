import crypto from 'node:crypto';
import { getEnv } from './env.ts';

const ALPHABET_UNAMBIGUOUS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let ephemeralDevKey: Buffer | null = null;

function resolveEncryptionKey(): Buffer {
  const env = getEnv();
  const raw = env.ENCRYPTION_KEY;

  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    const base64Buf = Buffer.from(raw, 'base64');
    if (base64Buf.length === 32) {
      return base64Buf;
    }
    // Derive a deterministic 32-byte key from a passphrase if provided
    return crypto.createHash('sha256').update(raw, 'utf8').digest();
  }

  if (env.LIVE_MODE) {
    throw new Error('ENCRYPTION_KEY is required when LIVE_MODE is enabled.');
  }

  if (!ephemeralDevKey) {
    ephemeralDevKey = crypto.randomBytes(32);
  }
  return ephemeralDevKey;
}

export function encryptSensitiveText(plaintext: string): string {
  const key = resolveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${authTag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSensitiveText(ciphertext: string): string {
  const parts = ciphertext.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = resolveEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function hmacSha256Hex(key: string | Buffer, data: string | Buffer): string {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateServerSeed(): {
  seedHex: string;
  seedHash: string;
  encryptedSeed: string;
} {
  const seed = crypto.randomBytes(32);
  const seedHex = seed.toString('hex');
  return {
    seedHex,
    seedHash: sha256Hex(seed),
    encryptedSeed: encryptSensitiveText(seedHex),
  };
}

export function generatePickupCode(length = 6): string {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ALPHABET_UNAMBIGUOUS[crypto.randomInt(0, ALPHABET_UNAMBIGUOUS.length)];
  }
  return code;
}

export function maskAccountNumber(account: string): string {
  const cleaned = account.trim();
  if (cleaned.length <= 4) {
    return '****';
  }
  return `${'*'.repeat(Math.max(4, cleaned.length - 4))}${cleaned.slice(-4)}`;
}
