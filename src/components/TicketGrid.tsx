import { useEffect, useState } from 'react';
import { Check, Clock, Eye, Lock, Star, Ticket } from 'lucide-react';
import { TRANSLATIONS, type Locale } from '../i18n/translations.ts';
import type { GridTicket } from '../types/raffle.ts';

interface TicketGridProps {
  tickets: GridTicket[];
  locale: Locale;
  canReserve: boolean;
  reservingTicketNumber: number | null;
  onSelectTicket: (ticketNumber: number) => void;
}

function formatCountdown(lockedUntilIso: string | null, nowMs: number): string {
  if (!lockedUntilIso) return '00:00';
  const diffSec = Math.max(
    0,
    Math.floor((new Date(lockedUntilIso).getTime() - nowMs) / 1000),
  );
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function TicketGrid({
  tickets,
  locale,
  canReserve,
  reservingTicketNumber,
  onSelectTicket,
}: TicketGridProps) {
  const t = TRANSLATIONS[locale];
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="space-y-4">
      {/* Legend with explicit icons and labels (never color alone) */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <Ticket className="w-3.5 h-3.5 text-emerald-700" />
          <span className="font-medium text-emerald-800">{t.legendAvailable}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-amber-700" />
          <span className="font-medium text-amber-800">{t.legendReserved}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Eye className="w-3.5 h-3.5 text-purple-700" />
          <span className="font-medium text-purple-800">{t.legendReview}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 text-slate-500" />
          <span className="font-medium text-slate-600">{t.legendSold}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Star className="w-3.5 h-3.5 text-blue-700" />
          <span className="font-medium text-blue-800">{t.legendYours}</span>
        </span>
        <span className="ml-auto text-slate-400">{t.autoRefreshNote}</span>
      </div>

      {/* Responsive ticket grid with >=48px touch targets */}
      <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-8 lg:grid-cols-10 gap-2">
        {tickets.map((ticket) => {
          const isReserving = reservingTicketNumber === ticket.ticketNumber;
          const isAvailable = ticket.status === 'AVAILABLE';
          const isReserved = ticket.status === 'LOCKED';
          const isReview = ticket.status === 'PENDING_REVIEW';
          const isSold = ticket.status === 'SOLD';

          let cardStyle =
            'bg-emerald-50 border-emerald-300 text-emerald-950 hover:bg-emerald-100 hover:border-emerald-400';
          let statusLabel: string = t.legendAvailable;
          let icon = <Ticket className="w-3.5 h-3.5 text-emerald-700 shrink-0" />;

          if (ticket.isYours) {
            cardStyle = 'bg-blue-50 border-blue-400 text-blue-950';
            statusLabel = isReserved
              ? formatCountdown(ticket.lockedUntil, nowMs)
              : isReview
                ? t.legendReview
                : t.legendYours;
            icon = <Star className="w-3.5 h-3.5 text-blue-700 shrink-0" />;
          } else if (isReserved) {
            cardStyle = 'bg-amber-50 border-amber-300 text-amber-950';
            statusLabel = formatCountdown(ticket.lockedUntil, nowMs);
            icon = <Clock className="w-3.5 h-3.5 text-amber-700 shrink-0" />;
          } else if (isReview) {
            cardStyle = 'bg-purple-50 border-purple-300 text-purple-950';
            statusLabel = t.legendReview;
            icon = <Eye className="w-3.5 h-3.5 text-purple-700 shrink-0" />;
          } else if (isSold) {
            cardStyle = 'bg-slate-100 border-slate-200 text-slate-500';
            statusLabel = t.legendSold;
            icon = <Check className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
          }

          const clickable = isAvailable && canReserve && !isReserving;

          return (
            <button
              key={ticket.id}
              type="button"
              disabled={!clickable}
              onClick={() => clickable && onSelectTicket(ticket.ticketNumber)}
              className={`min-h-[54px] rounded-xl border px-2 py-2 flex flex-col items-start justify-between text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 ${cardStyle} ${
                clickable ? 'cursor-pointer active:scale-[0.98]' : 'cursor-default'
              }`}
              aria-label={`Ticket ${ticket.ticketNumber} ${statusLabel}`}
            >
              <div className="w-full flex items-center justify-between gap-1">
                <span className="font-mono tabular-nums text-xs font-semibold">
                  #{ticket.ticketNumber}
                </span>
                {icon}
              </div>
              <span className="font-mono tabular-nums text-[11px] font-medium truncate w-full">
                {isReserving ? '...' : statusLabel}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
