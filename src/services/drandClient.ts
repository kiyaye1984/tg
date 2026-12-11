import crypto from 'node:crypto';
import { z } from 'zod';
import { DRAND_QUICKNET_CHAIN_HASH } from './selloutService.ts';

const DRAND_HOSTS = [
  'https://api.drand.sh',
  'https://drand.cloudflare.com',
] as const;

const drandBeaconSchema = z.object({
  round: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  randomness: z.string().regex(/^[0-9a-f]{64}$/),
  signature: z.string().regex(/^[0-9a-f]+$/),
});

export interface VerifiedDrandBeacon {
  round: bigint;
  randomness: string;
  signature: string;
}

export type DrandBeaconFetcher = (
  targetRound: bigint,
) => Promise<VerifiedDrandBeacon>;

export function verifyDrandBeaconPayload(
  payload: unknown,
  expectedRound: bigint,
): VerifiedDrandBeacon {
  const parsed = drandBeaconSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error('DRAND_BEACON_INVALID_PAYLOAD');
  }

  const round = BigInt(parsed.data.round);
  if (round !== expectedRound) {
    throw new Error('DRAND_BEACON_ROUND_MISMATCH');
  }

  // Per drand specification: randomness === sha256(signature_bytes)
  const sigBytes = Buffer.from(parsed.data.signature, 'hex');
  const derivedRandomness = crypto
    .createHash('sha256')
    .update(sigBytes)
    .digest('hex');

  if (derivedRandomness !== parsed.data.randomness) {
    throw new Error('DRAND_BEACON_RANDOMNESS_VERIFICATION_FAILED');
  }

  return {
    round,
    randomness: parsed.data.randomness,
    signature: parsed.data.signature,
  };
}

export async function fetchAndVerifyDrandBeacon(
  targetRound: bigint,
): Promise<VerifiedDrandBeacon> {
  let lastError: unknown = null;

  for (const host of DRAND_HOSTS) {
    const url = `${host}/${DRAND_QUICKNET_CHAIN_HASH}/public/${targetRound.toString()}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        lastError = new Error(`Drand HTTP ${res.status} from ${host}`);
        continue;
      }

      const json: unknown = await res.json();
      return verifyDrandBeaconPayload(json, targetRound);
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error('DRAND_BEACON_UNAVAILABLE', { cause: lastError });
}
