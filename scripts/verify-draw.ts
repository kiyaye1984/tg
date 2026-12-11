import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../src/lib/crypto.ts';
import { deriveDrawWinners } from '../src/services/drawService.ts';
import { computeTicketListHash } from '../src/services/selloutService.ts';

export interface DrawVerificationBundle {
  seedHex: string;
  seedHash: string;
  beaconRandomness: string;
  listHash: string;
  tickets: Array<{ ticketNumber: number; anonymousOwnerId: string }>;
  expectedWinners?: Array<{ rank: number; ticketNumber: number }>;
}

export function verifyDrawBundle(bundle: DrawVerificationBundle) {
  const computedSeedHash = sha256Hex(Buffer.from(bundle.seedHex, 'hex'));
  if (computedSeedHash !== bundle.seedHash) {
    throw new Error(
      `Seed hash mismatch! Expected ${bundle.seedHash}, got ${computedSeedHash}`,
    );
  }

  const sortedTickets = [...bundle.tickets].sort(
    (a, b) => a.ticketNumber - b.ticketNumber,
  );
  const computedListHash = computeTicketListHash(sortedTickets);
  if (computedListHash !== bundle.listHash) {
    throw new Error(
      `List hash mismatch! Expected ${bundle.listHash}, got ${computedListHash}`,
    );
  }

  const picked = deriveDrawWinners({
    seedHex: bundle.seedHex,
    beaconRandomness: bundle.beaconRandomness,
    listHash: bundle.listHash,
    sortedTickets,
    winnerCount: 3,
  });

  const reproduced = picked.map((t, idx) => ({
    rank: idx + 1,
    ticketNumber: t.ticketNumber,
    anonymousOwnerId: t.anonymousOwnerId,
  }));

  if (bundle.expectedWinners) {
    for (const exp of bundle.expectedWinners) {
      const match = reproduced.find((r) => r.rank === exp.rank);
      if (!match || match.ticketNumber !== exp.ticketNumber) {
        throw new Error(
          `Winner mismatch at rank ${exp.rank}: expected #${exp.ticketNumber}, got #${match?.ticketNumber}`,
        );
      }
    }
  }

  return {
    verified: true,
    computedSeedHash,
    computedListHash,
    winners: reproduced,
  };
}

// CLI execution: npx tsx scripts/verify-draw.ts <path-to-bundle.json>
const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('verify-draw.ts');

if (isDirectExecution) {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error('Usage: npx tsx scripts/verify-draw.ts <draw-bundle.json>');
    process.exit(1);
  }
  const raw = fs.readFileSync(path.resolve(inputPath), 'utf8');
  const bundle = JSON.parse(raw) as DrawVerificationBundle;
  const result = verifyDrawBundle(bundle);
  console.log(JSON.stringify(result, null, 2));
}
