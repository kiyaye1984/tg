import assert from 'node:assert/strict';
import test from 'node:test';
import {
  constantTimeEqual,
  decryptSensitiveText,
  encryptSensitiveText,
  generatePickupCode,
  generateServerSeed,
  maskAccountNumber,
} from '../src/lib/crypto.ts';
import { getEnv, resetEnvCacheForTest } from '../src/lib/env.ts';
import { addSantims, formatEtb, moneyEquals } from '../src/lib/money.ts';
import {
  buildSignedInitDataForTest,
  verifyTelegramInitData,
} from '../src/lib/telegramAuth.ts';
import { formatAddisAbabaTime } from '../src/lib/time.ts';

const TEST_BOT_TOKEN = '123456789:TEST_BOT_TOKEN_FOR_UNIT_VERIFICATION';
const TEST_ADMIN_ID = '9988776655';

test('verifyTelegramInitData accepts valid signature within 1 hour and distinguishes admin', () => {
  const now = Math.floor(Date.now() / 1000);
  const initData = buildSignedInitDataForTest({
    botToken: TEST_BOT_TOKEN,
    telegramId: TEST_ADMIN_ID,
    firstName: 'Yoseph',
    username: 'yoseph_admin',
    authDate: now - 30,
  });

  const res = verifyTelegramInitData(initData, TEST_BOT_TOKEN, now, TEST_ADMIN_ID);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.user.telegramId, BigInt(TEST_ADMIN_ID));
    assert.equal(res.user.isAdmin, true);
    assert.equal(res.user.username, 'yoseph_admin');
  }
});

test('verifyTelegramInitData rejects forged hash or tampered user payload', () => {
  const now = Math.floor(Date.now() / 1000);
  const valid = buildSignedInitDataForTest({
    botToken: TEST_BOT_TOKEN,
    telegramId: 111222333,
    authDate: now - 10,
  });

  // Tamper user ID inside payload while keeping original hash
  const tampered = valid.replace('111222333', TEST_ADMIN_ID);
  const res = verifyTelegramInitData(tampered, TEST_BOT_TOKEN, now, TEST_ADMIN_ID);
  assert.equal(res.ok, false);
});

test('verifyTelegramInitData rejects data older than 1 hour', () => {
  const now = Math.floor(Date.now() / 1000);
  const expiredInitData = buildSignedInitDataForTest({
    botToken: TEST_BOT_TOKEN,
    telegramId: 111222333,
    authDate: now - 3601,
  });

  const res = verifyTelegramInitData(
    expiredInitData,
    TEST_BOT_TOKEN,
    now,
    TEST_ADMIN_ID,
  );
  assert.equal(res.ok, false);
});

test('crypto helpers encrypt/decrypt round-trip, generate 6-char pickup code, and mask accounts', () => {
  process.env['ENCRYPTION_KEY'] = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  resetEnvCacheForTest();

  const secret = '1000123456789';
  const encrypted = encryptSensitiveText(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(decryptSensitiveText(encrypted), secret);

  const seed = generateServerSeed();
  assert.equal(seed.seedHash.length, 64);
  assert.equal(decryptSensitiveText(seed.encryptedSeed), seed.seedHex);

  const code = generatePickupCode();
  assert.equal(code.length, 6);
  assert.match(code, /^[A-Z2-9]{6}$/);

  assert.equal(maskAccountNumber('1000123456789'), '*********6789');
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
});

test('Decimal money helpers avoid floating point drift', () => {
  assert.equal(addSantims('100.00', 7), '100.07');
  assert.equal(addSantims('0.10', 20), '0.30');
  assert.equal(moneyEquals('100.070', '100.07'), true);
  assert.equal(formatEtb('250.5'), '250.50 ETB');
});

test('Addis Ababa time formatter formats UTC timestamp in EAT', () => {
  const formatted = formatAddisAbabaTime('2026-12-11T12:00:00.000Z');
  assert.ok(formatted.includes('3:00'));
});

test('LIVE_MODE defaults to false, ignores invalid ADMIN_TELEGRAM_ID in Test Mode, and fails closed in LIVE_MODE', () => {
  const prevLive = process.env['LIVE_MODE'];
  const prevToken = process.env['TELEGRAM_BOT_TOKEN'];
  const prevAdmin = process.env['ADMIN_TELEGRAM_ID'];
  delete process.env['LIVE_MODE'];
  delete process.env['TELEGRAM_BOT_TOKEN'];
  process.env['ADMIN_TELEGRAM_ID'] = '@not_numeric_id';
  resetEnvCacheForTest();

  const envDefault = getEnv();
  assert.equal(envDefault.LIVE_MODE, false);
  assert.equal(envDefault.ADMIN_TELEGRAM_ID, undefined);

  process.env['LIVE_MODE'] = 'true';
  resetEnvCacheForTest();
  assert.throws(() => getEnv(), /ADMIN_TELEGRAM_ID must be a numeric Telegram user ID/);

  if (prevLive === undefined) delete process.env['LIVE_MODE'];
  else process.env['LIVE_MODE'] = prevLive;
  if (prevToken === undefined) delete process.env['TELEGRAM_BOT_TOKEN'];
  else process.env['TELEGRAM_BOT_TOKEN'] = prevToken;
  if (prevAdmin === undefined) delete process.env['ADMIN_TELEGRAM_ID'];
  else process.env['ADMIN_TELEGRAM_ID'] = prevAdmin;
  resetEnvCacheForTest();
});
