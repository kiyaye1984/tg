export const ADDIS_ABABA_TIMEZONE = 'Africa/Addis_Ababa';

export function nowUtc(): Date {
  return new Date();
}

export function addMinutesUtc(from: Date, minutes: number): Date {
  return new Date(from.getTime() + minutes * 60_000);
}

export function formatAddisAbabaTime(date: Date | string): string {
  const parsed = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat('en-ET', {
    timeZone: ADDIS_ABABA_TIMEZONE,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(parsed);
}
