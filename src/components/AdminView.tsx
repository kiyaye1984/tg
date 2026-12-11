import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { TRANSLATIONS, type Locale } from '../i18n/translations.ts';
import { tgFetch } from '../lib/miniAppClient.ts';
import type {
  AdminOverviewData,
  LaunchReadinessData,
  ProviderCode,
  RoundSummary,
} from '../types/raffle.ts';

type AdminTab = 'reviews' | 'rounds' | 'refunds' | 'winners' | 'audit' | 'launch';

const FOUNDER_CHECKLIST_ITEMS = [
  {
    id: 'els_permit',
    label: 'Obtained a valid Ethiopian Lottery Service raffle permit number.',
  },
  {
    id: 'online_sales',
    label:
      'Confirmed in writing that the permit allows online ticket sales through Telegram.',
  },
  {
    id: 'tg_terms',
    label:
      "Reviewed Telegram's current Bot & Mini App Terms of Service for Ethiopia.",
  },
  {
    id: 'tax_advice',
    label:
      'Configured winnings withholding tax rate based on Ethiopian tax advisor guidance.',
  },
  {
    id: 'cron_setup',
    label:
      'Configured per-minute Cloud Scheduler / cron calling POST /api/cron/tick (not Vercel Hobby).',
  },
  {
    id: 'db_backup',
    label:
      'Enabled automated Cloud SQL daily backups + PITR and verified a database restore drill.',
  },
] as const;

interface AccountDraft {
  enabled: boolean;
  provider: ProviderCode;
  accountNumber: string;
  accountHolderName: string;
}

function defaultLocalDeadlineValue(): string {
  const dt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function AdminView(props: {
  locale: Locale;
  overview: AdminOverviewData | null;
  rounds: RoundSummary[];
  onRefreshAll: () => Promise<void>;
  onSelectRoundForPlay: (roundId: string) => void;
}) {
  const t = TRANSLATIONS[props.locale];
  const { overview, rounds, onRefreshAll } = props;

  const [tab, setTab] = useState<AdminTab>('reviews');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Pending review per-item form state
  const [bankConfirmedMap, setBankConfirmedMap] = useState<Record<string, boolean>>({});
  const [rejectReasonMap, setRejectReasonMap] = useState<Record<string, string>>({});

  // Refund & Winner input maps
  const [refundRefMap, setRefundRefMap] = useState<Record<string, string>>({});
  const [winnerRefMap, setWinnerRefMap] = useState<Record<string, string>>({});
  const [winnerPickupMap, setWinnerPickupMap] = useState<Record<string, string>>({});
  const [winnerTaxMap, setWinnerTaxMap] = useState<Record<string, string>>({});
  const [correctingWinnerId, setCorrectingWinnerId] = useState<string | null>(null);
  const [corrProvider, setCorrProvider] = useState<ProviderCode>('CBE');
  const [corrAcct, setCorrAcct] = useState('');
  const [corrHolder, setCorrHolder] = useState('');
  const [corrReason, setCorrReason] = useState('');

  // Tax config state
  const [taxRate, setTaxRate] = useState(overview?.config.taxRatePercent ?? '0.00');
  const [taxNotes, setTaxNotes] = useState(overview?.config.taxNotes ?? '');

  // Go-Live diagnostics & local founder checklist state
  const [readiness, setReadiness] = useState<LaunchReadinessData | null>(null);
  const [loadingReadiness, setLoadingReadiness] = useState(false);
  const [founderChecks, setFounderChecks] = useState<Record<string, boolean>>(() => {
    try {
      const saved = window.localStorage.getItem('edil_launch_checklist_v1');
      return saved ? (JSON.parse(saved) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    if (overview?.config) {
      setTaxRate(overview.config.taxRatePercent);
      setTaxNotes(overview.config.taxNotes ?? '');
    }
  }, [overview?.config]);

  const loadReadiness = async () => {
    setLoadingReadiness(true);
    try {
      const data = await tgFetch<LaunchReadinessData>('/api/tg/admin/launch-readiness');
      setReadiness(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load launch diagnostics');
    } finally {
      setLoadingReadiness(false);
    }
  };

  useEffect(() => {
    if (tab === 'launch' && !readiness && !loadingReadiness) {
      void loadReadiness();
    }
  }, [tab, readiness, loadingReadiness]);

  // Create Round form state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [prizeType, setPrizeType] = useState<'CASH' | 'PHYSICAL_ITEM'>('CASH');
  const [prize1, setPrize1] = useState('10,000 ETB');
  const [prize2, setPrize2] = useState('3,000 ETB');
  const [prize3, setPrize3] = useState('1,000 ETB');
  const [ticketPrice, setTicketPrice] = useState('100.00');
  const [totalTickets, setTotalTickets] = useState('20');
  const [pickupLocation, setPickupLocation] = useState('');
  const [permitNumber, setPermitNumber] = useState('');
  const [permitAllowsOnline, setPermitAllowsOnline] = useState(false);
  const [salesDeadlineLocal, setSalesDeadlineLocal] = useState(defaultLocalDeadlineValue);
  const [accounts, setAccounts] = useState<AccountDraft[]>([
    {
      enabled: true,
      provider: 'CBE',
      accountNumber: '1000123456789',
      accountHolderName: 'Edil Raffle Escrow',
    },
    {
      enabled: true,
      provider: 'TELEBIRR',
      accountNumber: '0911223344',
      accountHolderName: 'Edil Raffle Escrow',
    },
    {
      enabled: false,
      provider: 'BOA',
      accountNumber: '200012345678',
      accountHolderName: 'Edil Raffle Escrow',
    },
  ]);

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyKey(key);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const msg = await fn();
      setStatusMsg(msg);
      await onRefreshAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleReviewDecision = (submissionId: string, decision: 'APPROVE' | 'REJECT') =>
    runAction(`sub:${submissionId}`, async () => {
      if (decision === 'APPROVE') {
        if (!bankConfirmedMap[submissionId]) {
          throw new Error('Confirm the money arrived in your bank account first.');
        }
        const res = await tgFetch<{ outcome: string; ticketNumber?: number }>(
          '/api/tg/admin/submissions/review',
          {
            method: 'POST',
            body: JSON.stringify({
              submissionId,
              decision: 'APPROVE',
              adminConfirmedBankArrival: true,
            }),
          },
        );
        return res.outcome === 'REFUND_QUEUED'
          ? 'Payment verified, ticket was unavailable, queued for refund.'
          : `Approved payment and assigned Ticket #${res.ticketNumber ?? ''}.`;
      }

      const reason = (rejectReasonMap[submissionId] ?? '').trim();
      if (reason.length < 3) {
        throw new Error('Enter a rejection reason (at least 3 characters).');
      }
      await tgFetch('/api/tg/admin/submissions/review', {
        method: 'POST',
        body: JSON.stringify({
          submissionId,
          decision: 'REJECT',
          rejectionReason: reason,
        }),
      });
      return 'Payment rejected and ticket released.';
    });

  const handleCreateRound = (e: React.FormEvent) => {
    e.preventDefault();
    void runAction('create-round', async () => {
      const enabledAccounts = accounts
        .filter((a) => a.enabled && a.accountNumber.trim() && a.accountHolderName.trim())
        .map((a) => ({
          provider: a.provider,
          accountNumber: a.accountNumber.trim(),
          accountHolderName: a.accountHolderName.trim(),
        }));
      if (enabledAccounts.length === 0) {
        throw new Error('Enable at least one payment account (CBE, TELEBIRR, or BOA).');
      }
      const parsedDate = new Date(salesDeadlineLocal);
      if (Number.isNaN(parsedDate.getTime()) || parsedDate.getTime() <= Date.now()) {
        throw new Error('Sales deadline must be a valid future date and time.');
      }

      const created = await tgFetch<{ roundId: string; seedHash: string }>(
        '/api/tg/admin/rounds',
        {
          method: 'POST',
          body: JSON.stringify({
            title: title.trim(),
            description: description.trim(),
            prizeType,
            prize1Description: prize1.trim(),
            prize2Description: prize2.trim(),
            prize3Description: prize3.trim(),
            ticketPrice: ticketPrice.trim(),
            totalTickets: Number.parseInt(totalTickets, 10),
            paymentAccounts: enabledAccounts,
            pickupLocation:
              prizeType === 'PHYSICAL_ITEM' ? pickupLocation.trim() : undefined,
            permitNumber: permitNumber.trim() || undefined,
            permitAllowsOnlineConfirmed: permitAllowsOnline,
            salesDeadlineIso: parsedDate.toISOString(),
          }),
        },
      );
      setTitle('');
      setDescription('');
      props.onSelectRoundForPlay(created.roundId);
      return `Round created. Seed commitment: ${created.seedHash.slice(0, 14)}...`;
    });
  };

  const handleMarkRefundPaid = (refundId: string) =>
    runAction(`refund:${refundId}`, async () => {
      const transferReference = (refundRefMap[refundId] ?? '').trim();
      if (transferReference.length < 3) {
        throw new Error('Enter bank transfer reference before marking refund as paid.');
      }
      await tgFetch('/api/tg/admin/refunds/mark-paid', {
        method: 'POST',
        body: JSON.stringify({ refundId, transferReference }),
      });
      return `Refund marked PAID (Ref: ${transferReference}).`;
    });

  const handleFulfillWinner = (
    winnerId: string,
    winnerPrizeType: 'CASH' | 'PHYSICAL_ITEM',
  ) =>
    runAction(`winner:${winnerId}`, async () => {
      const payload: Record<string, string> = { winnerId };
      if (winnerPrizeType === 'CASH') {
        const ref = (winnerRefMap[winnerId] ?? '').trim();
        if (ref.length < 3) {
          throw new Error('Enter bank transfer reference before fulfilling cash prize.');
        }
        payload.transferReference = ref;
      } else {
        const code = (winnerPickupMap[winnerId] ?? '').trim().toUpperCase();
        if (code.length !== 6) {
          throw new Error('Enter the 6-character pickup code presented by the winner.');
        }
        payload.pickupCode = code;
      }
      const taxVal = (winnerTaxMap[winnerId] ?? '').trim();
      if (taxVal) {
        payload.taxWithheldAmount = taxVal;
      }
      await tgFetch('/api/tg/admin/winners/fulfill', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      return 'Winner prize fulfilled and recorded in audit log.';
    });

  const handleSaveCorrection = (winnerId: string) =>
    runAction(`corr:${winnerId}`, async () => {
      await tgFetch('/api/tg/admin/winners/correct-payout', {
        method: 'POST',
        body: JSON.stringify({
          winnerId,
          payoutDetails: {
            provider: corrProvider,
            accountNumber: corrAcct.trim(),
            accountHolderName: corrHolder.trim(),
          },
          correctionReason: corrReason.trim(),
        }),
      });
      setCorrectingWinnerId(null);
      setCorrAcct('');
      setCorrHolder('');
      setCorrReason('');
      return 'Winner payout account updated via audited admin action.';
    });

  const pendingCount = overview?.pendingSubmissions.length ?? 0;
  const openRefundCount =
    overview?.refunds.filter((r) => r.status !== 'PAID').length ?? 0;
  const pendingWinnerCount =
    overview?.winners.filter((w) => w.claimStatus !== 'FULFILLED').length ?? 0;

  return (
    <div className="space-y-6">
      {/* Sub-navigation bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              { id: 'reviews', label: `${t.adminPendingReviews} (${pendingCount})` },
              { id: 'rounds', label: `${t.adminCreateRound} & Rounds (${rounds.length})` },
              { id: 'refunds', label: `${t.adminRefunds} (${openRefundCount})` },
              { id: 'winners', label: `${t.adminPrizes} (${pendingWinnerCount})` },
              { id: 'audit', label: `${t.adminTaxConfig} & ${t.adminAuditLog}` },
              { id: 'launch', label: 'Go-Live Checklist' },
            ] as Array<{ id: AdminTab; label: string }>
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`min-h-[44px] px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold border transition-colors whitespace-nowrap ${
                tab === item.id
                  ? 'bg-slate-900 border-slate-900 text-white'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          disabled={busyKey === 'tick'}
          onClick={() =>
            runAction('tick', async () => {
              const res = await tgFetch<{
                cleanup: { releasedTotal: number };
                deadlines: unknown[];
                draws: unknown[];
                outbox: { sent: number; failed: number };
              }>('/api/tg/admin/run-tick', { method: 'POST', body: '{}' });
              return `Tick finished: released ${res.cleanup.releasedTotal} locks, processed ${res.deadlines.length} deadlines, ${res.draws.length} draws, sent ${res.outbox.sent} messages.`;
            })
          }
          className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-300 bg-white text-xs sm:text-sm font-semibold text-slate-800 inline-flex items-center gap-2 hover:bg-slate-50 disabled:opacity-40"
        >
          <RefreshCw className={`w-4 h-4 ${busyKey === 'tick' ? 'animate-spin' : ''}`} />
          {t.runJobsBtn}
        </button>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {statusMsg && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}

      {/* 1. PENDING PAYMENT REVIEWS */}
      {tab === 'reviews' && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
          <h2 className="text-lg font-bold text-slate-900">{t.adminPendingReviews}</h2>
          {!overview || overview.pendingSubmissions.length === 0 ? (
            <p className="text-sm text-slate-500">
              No payments waiting for manual review.
            </p>
          ) : (
            <div className="space-y-4">
              {overview.pendingSubmissions.map((sub) => {
                const confirmed = Boolean(bankConfirmedMap[sub.id]);
                const busy = busyKey === `sub:${sub.id}`;
                return (
                  <div
                    key={sub.id}
                    className="rounded-xl border border-slate-200 p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-sm font-bold text-slate-900">
                          {sub.roundTitle ?? 'Round'} · {sub.provider} · Ref{' '}
                          <span className="font-mono">{sub.referenceId}</span>
                        </div>
                        <div className="text-xs text-slate-600 font-mono tabular-nums mt-0.5">
                          Expected: {sub.exactAmount ?? '?'} ETB · Payer:{' '}
                          {sub.payerName ?? '—'} ({sub.payerPhone ?? 'no phone'})
                        </div>
                      </div>
                      {sub.screenshotFileId && (
                        <div className="text-xs font-mono text-slate-500 truncate max-w-xs">
                          Screenshot ID: {sub.screenshotFileId}
                        </div>
                      )}
                    </div>

                    <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-sm text-slate-900 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(e) =>
                          setBankConfirmedMap((prev) => ({
                            ...prev,
                            [sub.id]: e.target.checked,
                          }))
                        }
                        className="w-5 h-5 accent-emerald-700"
                      />
                      <span className="font-medium">{t.approveConfirmCheck}</span>
                    </label>

                    <div className="flex flex-col sm:flex-row gap-2">
                      <button
                        type="button"
                        disabled={!confirmed || busy}
                        onClick={() => handleReviewDecision(sub.id, 'APPROVE')}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 disabled:opacity-40 inline-flex items-center justify-center gap-1.5"
                      >
                        <ShieldCheck className="w-4 h-4" />
                        {t.approveBtn}
                      </button>

                      <div className="flex-1 flex gap-2">
                        <input
                          type="text"
                          value={rejectReasonMap[sub.id] ?? ''}
                          onChange={(e) =>
                            setRejectReasonMap((prev) => ({
                              ...prev,
                              [sub.id]: e.target.value,
                            }))
                          }
                          placeholder="Rejection reason (e.g. transfer not received)"
                          className="flex-1 min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleReviewDecision(sub.id, 'REJECT')}
                          className="min-h-[44px] px-4 py-2 rounded-xl border border-rose-300 bg-rose-50 text-rose-800 text-sm font-semibold hover:bg-rose-100 disabled:opacity-40 inline-flex items-center gap-1.5"
                        >
                          <XCircle className="w-4 h-4" />
                          {t.rejectBtn}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 2. ROUNDS LIST & CREATE NEW ROUND */}
      {tab === 'rounds' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <section className="lg:col-span-7 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <h2 className="text-lg font-bold text-slate-900 inline-flex items-center gap-2">
              <Plus className="w-5 h-5 text-emerald-700" />
              {t.adminCreateRound}
            </h2>
            <form onSubmit={handleCreateRound} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Round Title
                  </label>
                  <input
                    type="text"
                    required
                    minLength={3}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Weekend Cash Raffle #1"
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Prize Type
                  </label>
                  <select
                    value={prizeType}
                    onChange={(e) =>
                      setPrizeType(e.target.value as 'CASH' | 'PHYSICAL_ITEM')
                    }
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm bg-white"
                  >
                    <option value="CASH">CASH</option>
                    <option value="PHYSICAL_ITEM">PHYSICAL_ITEM</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Description & Rules
                </label>
                <textarea
                  required
                  minLength={5}
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Direct bank transfer raffle with provably fair drand draw."
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {t.prize1}
                  </label>
                  <input
                    type="text"
                    required
                    value={prize1}
                    onChange={(e) => setPrize1(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {t.prize2}
                  </label>
                  <input
                    type="text"
                    required
                    value={prize2}
                    onChange={(e) => setPrize2(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {t.prize3}
                  </label>
                  <input
                    type="text"
                    required
                    value={prize3}
                    onChange={(e) => setPrize3(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Ticket Price (ETB)
                  </label>
                  <input
                    type="text"
                    required
                    value={ticketPrice}
                    onChange={(e) => setTicketPrice(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Total Tickets (10–500)
                  </label>
                  <input
                    type="number"
                    min={10}
                    max={500}
                    required
                    value={totalTickets}
                    onChange={(e) => setTotalTickets(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Sales Deadline
                  </label>
                  <input
                    type="datetime-local"
                    required
                    value={salesDeadlineLocal}
                    onChange={(e) => setSalesDeadlineLocal(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                  />
                </div>
              </div>

              {prizeType === 'PHYSICAL_ITEM' && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {t.pickupLocation}
                  </label>
                  <input
                    type="text"
                    required
                    value={pickupLocation}
                    onChange={(e) => setPickupLocation(e.target.value)}
                    placeholder="Bole Medhanialem Office, Addis Ababa"
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </div>
              )}

              <div className="rounded-xl border border-slate-200 p-3 space-y-2">
                <div className="text-xs font-semibold text-slate-700">
                  Receiving Bank & Mobile Money Accounts (encrypted at rest)
                </div>
                {accounts.map((acc, idx) => (
                  <div
                    key={acc.provider}
                    className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center"
                  >
                    <label className="sm:col-span-3 flex items-center gap-2 text-xs font-semibold text-slate-800 min-h-[40px]">
                      <input
                        type="checkbox"
                        checked={acc.enabled}
                        onChange={(e) =>
                          setAccounts((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, enabled: e.target.checked } : item,
                            ),
                          )
                        }
                        className="w-4 h-4 accent-emerald-700"
                      />
                      <span>{acc.provider}</span>
                    </label>
                    <input
                      type="text"
                      disabled={!acc.enabled}
                      value={acc.accountNumber}
                      onChange={(e) =>
                        setAccounts((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? { ...item, accountNumber: e.target.value }
                              : item,
                          ),
                        )
                      }
                      placeholder="Account / Phone"
                      className="sm:col-span-4 min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono disabled:opacity-50"
                    />
                    <input
                      type="text"
                      disabled={!acc.enabled}
                      value={acc.accountHolderName}
                      onChange={(e) =>
                        setAccounts((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? { ...item, accountHolderName: e.target.value }
                              : item,
                          ),
                        )
                      }
                      placeholder="Account Holder Name"
                      className="sm:col-span-5 min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs disabled:opacity-50"
                    />
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Ethiopian Lottery Service Permit{' '}
                    {overview?.config.liveMode ? '(Required in LIVE_MODE)' : '(Optional in Test)'}
                  </label>
                  <input
                    type="text"
                    required={Boolean(overview?.config.liveMode)}
                    value={permitNumber}
                    onChange={(e) => setPermitNumber(e.target.value)}
                    placeholder="ELS-2026-..."
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                  />
                </div>
                <label className="flex items-center gap-2.5 min-h-[44px] text-xs text-slate-700 pt-4 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={permitAllowsOnline}
                    onChange={(e) => setPermitAllowsOnline(e.target.checked)}
                    className="w-4 h-4 accent-emerald-700"
                  />
                  <span>I confirm permit allows online Telegram sales</span>
                </label>
              </div>

              <button
                type="submit"
                disabled={busyKey === 'create-round'}
                className="min-h-[48px] px-5 py-2.5 rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 disabled:opacity-40"
              >
                {busyKey === 'create-round' ? t.loading : t.adminCreateRound}
              </button>
            </form>
          </section>

          <section className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <h2 className="text-lg font-bold text-slate-900">Manage Existing Rounds</h2>
            {rounds.length === 0 ? (
              <p className="text-sm text-slate-500">No rounds created yet.</p>
            ) : (
              <div className="space-y-3">
                {rounds.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-xl border border-slate-200 p-4 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-slate-900">{r.title}</span>
                      <span className="font-mono text-xs text-slate-600">{r.status}</span>
                    </div>
                    <div className="text-xs text-slate-500 font-mono tabular-nums">
                      {r.ticketPrice} ETB · {r.totalTickets} tickets ·{' '}
                      {r.permitNumber ?? 'Test Round'}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {r.status === 'OPEN' && (
                        <button
                          type="button"
                          disabled={busyKey === `cancel:${r.id}`}
                          onClick={() =>
                            runAction(`cancel:${r.id}`, async () => {
                              const res = await tgFetch<{ createdRefunds: number }>(
                                `/api/tg/admin/rounds/${r.id}/cancel`,
                                {
                                  method: 'POST',
                                  body: JSON.stringify({
                                    reason: 'ADMIN_CANCELLED_ROUND',
                                  }),
                                },
                              );
                              return `Round cancelled; ${res.createdRefunds} refunds queued.`;
                            })
                          }
                          className="min-h-[40px] px-3 py-1.5 rounded-lg border border-rose-300 bg-rose-50 text-rose-800 text-xs font-semibold hover:bg-rose-100"
                        >
                          {t.cancelRoundBtn}
                        </button>
                      )}
                      {r.status === 'CLOSED' && (
                        <button
                          type="button"
                          disabled={busyKey === `draw:${r.id}`}
                          onClick={() =>
                            runAction(`draw:${r.id}`, async () => {
                              const res = await tgFetch<{
                                winners?: Array<{ rank: number; ticketNumber: number }>;
                              }>(`/api/tg/admin/rounds/${r.id}/draw`, {
                                method: 'POST',
                                body: '{}',
                              });
                              return res.winners
                                ? `Draw complete: ${res.winners
                                    .map((w) => `#${w.rank} Ticket ${w.ticketNumber}`)
                                    .join(', ')}`
                                : 'Draw executed.';
                            })
                          }
                          className="min-h-[40px] px-3 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1 hover:bg-emerald-800"
                        >
                          <Play className="w-3.5 h-3.5" />
                          {t.runDrawBtn}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* 3. REFUNDS QUEUE */}
      {tab === 'refunds' && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
          <h2 className="text-lg font-bold text-slate-900">{t.adminRefunds}</h2>
          {!overview || overview.refunds.length === 0 ? (
            <p className="text-sm text-slate-500">No refund records.</p>
          ) : (
            <div className="space-y-3">
              {overview.refunds.map((rf) => (
                <div
                  key={rf.id}
                  className="rounded-xl border border-slate-200 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm font-bold text-slate-900">
                      {rf.roundTitle} ·{' '}
                      <span className="font-mono tabular-nums">{rf.amount} ETB</span>
                    </div>
                    <span className="font-mono text-xs text-slate-600">{rf.status}</span>
                  </div>
                  <div className="text-xs text-slate-600">Reason: {rf.reason}</div>
                  {rf.payoutDetails ? (
                    <div className="rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-xs font-mono">
                      Pay to: {rf.payoutDetails.provider} · {rf.payoutDetails.accountNumber} ·{' '}
                      {rf.payoutDetails.accountHolderName}
                    </div>
                  ) : (
                    <div className="text-xs text-amber-800">
                      Player has not submitted refund payout account yet (you can still mark paid if refunded directly).
                    </div>
                  )}

                  {rf.status === 'PAID' ? (
                    <div className="text-xs font-mono text-emerald-800">
                      Paid · Transfer Ref: {rf.transferReference}
                    </div>
                  ) : (
                    <div className="flex flex-col sm:flex-row gap-2 pt-1">
                      <input
                        type="text"
                        value={refundRefMap[rf.id] ?? ''}
                        onChange={(e) =>
                          setRefundRefMap((prev) => ({
                            ...prev,
                            [rf.id]: e.target.value,
                          }))
                        }
                        placeholder="Bank transfer reference ID"
                        className="flex-1 min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                      />
                      <button
                        type="button"
                        disabled={busyKey === `refund:${rf.id}`}
                        onClick={() => handleMarkRefundPaid(rf.id)}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-40"
                      >
                        {t.markPaidBtn}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 4. WINNER CLAIMS & FULFILLMENT */}
      {tab === 'winners' && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
          <h2 className="text-lg font-bold text-slate-900">{t.adminPrizes}</h2>
          {!overview || overview.winners.length === 0 ? (
            <p className="text-sm text-slate-500">No winners drawn yet.</p>
          ) : (
            <div className="space-y-4">
              {overview.winners.map((w) => (
                <div
                  key={w.id}
                  className="rounded-xl border border-slate-200 p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm font-bold text-slate-900">
                      {w.roundTitle} · Rank #{w.rank} · {w.prizeType}
                    </div>
                    <span className="font-mono text-xs text-slate-600">
                      {w.claimStatus}
                    </span>
                  </div>

                  {w.payoutDetails ? (
                    <div className="rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-xs font-mono">
                      Locked Payout: {w.payoutDetails.provider} ·{' '}
                      {w.payoutDetails.accountNumber} · {w.payoutDetails.accountHolderName}
                    </div>
                  ) : w.prizeType === 'CASH' ? (
                    <div className="text-xs text-slate-500">
                      Awaiting winner payout account submission.
                    </div>
                  ) : (
                    <div className="text-xs text-slate-600 font-mono">
                      Physical pickup · Failed pickup attempts: {w.pickupCodeAttempts}/5
                    </div>
                  )}

                  {w.claimStatus === 'FULFILLED' ? (
                    <div className="text-xs font-mono text-emerald-800">
                      Fulfilled · Ref: {w.transferReference} · Tax Withheld:{' '}
                      {w.taxWithheldAmount} ETB
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        {w.prizeType === 'CASH' ? (
                          <input
                            type="text"
                            value={winnerRefMap[w.id] ?? ''}
                            onChange={(e) =>
                              setWinnerRefMap((prev) => ({
                                ...prev,
                                [w.id]: e.target.value,
                              }))
                            }
                            placeholder="Bank transfer reference"
                            className="min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                          />
                        ) : (
                          <input
                            type="text"
                            maxLength={6}
                            value={winnerPickupMap[w.id] ?? ''}
                            onChange={(e) =>
                              setWinnerPickupMap((prev) => ({
                                ...prev,
                                [w.id]: e.target.value.toUpperCase(),
                              }))
                            }
                            placeholder="6-char pickup code"
                            className="min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono uppercase"
                          />
                        )}
                        <input
                          type="text"
                          value={winnerTaxMap[w.id] ?? ''}
                          onChange={(e) =>
                            setWinnerTaxMap((prev) => ({
                              ...prev,
                              [w.id]: e.target.value,
                            }))
                          }
                          placeholder={`Tax withheld ETB (default ${overview.config.taxRatePercent}%)`}
                          className="min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                        />
                        <button
                          type="button"
                          disabled={
                            busyKey === `winner:${w.id}` ||
                            (w.prizeType === 'CASH' && w.claimStatus !== 'SUBMITTED')
                          }
                          onClick={() => handleFulfillWinner(w.id, w.prizeType)}
                          className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 disabled:opacity-40"
                        >
                          {t.fulfillBtn}
                        </button>
                      </div>

                      {w.prizeType === 'CASH' && (
                        <div>
                          <button
                            type="button"
                            onClick={() =>
                              setCorrectingWinnerId(
                                correctingWinnerId === w.id ? null : w.id,
                              )
                            }
                            className="text-xs font-medium text-slate-600 underline hover:text-slate-900"
                          >
                            Audited Payout Correction
                          </button>
                          {correctingWinnerId === w.id && (
                            <div className="mt-2 rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                <select
                                  value={corrProvider}
                                  onChange={(e) =>
                                    setCorrProvider(e.target.value as ProviderCode)
                                  }
                                  className="min-h-[40px] rounded-lg border border-slate-300 px-2 text-xs bg-white"
                                >
                                  <option value="CBE">CBE</option>
                                  <option value="TELEBIRR">TELEBIRR</option>
                                  <option value="BOA">BOA</option>
                                </select>
                                <input
                                  type="text"
                                  value={corrAcct}
                                  onChange={(e) => setCorrAcct(e.target.value)}
                                  placeholder="Corrected Account"
                                  className="min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono bg-white"
                                />
                                <input
                                  type="text"
                                  value={corrHolder}
                                  onChange={(e) => setCorrHolder(e.target.value)}
                                  placeholder="Corrected Holder Name"
                                  className="min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs bg-white"
                                />
                              </div>
                              <div className="flex gap-2">
                                <input
                                  type="text"
                                  value={corrReason}
                                  onChange={(e) => setCorrReason(e.target.value)}
                                  placeholder="Audit reason (min 5 chars)"
                                  className="flex-1 min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs bg-white"
                                />
                                <button
                                  type="button"
                                  disabled={
                                    busyKey === `corr:${w.id}` ||
                                    corrReason.trim().length < 5 ||
                                    !corrAcct.trim()
                                  }
                                  onClick={() => handleSaveCorrection(w.id)}
                                  className="min-h-[40px] px-3 rounded-lg bg-slate-900 text-white text-xs font-semibold disabled:opacity-40"
                                >
                                  Save Correction
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 5. TAX CONFIG & AUDIT LOG */}
      {tab === 'audit' && (
        <div className="space-y-6">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <h2 className="text-lg font-bold text-slate-900">{t.adminTaxConfig}</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Withholding Tax Rate (%)
                </label>
                <input
                  type="text"
                  value={taxRate}
                  onChange={(e) => setTaxRate(e.target.value)}
                  className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Advisor / Policy Note
                </label>
                <input
                  type="text"
                  value={taxNotes}
                  onChange={(e) => setTaxNotes(e.target.value)}
                  className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
                />
              </div>
              <button
                type="button"
                disabled={busyKey === 'tax'}
                onClick={() =>
                  runAction('tax', async () => {
                    await tgFetch('/api/tg/admin/config', {
                      method: 'POST',
                      body: JSON.stringify({
                        taxRatePercent: taxRate.trim(),
                        taxNotes: taxNotes.trim(),
                      }),
                    });
                    return `Tax setting saved (${taxRate.trim()}%).`;
                  })
                }
                className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-40"
              >
                Save Tax Setting
              </button>
            </div>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <h2 className="text-lg font-bold text-slate-900 inline-flex items-center gap-2">
              <ClipboardList className="w-5 h-5 text-slate-700" />
              {t.adminAuditLog}
            </h2>
            {!overview || overview.auditLogs.length === 0 ? (
              <p className="text-sm text-slate-500">No audit entries yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2 pr-4 font-medium">Time (UTC)</th>
                      <th className="py-2 pr-4 font-medium">Actor</th>
                      <th className="py-2 pr-4 font-medium">Action</th>
                      <th className="py-2 pr-4 font-medium">Target</th>
                      <th className="py-2 font-medium">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                    {overview.auditLogs.map((log) => (
                      <tr key={log.id} className="align-top">
                        <td className="py-2.5 pr-4 whitespace-nowrap text-slate-600">
                          {new Date(log.createdAt).toISOString().replace('T', ' ').slice(0, 19)}
                        </td>
                        <td className="py-2.5 pr-4 whitespace-nowrap text-slate-800">
                          {log.actor}
                        </td>
                        <td className="py-2.5 pr-4 whitespace-nowrap font-semibold text-slate-900">
                          {log.action}
                        </td>
                        <td className="py-2.5 pr-4 whitespace-nowrap text-slate-500">
                          {log.target.slice(0, 12)}
                        </td>
                        <td className="py-2.5 text-slate-600 break-all">
                          {log.metadata ? JSON.stringify(log.metadata) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* 6. GO-LIVE CHECKLIST & SERVER READINESS */}
      {tab === 'launch' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <section className="lg:col-span-6 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-lg font-bold text-slate-900">
                Server & Secret Readiness
              </h2>
              <button
                type="button"
                disabled={loadingReadiness}
                onClick={() => void loadReadiness()}
                className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 hover:bg-slate-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loadingReadiness ? 'animate-spin' : ''}`}
                />
                Refresh
              </button>
            </div>

            {!readiness ? (
              <p className="text-sm text-slate-500">{t.loading}</p>
            ) : (
              <div className="space-y-3">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs font-mono tabular-nums flex items-center justify-between">
                  <span>Environment Mode</span>
                  <span className="font-bold text-slate-900">
                    {readiness.liveMode ? 'LIVE_MODE=true' : 'TEST MODE (LIVE_MODE=false)'}
                  </span>
                </div>

                <div className="divide-y divide-slate-100 text-sm">
                  {(
                    [
                      ['Cloud SQL PostgreSQL Connected', readiness.dbOk],
                      ['TELEGRAM_BOT_TOKEN Set', readiness.checks.hasTelegramBotToken],
                      ['ADMIN_TELEGRAM_ID Numeric Set', readiness.checks.hasAdminTelegramId],
                      ['TELEGRAM_WEBHOOK_SECRET Set', readiness.checks.hasWebhookSecret],
                      ['CRON_SECRET Set', readiness.checks.hasCronSecret],
                      ['ENCRYPTION_KEY Set', readiness.checks.hasEncryptionKey],
                      ['APP_URL Set', readiness.checks.hasAppUrl],
                      [
                        'TELEGRAM_CHANNEL_ID Set (Optional)',
                        readiness.checks.hasChannelId,
                      ],
                    ] as Array<[string, boolean]>
                  ).map(([label, ok]) => (
                    <div
                      key={label}
                      className="py-2.5 flex items-center justify-between gap-3"
                    >
                      <span className="text-slate-700 text-xs sm:text-sm">{label}</span>
                      <span
                        className={`font-mono text-xs font-semibold ${
                          ok ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {ok ? 'READY' : 'NOT SET'}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="rounded-xl border border-slate-200 p-3 text-xs text-slate-600 font-mono tabular-nums space-y-1">
                  <div>Tax Rate: {readiness.taxRatePercent}%</div>
                  <div>
                    Outbox Queue: {readiness.pendingOutboxCount} pending ·{' '}
                    {readiness.failingOutboxCount} retrying (&gt;=3 attempts)
                  </div>
                </div>
              </div>
            )}
          </section>

          <section className="lg:col-span-6 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-slate-900">
                Founder Go-Live Checklist
              </h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                Complete every legal, tax, and operations item below before setting{' '}
                <code className="font-mono">LIVE_MODE=&quot;true&quot;</code> in your
                hosting environment.
              </p>
            </div>

            <div className="space-y-2.5">
              {FOUNDER_CHECKLIST_ITEMS.map((item) => {
                const checked = Boolean(founderChecks[item.id]);
                return (
                  <label
                    key={item.id}
                    className="flex items-start gap-3 rounded-xl border border-slate-200 p-3 cursor-pointer hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const next = {
                          ...founderChecks,
                          [item.id]: e.target.checked,
                        };
                        setFounderChecks(next);
                        try {
                          window.localStorage.setItem(
                            'edil_launch_checklist_v1',
                            JSON.stringify(next),
                          );
                        } catch {
                          // Ignore storage restrictions
                        }
                      }}
                      className="w-5 h-5 mt-0.5 accent-emerald-700 shrink-0"
                    />
                    <span className="text-sm text-slate-800 leading-snug">
                      {item.label}
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
