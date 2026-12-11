import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { TRANSLATIONS, type Locale } from '../i18n/translations.ts';
import { tgFetch, verifyDrawInBrowser } from '../lib/miniAppClient.ts';
import type { DrawVerificationData, RoundSummary } from '../types/raffle.ts';

export function VerifyDrawView(props: {
  locale: Locale;
  rounds: RoundSummary[];
  selectedRoundId: string;
  onSelectRound: (id: string) => void;
}) {
  const t = TRANSLATIONS[props.locale];
  const [data, setData] = useState<DrawVerificationData | null>(null);
  const [loading, setLoading] = useState(false);
  const [verifyMsg, setVerifyMsg] = useState<string | null>(null);
  const [verifyErr, setVerifyErr] = useState<string | null>(null);

  useEffect(() => {
    if (!props.selectedRoundId) return;
    setLoading(true);
    setVerifyMsg(null);
    setVerifyErr(null);
    tgFetch<DrawVerificationData>(
      `/api/tg/rounds/${props.selectedRoundId}/verify-draw`,
    )
      .then((res) => setData(res))
      .catch((err) =>
        setVerifyErr(err instanceof Error ? err.message : 'Unable to load proof'),
      )
      .finally(() => setLoading(false));
  }, [props.selectedRoundId]);

  const handleBrowserVerify = async () => {
    if (!data?.revealedSeed || !data.beaconValue || !data.listHash) return;
    setVerifyMsg(null);
    setVerifyErr(null);
    try {
      const res = await verifyDrawInBrowser({
        seedHex: data.revealedSeed,
        seedHash: data.seedHash,
        beaconRandomness: data.beaconValue,
        listHash: data.listHash,
        tickets: data.tickets,
        winners: data.winners,
      });
      setVerifyMsg(
        `${t.verifyPassed} (#${res.reproducedTickets.join(', #')})`,
      );
    } catch (err) {
      setVerifyErr(err instanceof Error ? err.message : 'Verification failed');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        {props.rounds.map((r) => (
          <button
            key={r.id}
            type="button"
            onClick={() => props.onSelectRound(r.id)}
            className={`min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium border ${
              r.id === props.selectedRoundId
                ? 'bg-emerald-700 border-emerald-700 text-white'
                : 'bg-white border-slate-200 text-slate-700'
            }`}
          >
            {r.title} · {r.status}
          </button>
        ))}
      </div>

      {loading && <div className="text-sm text-slate-500">{t.loading}</div>}
      {verifyErr && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          {verifyErr}
        </div>
      )}
      {verifyMsg && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0" />
          <span>{verifyMsg}</span>
        </div>
      )}

      {data && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <section className="lg:col-span-6 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-4">
            <h2 className="text-lg font-bold text-slate-900">{t.verifyTitle}</h2>
            <dl className="space-y-3 text-xs">
              <div>
                <dt className="text-slate-500">{t.seedHashLabel}</dt>
                <dd className="font-mono break-all text-slate-900 mt-0.5">
                  {data.seedHash}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">{t.listHashLabel}</dt>
                <dd className="font-mono break-all text-slate-900 mt-0.5">
                  {data.listHash ?? 'Committed on sell-out'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">{t.drandRoundLabel}</dt>
                <dd className="font-mono tabular-nums text-slate-900 mt-0.5">
                  {data.drandRound ?? 'Pending sell-out'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">{t.beaconValueLabel}</dt>
                <dd className="font-mono break-all text-slate-900 mt-0.5">
                  {data.beaconValue ?? 'Pending beacon'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">{t.revealedSeedLabel}</dt>
                <dd className="font-mono break-all text-slate-900 mt-0.5">
                  {data.revealedSeed ?? 'Hidden until DRAWN'}
                </dd>
              </div>
            </dl>

            {data.status === 'DRAWN' && data.revealedSeed && (
              <button
                type="button"
                onClick={handleBrowserVerify}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-emerald-700 text-white text-sm font-semibold hover:bg-emerald-800 transition-colors"
              >
                {t.runBrowserVerify}
              </button>
            )}

            {data.winners.length > 0 && (
              <div className="pt-3 border-t border-slate-100 space-y-1.5">
                <div className="text-xs font-semibold text-slate-700">Winners</div>
                {data.winners.map((w) => (
                  <div
                    key={w.rank}
                    className="text-sm font-mono tabular-nums text-slate-900"
                  >
                    Rank #{w.rank}: Ticket #{w.ticketNumber}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="lg:col-span-6 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 space-y-3">
            <h3 className="text-base font-semibold text-slate-900">
              Anonymous Committed Ticket List ({data.tickets.length})
            </h3>
            {data.tickets.length === 0 ? (
              <p className="text-sm text-slate-500">
                Published when the round sells out (CLOSED).
              </p>
            ) : (
              <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 text-xs font-mono tabular-nums">
                {data.tickets.map((tk) => (
                  <div
                    key={tk.ticketNumber}
                    className="py-2 flex items-center justify-between"
                  >
                    <span className="font-semibold text-slate-900">
                      Ticket #{tk.ticketNumber}
                    </span>
                    <span className="text-slate-500">{tk.anonymousOwnerId}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
