import { describe, it, expect, vi, afterEach } from 'vitest';
import { formatDate, formatDateTime, formatRelative, nameInitial } from '@/utils/format';

// The formatters follow the browser's language, so exact output needs a fixed one.
function pinLocale(locale: string) {
  const { DateTimeFormat, RelativeTimeFormat } = Intl;
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(
    ((_locale: unknown, options?: Intl.DateTimeFormatOptions) => new DateTimeFormat(locale, options)) as never,
  );
  vi.spyOn(Intl, 'RelativeTimeFormat').mockImplementation(
    ((_locale: unknown, options?: Intl.RelativeTimeFormatOptions) => new RelativeTimeFormat(locale, options)) as never,
  );
}

describe('formatDate', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('formats a valid ISO date string with its day, month and year', () => {
    pinLocale('en-US');
    // Midday local time, so that the day doesn't depend on where the test runs.
    expect(formatDate(new Date(2026, 3, 5, 12).toISOString())).toBe('Apr 5, 2026');
  });

  it('follows the locale', () => {
    pinLocale('de-DE');
    expect(formatDate(new Date(2026, 3, 5, 12))).toBe('5. Apr. 2026');
  });

  it('returns empty string for null', () => {
    expect(formatDate(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(formatDate(undefined)).toBe('');
  });

  it('returns empty string for invalid date', () => {
    expect(formatDate('not-a-date')).toBe('');
    expect(formatDate('abc123')).toBe('');
  });

  it('formats a Date object', () => {
    pinLocale('en-US');
    expect(formatDate(new Date(2025, 11, 25, 12))).toBe('Dec 25, 2025');
  });
});

// formatDateTime is exported but not imported in production code
describe('formatDateTime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('includes time in output', () => {
    pinLocale('en-US');
    const result = formatDateTime(new Date(2026, 3, 5, 14, 30));
    expect(result).toMatch(/^Apr 5, 2026.*2:30\sPM$/);
  });

  it('returns empty string for null', () => {
    expect(formatDateTime(null)).toBe('');
  });

  it('returns empty string for invalid date', () => {
    expect(formatDateTime('garbage')).toBe('');
  });
});

describe('formatRelative', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Offsets from a fixed "now" at midday, so calendar days don't depend on where this runs.
  const NOW = new Date(2026, 3, 15, 12).getTime();
  const ago = (ms: number) => new Date(NOW - ms);
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it.each([
    [0, 'just now'],
    [30 * SECOND, 'just now'],
    [44 * SECOND, 'just now'],
    [-30 * SECOND, 'just now'],
    [45 * SECOND, '1 minute ago'],
    [5 * MINUTE, '5 minutes ago'],
    [-5 * MINUTE, 'in 5 minutes'],
    [3 * HOUR, '3 hours ago'],
    [-3 * HOUR, 'in 3 hours'],
    [DAY, 'yesterday'],
    [-DAY, 'tomorrow'],
    [3 * DAY, '3 days ago'],
  ])('%i ms ago reads "%s"', (offset, expected) => {
    pinLocale('en-US');
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    expect(formatRelative(ago(offset))).toBe(expected);
  });

  it('says "just now" in any locale, as Intl has no such wording for seconds', () => {
    pinLocale('de-DE');
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    expect(formatRelative(ago(30 * SECOND))).toBe('just now');
    expect(formatRelative(ago(5 * MINUTE))).toBe('vor 5 Minuten');
  });

  it('uses hours rather than "yesterday" within the same calendar day', () => {
    const now = new Date(2026, 3, 5, 23, 30);
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const earlierToday = new Date(2026, 3, 5, 0, 30);
    const expected = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-23, 'hour');
    expect(formatRelative(earlierToday)).toBe(expected);
  });

  it('falls back to formatDate for old dates', () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 3, 5, 12).getTime());
    pinLocale('en-US');
    // 60 days ago — well beyond the 30 day threshold
    expect(formatRelative(new Date(2026, 1, 4, 12))).toBe('Feb 4, 2026');
  });

  it('returns empty string for null', () => {
    expect(formatRelative(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(formatRelative(undefined)).toBe('');
  });
});

describe('nameInitial', () => {
  it('takes the first whole character', () => {
    expect(nameInitial('alice')).toBe('A');
    expect(nameInitial('\u{1D400}lice')).toBe('\u{1D400}');
    expect(nameInitial('\u{1F468}\u200D\u{1F4BB} dev')).toBe('\u{1F468}\u200D\u{1F4BB}');
  });

  it('uses the fallback for an empty name', () => {
    expect(nameInitial('')).toBe('U');
    expect(nameInitial('   ')).toBe('U');
    expect(nameInitial(null)).toBe('U');
  });
});
