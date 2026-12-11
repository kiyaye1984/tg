import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CreditCard,
  Globe,
  Shield,
  ShieldCheck,
  Ticket,
  Trophy,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { AdminView } from './components/AdminView.tsx';
import {
  PaymentStatusView,
  RafflePlayView,
  WinsAndRefundsView,
} from './components/PlayerViews.tsx';
import { VerifyDrawView } from './components/VerifyDrawView.tsx';
import { TRANSLATIONS, type Locale } from './i18n/translations.ts';
import {
  getOrCreateTabTesterId,
  getSavedPreviewMeta,
  hasTelegramClientContext,
  isTelegramBrowserWithoutInitData,
  rotateTabTesterId,
  savePreviewMeta,
  setPreviewInitData,
  tgFetch,
} from './lib/miniAppClient.ts';
import type {
  ActiveReservation,
  ActivityReservation,
  ActivitySubmission,
  AdminOverviewData,
  GridTicket,
  MyRefundItem,
  MyWinItem,
  RoundDetail,
  RoundSummary,
  SessionUser,
} from './types/raffle.ts';

type MainView = 'raffles' | 'payments' | 'verify' | 'wins' | 'admin';

export default function App() {
  const [locale, setLocale] = useState<Locale>('en');
  const [view, setView] = useState<MainView>('raffles');
  const [liveMode, setLiveMode] = useState(false);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [testerNameInput, setTesterNameInput] = useState('');

  const [rounds, setRounds] = useState<RoundSummary[]>([]);
  const [selectedRoundId, setSelectedRoundId] = useState('');
  const [roundDetail, setRoundDetail] = useState<RoundDetail | null>(null);
  const [tickets, setTickets] = useState<GridTicket[]>([]);
  const [activeReservation, setActiveReservation] = useState<ActiveReservation | null>(
    null,
  );
  const [activityReservations, setActivityReservations] = useState<
    ActivityReservation[]
  >([]);
  const [activitySubmissions, setActivitySubmissions] = useState<
    ActivitySubmission[]
  >([]);
  const [wins, setWins] = useState<MyWinItem[]>([]);
  const [refunds, setRefunds] = useState<MyRefundItem[]>([]);
  const [adminOverview, setAdminOverview] = useState<AdminOverviewData | null>(null);

  const t = TRANSLATIONS[locale];
  const insideTelegram = hasTelegramClientContext();
  const insideTelegramNoInitData = isTelegramBrowserWithoutInitData();

  const loadRoundDetail = useCallback(async (roundId: string) => {
    if (!roundId) return;
    const data = await tgFetch<{ round: RoundDetail; tickets: GridTicket[] }>(
      `/api/tg/rounds/${roundId}`,
    );
    setRoundDetail(data.round);
    setTickets(data.tickets);
  }, []);

  const loadAllData = useCallback(
    async (sessionUser: SessionUser, preferredRoundId?: string) => {
      const [roundsRes, activityRes, winsRes, refundsRes] = await Promise.all([
        tgFetch<{ rounds: RoundSummary[] }>('/api/tg/rounds'),
        tgFetch<{
          reservations: ActivityReservation[];
          submissions: ActivitySubmission[];
        }>('/api/tg/my-activity'),
        tgFetch<{ wins: MyWinItem[] }>('/api/tg/my-wins'),
        tgFetch<{ refunds: MyRefundItem[] }>('/api/tg/my-refunds'),
      ]);

      setRounds(roundsRes.rounds);
      setActivityReservations(activityRes.reservations);
      setActivitySubmissions(activityRes.submissions);
      setWins(winsRes.wins);
      setRefunds(refundsRes.refunds);

      // Keep active reservation synchronized with server state
      const nowMs = Date.now();
      const firstActive = activityRes.reservations.find(
        (r) => r.state === 'ACTIVE' && new Date(r.expiresAt).getTime() > nowMs,
      );
      if (firstActive) {
        setActiveReservation({
          reservationId: firstActive.id,
          roundId: firstActive.roundId,
          ticketId: firstActive.ticketId,
          ticketNumber: firstActive.ticketNumber,
          exactAmount: firstActive.exactAmount,
          expiresAt: firstActive.expiresAt,
          paymentAccounts: firstActive.paymentAccounts,
        });
      } else {
        setActiveReservation(null);
      }

      if (sessionUser.isAdmin) {
        const overview = await tgFetch<AdminOverviewData>('/api/tg/admin/overview');
        setAdminOverview(overview);
      } else {
        setAdminOverview(null);
      }

      const targetId =
        preferredRoundId && roundsRes.rounds.some((r) => r.id === preferredRoundId)
          ? preferredRoundId
          : roundsRes.rounds.find((r) => r.status === 'OPEN')?.id ??
            roundsRes.rounds[0]?.id ??
            '';

      setSelectedRoundId(targetId);
      if (targetId) {
        await loadRoundDetail(targetId);
      } else {
        setRoundDetail(null);
        setTickets([]);
      }
    },
    [loadRoundDetail],
  );

  const authenticateSession = useCallback(
    async (
      previewRole?: 'player' | 'admin',
      options?: { newTester?: boolean; displayName?: string },
    ) => {
      setBootError(null);
      setBooting(true);
      try {
        if (previewRole) {
          const testerId = options?.newTester
            ? rotateTabTesterId()
            : getOrCreateTabTesterId();
          const chosenName =
            options?.displayName !== undefined
              ? options.displayName
              : testerNameInput.trim() || undefined;
          const preview = await tgFetch<{ initData: string }>('/api/dev/test-session', {
            method: 'POST',
            body: JSON.stringify({
              role: previewRole,
              testerId,
              displayName: previewRole === 'player' ? chosenName : undefined,
            }),
          });
          setPreviewInitData(preview.initData);
          savePreviewMeta({ role: previewRole, displayName: chosenName });
        }
        const me = await tgFetch<SessionUser>('/api/tg/me');
        setLiveMode(me.liveMode);
        setUser(me);
        setView(me.isAdmin && previewRole === 'admin' ? 'admin' : 'raffles');
        await loadAllData(me);
      } catch (err) {
        setBootError(err instanceof Error ? err.message : 'Unable to start session');
      } finally {
        setBooting(false);
      }
    },
    [loadAllData, testerNameInput],
  );

  // Initial health & Telegram auth check (automatic inside Telegram; per-tab restore in Test preview)
  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const healthRes = await fetch('/api/health');
        const health = (await healthRes.json()) as { liveMode?: boolean };
        if (!cancelled) {
          setLiveMode(Boolean(health.liveMode));
        }
        if (hasTelegramClientContext()) {
          await authenticateSession();
        } else if (!health.liveMode) {
          const saved = getSavedPreviewMeta();
          if (saved) {
            await authenticateSession(saved.role, { displayName: saved.displayName });
          }
        }
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : 'Startup check failed');
        }
      } finally {
        if (!cancelled) {
          setBooting(false);
        }
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [authenticateSession]);

  // Refresh ticket grid every 4 seconds while visible (every 2s while CLOSED live draw is counting down)
  const prevRoundStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user || !selectedRoundId) return;

    const currentStatus = roundDetail?.id === selectedRoundId ? roundDetail.status : null;
    if (prevRoundStatusRef.current === 'CLOSED' && currentStatus === 'DRAWN') {
      void loadAllData(user, selectedRoundId).catch(() => {});
    }
    prevRoundStatusRef.current = currentStatus;

    const pollMs = currentStatus === 'CLOSED' ? 2000 : 4000;

    const tickRefresh = () => {
      if (document.visibilityState === 'visible') {
        void loadRoundDetail(selectedRoundId).catch(() => {});
      }
    };

    const interval = window.setInterval(tickRefresh, pollMs);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadRoundDetail(selectedRoundId).catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [user, selectedRoundId, roundDetail?.id, roundDetail?.status, loadRoundDetail, loadAllData]);

  const handleSelectRound = async (roundId: string) => {
    setSelectedRoundId(roundId);
    await loadRoundDetail(roundId).catch(() => {});
  };

  const handleRefreshAll = async () => {
    if (!user) return;
    await loadAllData(user, selectedRoundId);
  };

  const navItems: Array<{ id: MainView; label: string; icon: typeof Ticket }> = [
    { id: 'raffles', label: t.navRaffles, icon: Ticket },
    { id: 'payments', label: t.navPayments, icon: CreditCard },
    { id: 'verify', label: t.navVerify, icon: ShieldCheck },
    { id: 'wins', label: t.navWins, icon: Trophy },
    ...(user?.isAdmin
      ? [{ id: 'admin' as const, label: t.navAdmin, icon: Shield }]
      : []),
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Compact Sticky Header & Test Mode Banner */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200">
        {!liveMode && (
          <div className="bg-amber-100 border-b border-amber-300 px-3 py-1 text-center text-[11px] font-semibold text-amber-950 truncate">
            {t.testBanner}
          </div>
        )}
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          {/* Zone 1: Brand */}
          <div className="flex items-center gap-2 shrink-0 whitespace-nowrap">
            <Ticket className="w-5 h-5 text-emerald-700" />
            <span className="font-bold text-base tracking-tight text-slate-900">
              {t.brand}
            </span>
          </div>

          {/* Zone 2: Desktop Navigation */}
          {user && (
            <nav className="hidden md:flex items-center gap-1" aria-label="Primary">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = view === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setView(item.id)}
                    className={`min-h-[40px] px-3 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-colors ${
                      active
                        ? 'bg-emerald-700 text-white'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          )}

          {/* Zone 3: Active Identity, Language & Test Preview Role Switch */}
          <div className="flex items-center gap-2 shrink-0 whitespace-nowrap">
            {user && (
              <span className="inline-flex items-center gap-1 text-xs text-slate-600 font-medium mr-1 max-w-[130px] sm:max-w-[200px] truncate">
                <span className="truncate">
                  {user.firstName ?? (user.username ? `@${user.username}` : 'User')}
                </span>
                <span>·</span>
                <span className="font-mono tabular-nums shrink-0">
                  {user.isAdmin ? 'Admin' : `#${user.telegramId.slice(-4)}`}
                </span>
              </span>
            )}

            <button
              type="button"
              onClick={() => setLocale((prev) => (prev === 'en' ? 'am' : 'en'))}
              className="min-h-[38px] px-2.5 py-1 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1"
              aria-label="Switch language"
            >
              <Globe className="w-3.5 h-3.5" />
              <span>{locale === 'en' ? 'አማ' : 'EN'}</span>
            </button>

            {user && !insideTelegram && !liveMode && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setTesterNameInput('');
                    void authenticateSession('player', {
                      newTester: true,
                      displayName: '',
                    });
                  }}
                  className="min-h-[38px] px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1"
                  title="Switch to a brand-new independent test player account"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{t.newTesterBtn}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    authenticateSession(user.isAdmin ? 'player' : 'admin')
                  }
                  className="min-h-[38px] px-2.5 py-1 rounded-lg border border-slate-300 bg-slate-100 text-xs font-semibold text-slate-800 hover:bg-slate-200 inline-flex items-center gap-1"
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>{user.isAdmin ? t.switchToPlayer : t.switchToAdmin}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-6 pb-24 md:pb-8">
        {bootError && (
          <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
            {bootError}
          </div>
        )}

        {booting && !user ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-600">
            {t.loading}
          </div>
        ) : !user ? (
          <section className="max-w-lg mx-auto rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 space-y-5">
            <div className="space-y-2">
              <h1 className="text-xl font-bold tracking-tight text-slate-900">
                {t.previewTitle}
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                {t.previewBody}
              </p>
            </div>
            {insideTelegramNoInitData && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 leading-relaxed">
                {t.telegramLinkHint}
              </div>
            )}
            {!liveMode ? (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    {t.testerNameLabel}
                  </label>
                  <input
                    type="text"
                    maxLength={32}
                    value={testerNameInput}
                    onChange={(e) => setTesterNameInput(e.target.value)}
                    placeholder={t.testerNamePlaceholder}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm focus-visible:outline-2 focus-visible:outline-emerald-600"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => authenticateSession('player')}
                    className="min-h-[48px] px-4 py-3 rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 transition-colors"
                  >
                    {t.previewAsPlayer}
                  </button>
                  <button
                    type="button"
                    onClick={() => authenticateSession('admin')}
                    className="min-h-[48px] px-4 py-3 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 transition-colors"
                  >
                    {t.previewAsAdmin}
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
                Live Mode is active. Please open this Mini App inside Telegram to verify
                your account automatically.
              </div>
            )}
          </section>
        ) : (
          <>
            {view === 'raffles' && (
              <RafflePlayView
                locale={locale}
                user={user}
                rounds={rounds}
                selectedRoundId={selectedRoundId}
                onSelectRound={handleSelectRound}
                roundDetail={roundDetail}
                tickets={tickets}
                activeReservation={activeReservation}
                onReservationCreated={(res) => {
                  setActiveReservation(res);
                  void loadAllData(user, res.roundId);
                }}
                onPaymentSubmitted={() => {
                  void loadAllData(user, selectedRoundId);
                }}
                onRefreshRound={handleRefreshAll}
                onNavigateToWins={() => setView('wins')}
                onNavigateToVerify={() => setView('verify')}
              />
            )}

            {view === 'payments' && (
              <PaymentStatusView
                locale={locale}
                reservations={activityReservations}
                submissions={activitySubmissions}
                onResumeReservation={(res) => {
                  setActiveReservation(res);
                  setSelectedRoundId(res.roundId);
                  setView('raffles');
                  void loadRoundDetail(res.roundId);
                }}
              />
            )}

            {view === 'verify' && (
              <VerifyDrawView
                locale={locale}
                rounds={rounds}
                selectedRoundId={selectedRoundId}
                onSelectRound={handleSelectRound}
              />
            )}

            {view === 'wins' && (
              <WinsAndRefundsView
                locale={locale}
                wins={wins}
                refunds={refunds}
                onUpdated={handleRefreshAll}
              />
            )}

            {view === 'admin' && user.isAdmin && (
              <AdminView
                locale={locale}
                overview={adminOverview}
                rounds={rounds}
                onRefreshAll={handleRefreshAll}
                onSelectRoundForPlay={(roundId) => {
                  setSelectedRoundId(roundId);
                  setView('raffles');
                }}
              />
            )}
          </>
        )}
      </main>

      {/* Mobile Bottom Thumb-Zone Navigation */}
      {user && (
        <nav
          className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white border-t border-slate-200 flex items-stretch justify-around px-1"
          aria-label="Mobile navigation"
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setView(item.id)}
                className={`flex-1 min-h-[54px] py-1.5 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors ${
                  active ? 'text-emerald-700 font-semibold' : 'text-slate-500'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span className="truncate max-w-full px-1">{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
