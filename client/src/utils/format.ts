function toDate(value: string | Date | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

export function formatDate(value: string | Date | null | undefined): string {
  const date = toDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function formatDateTime(value: string | Date | null | undefined): string {
  const date = toDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function calendarDayDifference(date: Date, from: Date): number {
  // Date.UTC of the local calendar fields: unaffected by daylight saving changes.
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((day(date) - day(from)) / 86_400_000);
}

/**
 * Format a date as a short human-friendly relative string
 * (e.g. "just now", "2 hours ago", "yesterday", "3 days ago").
 * Falls back to `formatDate` for anything older than ~30 days.
 * Returns an empty string for null/undefined/invalid values.
 */
export function formatRelative(value: string | Date | null | undefined): string {
  const date = toDate(value);
  if (!date) return '';

  const now = Date.now();
  const diffMs = date.getTime() - now;
  const diffSec = Math.round(diffMs / 1000);
  const absSec = Math.abs(diffSec);

  // Checked before Intl: its output for a few seconds depends on the browser's
  // language, so it can't be recognised and replaced afterwards.
  if (absSec < 45) return 'just now';

  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 45) {
    return rtf.format(diffMin, 'minute');
  }

  const diffHour = Math.round(diffSec / 3600);
  if (Math.abs(diffHour) < 22) {
    return rtf.format(diffHour, 'hour');
  }

  // Whole calendar days, so "yesterday" is never today's date.
  const diffDay = calendarDayDifference(date, new Date(now));
  if (diffDay === 0) {
    return rtf.format(diffHour, 'hour');
  }
  if (Math.abs(diffDay) < 30) {
    return rtf.format(diffDay, 'day');
  }

  return formatDate(date);
}

/**
 * The first character of a name for an avatar, whole even when it is an emoji or a
 * supplementary-plane letter.
 */
export function nameInitial(name: string | null | undefined, fallback = 'U'): string {
  const text = name?.trim();
  if (!text) return fallback;
  const [first] = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text);
  return first.segment.toLocaleUpperCase();
}

/**
 * Format a word's attribute value for display.
 * Returns an empty string for a value that isn't set.
 */
export function formatAttributeValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}
