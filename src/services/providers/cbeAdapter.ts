import {
  assertOfficialHostUrl,
  normalizeReferenceGeneric,
  type ProviderAdapter,
  type ProviderLookupInput,
  type ProviderVerificationResult,
} from './types.ts';

/**
 * Commercial Bank of Ethiopia (CBE) official receipt host: apps.cbe.com.et (port 100).
 * CBE public receipt endpoints return PDF documents without guaranteed JSON or unmasked
 * sender phone/name fields, so without an explicit verified lookup capability this adapter
 * safely routes receipts to manual review (PENDING_REVIEW) rather than inventing an API.
 */
export const cbeAdapter: ProviderAdapter = {
  provider: 'CBE',
  officialHosts: ['apps.cbe.com.et'],

  normalizeReference(rawReference: string): string {
    return normalizeReferenceGeneric(rawReference);
  },

  async verify(input: ProviderLookupInput): Promise<ProviderVerificationResult> {
    const normalizedReference = this.normalizeReference(input.referenceId);
    if (!/^[A-Z0-9]{6,32}$/.test(normalizedReference)) {
      return {
        status: 'FAILED',
        provider: 'CBE',
        normalizedReference,
        reason: 'Invalid CBE reference format.',
      };
    }

    // Validate the official host URL builder without issuing blind unverified scrapes
    const officialReceiptUrl = `https://apps.cbe.com.et:100/?id=${encodeURIComponent(
      normalizedReference,
    )}`;
    assertOfficialHostUrl(officialReceiptUrl, this.officialHosts);

    return {
      status: 'UNCERTAIN',
      provider: 'CBE',
      normalizedReference,
      reason:
        'CBE public receipts are PDF-only and do not reliably expose all required sender fields for auto-approval; routed to manual review.',
      rawSummary: { officialReceiptHost: 'apps.cbe.com.et' },
    };
  },
};
