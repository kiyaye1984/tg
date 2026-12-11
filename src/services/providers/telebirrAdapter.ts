import {
  assertOfficialHostUrl,
  normalizeReferenceGeneric,
  type ProviderAdapter,
  type ProviderLookupInput,
  type ProviderVerificationResult,
} from './types.ts';

/**
 * Telebirr (Ethio Telecom) official receipt host: transactioninfo.ethiotelecom.et.
 * Public Telebirr receipt pages frequently mask sender phone numbers (e.g., 25191****89)
 * or present bot/TLS challenges. Without a verified live sample confirming all required
 * fields are unmasked, receipts route safely to manual review (PENDING_REVIEW).
 */
export const telebirrAdapter: ProviderAdapter = {
  provider: 'TELEBIRR',
  officialHosts: ['transactioninfo.ethiotelecom.et'],

  normalizeReference(rawReference: string): string {
    return normalizeReferenceGeneric(rawReference);
  },

  async verify(input: ProviderLookupInput): Promise<ProviderVerificationResult> {
    const normalizedReference = this.normalizeReference(input.referenceId);
    if (!/^[A-Z0-9]{6,32}$/.test(normalizedReference)) {
      return {
        status: 'FAILED',
        provider: 'TELEBIRR',
        normalizedReference,
        reason: 'Invalid Telebirr transaction reference format.',
      };
    }

    const officialReceiptUrl = `https://transactioninfo.ethiotelecom.et/receipt/${encodeURIComponent(
      normalizedReference,
    )}`;
    assertOfficialHostUrl(officialReceiptUrl, this.officialHosts);

    return {
      status: 'UNCERTAIN',
      provider: 'TELEBIRR',
      normalizedReference,
      reason:
        'Telebirr public receipt lookup requires live sample verification of unmasked sender fields; routed to manual review.',
      rawSummary: { officialReceiptHost: 'transactioninfo.ethiotelecom.et' },
    };
  },
};
