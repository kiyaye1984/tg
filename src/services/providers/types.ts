export type ProviderCode = 'CBE' | 'TELEBIRR' | 'BOA';

export interface ProviderLookupInput {
  provider: ProviderCode;
  referenceId: string;
  expectedAmount: string;
  expectedReceiverAccount: string;
  expectedReceiverName: string;
  submittedPayerName?: string;
  submittedPayerPhone?: string;
  reservationCreatedAt: Date;
}

export type ProviderVerificationResult =
  | {
      status: 'VERIFIED';
      provider: ProviderCode;
      normalizedReference: string;
      amount: string;
      receiverAccount: string;
      receiverName: string;
      payerName?: string;
      payerPhone?: string;
      paidAt: Date;
      rawSummary: Record<string, unknown>;
    }
  | {
      status: 'UNCERTAIN';
      provider: ProviderCode;
      normalizedReference: string;
      reason: string;
      rawSummary?: Record<string, unknown>;
    }
  | {
      status: 'FAILED';
      provider: ProviderCode;
      normalizedReference: string;
      reason: string;
    };

export interface ProviderAdapter {
  readonly provider: ProviderCode;
  readonly officialHosts: readonly string[];
  normalizeReference(rawReference: string): string;
  verify(input: ProviderLookupInput): Promise<ProviderVerificationResult>;
}

export function normalizeReferenceGeneric(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

export function assertOfficialHostUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS official provider hosts are permitted.');
  }
  const hostname = parsed.hostname.toLowerCase();
  const isAllowed = allowedHosts.some((host) => hostname === host.toLowerCase());
  if (!isAllowed) {
    throw new Error(`Host ${hostname} is not in official provider allowlist.`);
  }
  return parsed;
}
