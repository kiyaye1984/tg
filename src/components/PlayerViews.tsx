import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Phone,
  ShieldCheck,
  Sparkles,
  Trophy,
} from 'lucide-react';
import { TRANSLATIONS, type Locale } from '../i18n/translations.ts';
import { requestOptionalTelegramContact, tgFetch } from '../lib/miniAppClient.ts';
import type {
  ActiveReservation,
  ActivityReservation,
  ActivitySubmission,
  MyRefundItem,
  MyWinItem,
  ProviderCode,
  RoundDetail,
  RoundSummary,
  SessionUser,
} from '../types/raffle.ts';
import { TicketGrid } from './TicketGrid.tsx';

function formatMoney(val: string): string {
  return `${Number.parseFloat(val).toFixed(2)} ETB`;
}

export function RafflePlayView(props: {
  locale: Locale;
  user: SessionUser;
  rounds: RoundSummary[];
  selectedRoundId: string;
  onSelectRound: (roundId: string) => void;
  roundDetail: RoundDetail | null;
  tickets: Array<{
    id: string;
    ticketNumber: number;
    status: 'AVAILABLE' | 'LOCKED' | 'PENDING_REVIEW' | 'SOLD';
    isYours: boolean;
    anonymousOwnerId: string | null;
    lockedUntil: string | null;
    paidAt: string | null;
  }>;
  activeReservation: ActiveReservation | null;
  onReservationCreated: (res: ActiveReservation) => void;
  onPaymentSubmitted: (msg: string) => void;
  onRefreshRound: () => Promise<void>;
  onNavigateToWins: () => void;
  onNavigateToVerify: () => void;
}) {
  const { locale, user, rounds, selectedRoundId, onSelectRound, roundDetail, tickets } =
    props;
  const t = TRANSLATIONS[locale];

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (roundDetail?.status !== 'CLOSED') return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [roundDetail?.status, roundDetail?.id]);

  const [is18, setIs18] = useState(false);
  const [acceptsRules, setAcceptsRules] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [reservingNumber, setReservingNumber] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Payment submission form state
  const [provider, setProvider] = useState<ProviderCode>('CBE');
  const [referenceId, setReferenceId] = useState('');
  const [payerName, setPayerName] = useState(user.firstName ?? '');
  const [payerPhone, setPayerPhone] = useState('');
  const [screenshotFileId, setScreenshotFileId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<string | null>(null);

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard blocked in some webviews
    }
  };

  const handleAcceptRules = async () => {
    if (!roundDetail) return;
    setErrorMsg(null);
    setAccepting(true);
    try {
      await tgFetch(`/api/tg/rounds/${roundDetail.id}/accept-rules`, {
        method: 'POST',
        body: JSON.stringify({ is18OrOlder: true, acceptsRules: true }),
      });
      await props.onRefreshRound();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save rules');
    } finally {
      setAccepting(false);
    }
  };

  const handleReserveTicket = async (ticketNumber: number) => {
    if (!roundDetail) return;
    setErrorMsg(null);
    setSubmitStatus(null);
    setReservingNumber(ticketNumber);
    try {
      const created = await tgFetch<ActiveReservation>(
        `/api/tg/rounds/${roundDetail.id}/reserve`,
        {
          method: 'POST',
          body: JSON.stringify({ ticketNumber }),
        },
      );
      if (created.paymentAccounts[0]) {
        setProvider(created.paymentAccounts[0].provider);
      }
      props.onReservationCreated(created);
      await props.onRefreshRound();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not reserve ticket');
    } finally {
      setReservingNumber(null);
    }
  };

  const handleSubmitPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!props.activeReservation) return;
    setErrorMsg(null);
    setSubmitStatus(null);
    setSubmitting(true);
    try {
      const result = await tgFetch<{
        outcome: string;
        ticketNumber?: number;
        reason?: string;
      }>('/api/tg/payments/submit', {
        method: 'POST',
        body: JSON.stringify({
          reservationId: props.activeReservation.reservationId,
          provider,
          referenceId,
          payerName: payerName.trim() || undefined,
          payerPhone: payerPhone.trim() || undefined,
          screenshotFileId: screenshotFileId.trim() || undefined,
        }),
      });
      setReferenceId('');
      setScreenshotFileId('');
      const msg =
        result.outcome === 'AUTO_APPROVED'
          ? `Approved! Ticket #${result.ticketNumber ?? ''} is now yours.`
          : result.outcome === 'PENDING_REVIEW'
            ? 'Submitted for admin review. Your ticket hold does not expire during review.'
            : `Outcome: ${result.outcome}${result.reason ? ` — ${result.reason}` : ''}`;
      setSubmitStatus(msg);
      props.onPaymentSubmitted(msg);
      await props.onRefreshRound();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Submission failed');
    } finally {
      setSubmitting(false);
    }
  };

  if (rounds.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-600">
        {t.noRounds}
      </div>
    );
  }

  const canReserve =
    Boolean(roundDetail) &&
    roundDetail!.status === 'OPEN' &&
    roundDetail!.viewerAcceptedRules &&
    !user.isAdmin;

  return (
    <div className="space-y-6">
      {/* Round Selector Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-slate-500 mr-1">
          {t.roundSelect}
        </span>
        {rounds.map((r) => {
          const active = r.id === selectedRoundId;
          return (
            <button
              key={r.id}
              type="button"
              onClick={() => onSelectRound(r.id)}
              className={`min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium border transition-colors whitespace-nowrap ${
                active
                  ? 'bg-emerald-700 border-emerald-700 text-white'
                  : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300'
              }`}
            >
              {r.title} · {r.status}
            </button>
          );
        })}
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          {errorMsg}
        </div>
      )}

      {submitStatus && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          {submitStatus}
        </div>
      )}

      {roundDetail && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Main Left Column: Round Info + Ticket Grid */}
          <div className="lg:col-span-8 space-y-6">
            <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
              <div className="space-y-1.5">
                <div className="text-xs text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>{roundDetail.status}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {roundDetail.permitNumber
                      ? `${t.permitLabel}: ${roundDetail.permitNumber}`
                      : t.testRoundLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {t.deadlineLabel}: {roundDetail.salesDeadlineEat}
                  </span>
                </div>
                <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">
                  {roundDetail.title}
                </h2>
                <p className="text-sm text-slate-600 leading-relaxed">
                  {roundDetail.description}
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 text-sm">
                <div>
                  <div className="text-xs text-slate-500">{t.ticketPriceLabel}</div>
                  <div className="font-mono tabular-nums font-semibold text-slate-900">
                    {formatMoney(roundDetail.ticketPrice)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">{t.prize1}</div>
                  <div className="font-semibold text-slate-900">
                    {roundDetail.prize1Description}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">{t.prize2}</div>
                  <div className="font-semibold text-slate-900">
                    {roundDetail.prize2Description}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">{t.prize3}</div>
                  <div className="font-semibold text-slate-900">
                    {roundDetail.prize3Description}
                  </div>
                </div>
              </div>

              {roundDetail.pickupLocation && (
                <div className="text-xs text-slate-500 pt-1">
                  {t.pickupLocation}: {roundDetail.pickupLocation}
                </div>
              )}

              {/* Live Ticket Sell-Out Progress Bar */}
              <div className="pt-2 space-y-1.5">
                <div className="flex items-center justify-between text-xs font-medium text-slate-600">
                  <span>{t.soldProgressLabel}</span>
                  <span className="font-mono tabular-nums font-semibold text-slate-900">
                    {roundDetail.soldCount} / {roundDetail.totalTickets}
                  </span>
                </div>
                <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-emerald-600 transition-all duration-300"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round(
                          (roundDetail.soldCount / Math.max(1, roundDetail.totalTickets)) *
                            100,
                        ),
                      )}%`,
                    }}
                  />
                </div>
              </div>
            </section>

            {/* Live Automatic Draw Stage when Sold Out (CLOSED) */}
            {roundDetail.status === 'CLOSED' && (() => {
              const targetMs = roundDetail.drawTargetAt
                ? new Date(roundDetail.drawTargetAt).getTime()
                : 0;
              const remainingSec = targetMs
                ? Math.max(0, Math.ceil((targetMs - nowMs) / 1000))
                : 0;
              return (
                <section className="rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 sm:p-6 space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2 text-amber-950">
                      <Sparkles className="w-5 h-5 text-amber-700 shrink-0" />
                      <h3 className="text-base sm:text-lg font-bold tracking-tight">
                        {t.liveDrawPendingTitle}
                      </h3>
                    </div>
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-amber-900 text-white text-xs font-mono tabular-nums font-semibold">
                      {remainingSec > 0 ? (
                        `${t.liveDrawCountdownLabel} ${remainingSec}s`
                      ) : (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>LIVE</span>
                        </>
                      )}
                    </span>
                  </div>
                  <p className="text-sm text-amber-900">
                    {remainingSec > 0
                      ? `Ticket list is cryptographically locked. Public drand round #${roundDetail.drandRound ?? '—'} publishes in ${remainingSec}s and announces winners automatically.`
                      : t.liveDrawDrawingNow}
                  </p>
                  {roundDetail.listHash && (
                    <div className="text-[11px] font-mono text-amber-900/80 break-all">
                      List Hash: {roundDetail.listHash}
                    </div>
                  )}
                </section>
              );
            })()}

            {/* Live Public Winners Podium when DRAWN */}
            {roundDetail.status === 'DRAWN' && roundDetail.winners.length > 0 && (
              <section className="rounded-2xl border-2 border-emerald-400 bg-emerald-50/70 p-5 sm:p-6 space-y-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2 text-emerald-950">
                    <Trophy className="w-5 h-5 text-emerald-700 shrink-0" />
                    <h3 className="text-base sm:text-lg font-bold tracking-tight">
                      {t.liveDrawResultsTitle}
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={props.onNavigateToVerify}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-emerald-300 bg-white text-xs font-semibold text-emerald-900 inline-flex items-center gap-1.5 hover:bg-emerald-50"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>{t.verifyFairDrawBtn}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {roundDetail.winners.map((w) => {
                    const prizeText =
                      w.rank === 1
                        ? roundDetail.prize1Description
                        : w.rank === 2
                          ? roundDetail.prize2Description
                          : roundDetail.prize3Description;
                    const rankTitle =
                      w.rank === 1 ? t.prize1 : w.rank === 2 ? t.prize2 : t.prize3;
                    return (
                      <div
                        key={w.rank}
                        className={`rounded-xl border p-4 space-y-1.5 ${
                          w.isYou
                            ? 'border-emerald-600 bg-white ring-2 ring-emerald-500/30'
                            : 'border-emerald-200 bg-white'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold uppercase tracking-wide text-emerald-800">
                            {rankTitle}
                          </span>
                          {w.isYou && (
                            <span className="px-2 py-0.5 rounded bg-emerald-700 text-white text-[10px] font-bold">
                              {t.youWonBadge}
                            </span>
                          )}
                        </div>
                        <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
                          {t.ticketNumberShort} #{w.ticketNumber}
                        </div>
                        <div className="text-sm font-semibold text-emerald-900">
                          {prizeText}
                        </div>
                        <div className="text-xs text-slate-600 truncate">
                          {w.isYou ? 'You' : w.winnerDisplayName} ·{' '}
                          <span className="font-mono">{w.anonymousOwnerId}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {roundDetail.winners.some((w) => w.isYou) && (
                  <button
                    type="button"
                    onClick={props.onNavigateToWins}
                    className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 transition-colors"
                  >
                    {t.goToMyWinsBtn}
                  </button>
                )}
              </section>
            )}

            {/* 18+ and Round Rules Acceptance Gate */}
            {user.isAdmin ? (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                {t.adminCannotBuy}
              </div>
            ) : (
              !roundDetail.viewerAcceptedRules &&
              roundDetail.status === 'OPEN' && (
                <section className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
                  <div className="space-y-1">
                    <h3 className="text-base font-semibold text-slate-900">
                      {t.rulesGateTitle}
                    </h3>
                    <p className="text-sm text-slate-600">{t.rulesGateDesc}</p>
                  </div>
                  <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-sm text-slate-800">
                    <input
                      type="checkbox"
                      checked={is18}
                      onChange={(e) => setIs18(e.target.checked)}
                      className="w-5 h-5 accent-emerald-700 rounded"
                    />
                    <span>{t.confirm18}</span>
                  </label>
                  <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-sm text-slate-800">
                    <input
                      type="checkbox"
                      checked={acceptsRules}
                      onChange={(e) => setAcceptsRules(e.target.checked)}
                      className="w-5 h-5 accent-emerald-700 rounded"
                    />
                    <span>{t.confirmRules}</span>
                  </label>
                  <button
                    type="button"
                    disabled={!is18 || !acceptsRules || accepting}
                    onClick={handleAcceptRules}
                    className="min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-700 text-white text-sm font-semibold disabled:opacity-40 hover:bg-emerald-800 transition-colors"
                  >
                    {accepting ? t.loading : t.acceptContinue}
                  </button>
                </section>
              )
            )}

            {/* Ticket Grid */}
            <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
              <TicketGrid
                tickets={tickets}
                locale={locale}
                canReserve={canReserve}
                reservingTicketNumber={reservingNumber}
                onSelectTicket={handleReserveTicket}
              />
            </section>
          </div>

          {/* Right Column: Active Reservation & Payment Submission */}
          <aside className="lg:col-span-4 space-y-4">
            <section className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
              <h3 className="text-base font-semibold text-slate-900">
                {t.activeReservation}
              </h3>

              {!props.activeReservation ? (
                <p className="text-sm text-slate-500">
                  {canReserve
                    ? 'Tap any green Open ticket on the grid to lock it for 5 minutes and receive your exact transfer amount.'
                    : roundDetail.status !== 'OPEN'
                      ? `This round is ${roundDetail.status}.`
                      : user.isAdmin
                        ? t.adminCannotBuy
                        : 'Confirm age & round rules to pick a ticket.'}
                </p>
              ) : (
                <div className="space-y-4">
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2">
                    <div className="text-xs font-medium text-amber-900">
                      Ticket #{props.activeReservation.ticketNumber} · {t.exactAmountLabel}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono tabular-nums text-2xl font-bold text-slate-900">
                        {props.activeReservation.exactAmount} ETB
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopy('amount', props.activeReservation!.exactAmount)
                        }
                        className="min-h-[40px] px-3 py-1.5 rounded-lg border border-amber-400 bg-white text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 hover:bg-amber-100"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        {copiedKey === 'amount' ? t.copied : t.copyAmount}
                      </button>
                    </div>
                    <p className="text-xs text-amber-900 leading-relaxed">
                      {t.payExactWarning}
                    </p>
                  </div>

                  {/* Receiving Bank / Mobile Money Accounts */}
                  <div className="space-y-2">
                    {props.activeReservation.paymentAccounts.map((acc) => {
                      const acctVal = acc.accountNumber ?? acc.accountNumberMasked;
                      return (
                        <div
                          key={acc.provider}
                          className="rounded-xl border border-slate-200 p-3 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900">
                              {acc.provider} · {acc.accountHolderName}
                            </div>
                            <div className="font-mono tabular-nums text-sm text-slate-700 truncate">
                              {acctVal}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleCopy(acc.provider, acctVal)}
                            className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 inline-flex items-center gap-1 hover:bg-slate-50 shrink-0"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            {copiedKey === acc.provider ? t.copied : t.copyAccount}
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {/* Payment Proof Form */}
                  <form onSubmit={handleSubmitPayment} className="space-y-3 pt-2 border-t border-slate-100">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        {t.chooseProvider}
                      </label>
                      <div className="grid grid-cols-3 gap-2">
                        {props.activeReservation.paymentAccounts.map((acc) => (
                          <button
                            key={acc.provider}
                            type="button"
                            onClick={() => setProvider(acc.provider)}
                            className={`min-h-[44px] rounded-xl text-xs font-semibold border transition-colors ${
                              provider === acc.provider
                                ? 'bg-slate-900 border-slate-900 text-white'
                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            {acc.provider}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        {t.referenceIdLabel}
                      </label>
                      <input
                        type="text"
                        required
                        value={referenceId}
                        onChange={(e) => setReferenceId(e.target.value)}
                        placeholder="FT261211..."
                        className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono focus-visible:outline-2 focus-visible:outline-emerald-600"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        {t.payerNameLabel}
                      </label>
                      <input
                        type="text"
                        value={payerName}
                        onChange={(e) => setPayerName(e.target.value)}
                        placeholder="Abebe Bikila"
                        className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm focus-visible:outline-2 focus-visible:outline-emerald-600"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        {t.payerPhoneLabel}
                      </label>
                      <input
                        type="tel"
                        value={payerPhone}
                        onChange={(e) => setPayerPhone(e.target.value)}
                        placeholder="0911..."
                        className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono focus-visible:outline-2 focus-visible:outline-emerald-600"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        {t.screenshotLabel}
                      </label>
                      <input
                        type="text"
                        value={screenshotFileId}
                        onChange={(e) => setScreenshotFileId(e.target.value)}
                        placeholder="AgACAgQAAxk..."
                        className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono focus-visible:outline-2 focus-visible:outline-emerald-600"
                      />
                    </div>

                    <button
                      type="button"
                      onClick={async () => {
                        const shared = await requestOptionalTelegramContact();
                        if (shared) {
                          await tgFetch('/api/tg/profile/phone', {
                            method: 'POST',
                            body: JSON.stringify({ phoneNumber: shared }),
                          }).catch(() => {});
                        }
                      }}
                      className="w-full min-h-[44px] rounded-xl border border-slate-200 px-3 text-xs font-medium text-slate-700 inline-flex items-center justify-center gap-2 hover:bg-slate-50"
                    >
                      <Phone className="w-3.5 h-3.5" />
                      {t.sharePhoneOptional}
                    </button>

                    <button
                      type="submit"
                      disabled={submitting || !referenceId.trim()}
                      className="w-full min-h-[48px] rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 disabled:opacity-40 transition-colors"
                    >
                      {submitting ? t.submitting : t.submitPayment}
                    </button>
                  </form>
                </div>
              )}
            </section>
          </aside>
        </div>
      )}
    </div>
  );
}

export function PaymentStatusView(props: {
  locale: Locale;
  reservations: ActivityReservation[];
  submissions: ActivitySubmission[];
  onResumeReservation: (res: ActiveReservation) => void;
}) {
  const t = TRANSLATIONS[props.locale];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
        <h2 className="text-lg font-bold text-slate-900">
          {t.paymentStatusTitle}
        </h2>
        {props.reservations.length === 0 ? (
          <p className="text-sm text-slate-500">{t.noActivity}</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {props.reservations.map((r) => {
              const isActive =
                r.state === 'ACTIVE' && new Date(r.expiresAt).getTime() > Date.now();
              return (
                <div
                  key={r.id}
                  className="py-3.5 flex items-center justify-between gap-3"
                >
                  <div>
                    <div className="text-sm font-semibold text-slate-900">
                      {r.roundTitle} · Ticket #{r.ticketNumber}
                    </div>
                    <div className="text-xs text-slate-500 font-mono tabular-nums">
                      {r.exactAmount} ETB · {r.state}
                    </div>
                  </div>
                  {isActive && (
                    <button
                      type="button"
                      onClick={() =>
                        props.onResumeReservation({
                          reservationId: r.id,
                          roundId: r.roundId,
                          ticketId: r.ticketId,
                          ticketNumber: r.ticketNumber,
                          exactAmount: r.exactAmount,
                          expiresAt: r.expiresAt,
                          paymentAccounts: r.paymentAccounts,
                        })
                      }
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400"
                    >
                      Pay Now
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
        <h2 className="text-lg font-bold text-slate-900">Submitted Proofs</h2>
        {props.submissions.length === 0 ? (
          <p className="text-sm text-slate-500">{t.noActivity}</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {props.submissions.map((s) => (
              <div key={s.id} className="py-3.5 space-y-1">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-semibold text-slate-900">
                    {s.provider} · <span className="font-mono">{s.referenceId}</span>
                  </span>
                  <span className="font-mono text-xs text-slate-600">{s.state}</span>
                </div>
                {s.rejectionReason && (
                  <p className="text-xs text-rose-700">{s.rejectionReason}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function WinsAndRefundsView(props: {
  locale: Locale;
  wins: MyWinItem[];
  refunds: MyRefundItem[];
  onUpdated: () => Promise<void>;
}) {
  const t = TRANSLATIONS[props.locale];
  const [provider, setProvider] = useState<ProviderCode>('CBE');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountHolderName, setAccountHolderName] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const handleClaimWin = async (winnerId: string) => {
    setBusyId(winnerId);
    setMessage(null);
    try {
      await tgFetch(`/api/tg/winners/${winnerId}/claim`, {
        method: 'POST',
        body: JSON.stringify({ provider, accountNumber, accountHolderName }),
      });
      setAccountNumber('');
      setAccountHolderName('');
      setMessage('Payout details submitted and locked.');
      await props.onUpdated();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Claim failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleRefundPayout = async (refundId: string) => {
    setBusyId(refundId);
    setMessage(null);
    try {
      await tgFetch(`/api/tg/refunds/${refundId}/payout`, {
        method: 'POST',
        body: JSON.stringify({ provider, accountNumber, accountHolderName }),
      });
      setAccountNumber('');
      setAccountHolderName('');
      setMessage('Refund payout details submitted.');
      await props.onUpdated();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Refund submission failed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {message && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900">
          {message}
        </div>
      )}

      {/* Payout Account Form (shared cleanly for unclaimed wins / pending refunds) */}
      {(props.wins.some((w) => w.claimStatus === 'UNCLAIMED' && !w.pickupCode) ||
        props.refunds.some((rf) => rf.status === 'PENDING')) && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3 max-w-xl">
          <h3 className="text-sm font-semibold text-slate-900">
            Payout Account Details (Encrypted at Rest)
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as ProviderCode)}
              className="min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm bg-white"
            >
              <option value="CBE">CBE</option>
              <option value="TELEBIRR">TELEBIRR</option>
              <option value="BOA">BOA</option>
            </select>
            <input
              type="text"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              placeholder="Account / Phone"
              className="min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm font-mono"
            />
            <input
              type="text"
              value={accountHolderName}
              onChange={(e) => setAccountHolderName(e.target.value)}
              placeholder="Account Holder Name"
              className="min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm"
            />
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Trophy className="w-5 h-5 text-emerald-700" />
            <h2 className="text-lg font-bold text-slate-900">{t.winsTitle}</h2>
          </div>

          {props.wins.length === 0 ? (
            <p className="text-sm text-slate-500">{t.noWins}</p>
          ) : (
            <div className="space-y-3">
              {props.wins.map((w) => (
                <div
                  key={w.id}
                  className="rounded-xl border border-slate-200 p-4 space-y-2"
                >
                  <div className="flex items-center justify-between text-sm font-semibold text-slate-900">
                    <span>Rank #{w.rank}</span>
                    <span className="font-mono text-xs text-slate-600">
                      {w.claimStatus}
                    </span>
                  </div>
                  {w.pickupCode ? (
                    <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 flex items-center justify-between">
                      <span className="text-xs text-slate-600 inline-flex items-center gap-1.5">
                        <KeyRound className="w-4 h-4" />
                        {t.pickupCodeLabel}
                      </span>
                      <span className="font-mono text-lg font-bold tracking-widest text-slate-900">
                        {w.pickupCode}
                      </span>
                    </div>
                  ) : w.claimStatus === 'UNCLAIMED' ? (
                    <button
                      type="button"
                      disabled={
                        busyId === w.id ||
                        !accountNumber.trim() ||
                        !accountHolderName.trim()
                      }
                      onClick={() => handleClaimWin(w.id)}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-semibold disabled:opacity-40"
                    >
                      {t.claimPrize}
                    </button>
                  ) : (
                    <div className="text-xs text-slate-600 flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-emerald-700" />
                      <span>
                        {w.transferReference
                          ? `Paid · Ref: ${w.transferReference}`
                          : t.payoutLockedNote}
                      </span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-slate-700" />
            <h2 className="text-lg font-bold text-slate-900">{t.refundsTitle}</h2>
          </div>

          {props.refunds.length === 0 ? (
            <p className="text-sm text-slate-500">{t.noRefunds}</p>
          ) : (
            <div className="space-y-3">
              {props.refunds.map((rf) => (
                <div
                  key={rf.id}
                  className="rounded-xl border border-slate-200 p-4 space-y-2"
                >
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-mono tabular-nums font-semibold text-slate-900">
                      {formatMoney(rf.amount)}
                    </span>
                    <span className="font-mono text-xs text-slate-600">
                      {rf.status}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500">{rf.reason}</div>
                  {rf.status === 'PENDING' && (
                    <button
                      type="button"
                      disabled={
                        busyId === rf.id ||
                        !accountNumber.trim() ||
                        !accountHolderName.trim()
                      }
                      onClick={() => handleRefundPayout(rf.id)}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-semibold disabled:opacity-40"
                    >
                      {t.submitRefundPayout}
                    </button>
                  )}
                  {rf.transferReference && (
                    <div className="text-xs font-mono text-emerald-800">
                      Transfer Ref: {rf.transferReference}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
