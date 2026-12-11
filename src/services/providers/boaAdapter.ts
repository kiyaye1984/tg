import {
  assertOfficialHostUrl,
  normalizeReferenceGeneric,
  type ProviderAdapter,
  type ProviderLookupInput,
  type ProviderVerificationResult,
} from './types.ts';

/**
 * Bank of Abyssinia (BOA) official receipt host: cs.bankofabyssinia.com.
 * Public BOA receipt lookups vary by channel and do not offer an unauthenticated JSON API,
 * so receipts route safely to manual review (PENDING_REVIEW).
 */
export const boaAdapter: ProviderAdapter = {
  provider: 'BOA',
  officialHosts: ['cs.bankofabyssinia.com'],

  normalizeReference(rawReference: string): string {
    return normalizeReferenceGeneric(rawReference);
  },

  async verify(input: ProviderLookupInput): Promise<ProviderVerificationResult> {
    const normalizedReference = this.normalizeReference(input.referenceId);
    if (!/^[A-Z0-9]{6,32}$/.test(normalizedReference)) {
      return {
        status: 'FAILED',
        provider: 'BOA',
        normalizedReference,
        reason: 'Invalid BOA transaction reference format.',
      };
    }

    const officialReceiptUrl = `https://cs.bankofabyssinia.com/slip/?trx=${encodeURIComponent(
      normalizedReference,
    )}`;
    assertOfficialHostUrl(officialReceiptUrl, this.officialHosts);

    return {
      status: 'UNCERTAIN',
      provider: 'BOA',
      normalizedReference,
      reason:
        'BOA public receipt lookup has no reliable unauthenticated API; routed to manual review.',
      rawSummary: { officialReceiptHost: 'cs.bankofabyssinia.com' },
    };
  },
};
