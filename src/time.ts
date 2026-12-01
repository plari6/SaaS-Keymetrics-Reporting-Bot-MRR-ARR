// Reporting periods in the founder's timezone (DST-safe), without a date library.

export type PeriodKind = 'month' | 'week' | 'day' | 'mtd' | 'custom';

export interface Period {
  kind: PeriodKind;
  /** Stable id, e.g. "2026-11", "2026-W47", "2026-11-30", "mtd:2026-12-01". */
  key: string;
  label: string;
  /** Inclusive start, epoch ms. */
  start: number;
  /** Exclusive end, epoch ms. */
  end: number;
  tz: string;
}

const DAY_MS = 86_400_000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function assertTimeZone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`Unknown timezone "${tz}" (use an IANA name such as Europe/Berlin or America/New_York)`);
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function localParts(ms: number, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const part of partsFormatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour! % 24, minute: p.minute!, second: p.second! };
}

function offsetAt(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms of local midnight on y-m-d in tz (month is 1-12 and may overflow, e.g. 13 = next January). */
export function zonedMidnight(year: number, month: number, day: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day);
  let ms = guess - offsetAt(guess, tz);
  const corrected = guess - offsetAt(ms, tz);
  if (corrected !== ms) ms = corrected;
  return ms;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function ymd(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function monthPeriod(year: number, month: number, tz: string): Period {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((((month - 1) % 12) + 12) % 12) + 1;
  return {
    kind: 'month',
    key: `${y}-${pad(m)}`,
    label: `${MONTHS[m - 1]} ${y}`,
    start: zonedMidnight(y, m, 1, tz),
    end: zonedMidnight(y, m + 1, 1, tz),
    tz,
  };
}

/** ISO week number of a calendar date. */
function isoWeek(y: number, m: number, d: number): { year: number; week: number } {
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  return { year: date.getUTCFullYear(), week: Math.ceil(((date.getTime() - yearStart) / DAY_MS + 1) / 7) };
}

function parseDate(s: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!match) throw new Error(`Invalid date "${s}" (expected YYYY-MM-DD)`);
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

/**
 * Resolve a period spec:
 *   month (last complete month) | YYYY-MM | mtd | week (last complete Mon-Sun week) | day / yesterday | today
 *   YYYY-MM-DD..YYYY-MM-DD (custom range, end date inclusive)
 */
export function resolvePeriod(spec: string, now: number, tz: string): Period {
  const s = (spec || 'month').trim().toLowerCase();
  const today = localParts(now, tz);

  if (s === 'month' || s === 'last-month') return monthPeriod(today.year, today.month - 1, tz);
  if (s === 'this-month' || s === 'mtd') {
    const start = zonedMidnight(today.year, today.month, 1, tz);
    const end = zonedMidnight(today.year, today.month, today.day + 1, tz);
    const key = `${today.year}-${pad(today.month)}-${pad(today.day)}`;
    return { kind: 'mtd', key: `mtd:${key}`, label: `${MONTHS[today.month - 1]} ${today.year} (to ${today.day} ${MONTHS[today.month - 1]!.slice(0, 3)})`, start, end, tz };
  }
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(s);
  if (monthMatch) {
    const m = Number(monthMatch[2]);
    if (m < 1 || m > 12) throw new Error(`Invalid month "${spec}"`);
    return monthPeriod(Number(monthMatch[1]), m, tz);
  }
  if (s === 'week' || s === 'last-week') {
    const dow = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay() || 7;
    const startDay = today.day - (dow - 1) - 7;
    const start = zonedMidnight(today.year, today.month, startDay, tz);
    const end = zonedMidnight(today.year, today.month, startDay + 7, tz);
    const sp = localParts(start, tz);
    const w = isoWeek(sp.year, sp.month, sp.day);
    return { kind: 'week', key: `${w.year}-W${pad(w.week)}`, label: `Week ${w.week}, ${w.year} (${ymd(start, tz)} to ${ymd(end - 1, tz)})`, start, end, tz };
  }
  if (s === 'day' || s === 'yesterday' || s === 'today') {
    const offset = s === 'today' ? 0 : -1;
    const start = zonedMidnight(today.year, today.month, today.day + offset, tz);
    const end = zonedMidnight(today.year, today.month, today.day + offset + 1, tz);
    const key = ymd(start, tz);
    return { kind: 'day', key, label: key, start, end, tz };
  }
  const range = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (range) {
    const a = parseDate(range[1]!);
    const b = parseDate(range[2]!);
    const start = zonedMidnight(a.y, a.m, a.d, tz);
    const end = zonedMidnight(b.y, b.m, b.d + 1, tz);
    if (end <= start) throw new Error(`Period "${spec}" ends before it starts`);
    return { kind: 'custom', key: `${range[1]}..${range[2]}`, label: `${range[1]} to ${range[2]}`, start, end, tz };
  }
  throw new Error(`Unknown period "${spec}". Use month, YYYY-MM, mtd, week, day or YYYY-MM-DD..YYYY-MM-DD`);
}

/** The n months ending with the month that contains `ms` (oldest first). */
export function trailingMonths(ms: number, n: number, tz: string): Period[] {
  const p = localParts(ms, tz);
  const out: Period[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(monthPeriod(p.year, p.month - i, tz));
  return out;
}

/** Same-length period immediately before `p` (previous month for a month). */
export function previousPeriod(p: Period): Period {
  if (p.kind === 'month') {
    const lp = localParts(p.start, p.tz);
    return monthPeriod(lp.year, lp.month - 1, p.tz);
  }
  // Step back whole local days so a DST change between the two periods doesn't shift the boundary.
  const days = Math.round((p.end - p.start) / DAY_MS);
  const lp = localParts(p.start, p.tz);
  const start = zonedMidnight(lp.year, lp.month, lp.day - days, p.tz);
  return { ...p, kind: p.kind === 'mtd' ? 'custom' : p.kind, key: `prev:${p.key}`, label: `previous ${p.label}`, start, end: p.start };
}
