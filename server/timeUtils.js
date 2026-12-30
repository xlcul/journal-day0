/**
 * Time-of-day period and journal date helpers.
 *
 * Windows:
 *   Morning   : 05:00 - 12:59
 *   Afternoon : 13:00 - 17:59
 *   Evening   : 18:00 - 04:59 (00:00 - 04:59 belongs to the previous calendar day's Evening)
 */

export const PERIODS = ['Morning', 'Afternoon', 'Evening'];

/**
 * Pad a number to 2 digits.
 * @param {number} n
 * @returns {string}
 */
export function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Format a Date object as local YYYY-MM-DD.
 * @param {Date} date
 * @returns {string}
 */
export function formatDateISO(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Format a Date object as local HH:MM (24h).
 * @param {Date} date
 * @returns {string}
 */
export function formatTimeHHMM(date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Determine the active period for a given Date.
 * @param {Date} [now]
 * @returns {'Morning' | 'Afternoon' | 'Evening'}
 */
export function getPeriodForTime(now = new Date()) {
  const hour = now.getHours();
  if (hour >= 5 && hour < 13) return 'Morning';
  if (hour >= 13 && hour < 18) return 'Afternoon';
  return 'Evening';
}

/**
 * Determine the effective journal date (YYYY-MM-DD) for a given Date.
 * Between 00:00 and 04:59, rolls back to the previous calendar day so late-night
 * entries remain attached to that evening's journal page.
 * @param {Date} [now]
 * @returns {string}
 */
export function getJournalDate(now = new Date()) {
  const d = new Date(now.getTime());
  if (d.getHours() < 5) {
    d.setDate(d.getDate() - 1);
  }
  return formatDateISO(d);
}

/**
 * Return both effective journal date, active period, and current HH:MM string.
 * @param {Date} [now]
 */
export function getCurrentContext(now = new Date()) {
  return {
    date: getJournalDate(now),
    period: getPeriodForTime(now),
    time: formatTimeHHMM(now),
  };
}

/**
 * Validate a YYYY-MM-DD date string.
 * @param {string} str
 * @returns {boolean}
 */
export function isValidDateISO(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/**
 * Sort sections into canonical Morning -> Afternoon -> Evening order.
 * @param {Array<{period: string, startedAt: string|null, content: string}>} sections
 */
export function sortSections(sections) {
  const order = new Map(PERIODS.map((p, i) => [p, i]));
  return [...sections].sort((a, b) => {
    const ai = order.has(a.period) ? order.get(a.period) : 99;
    const bi = order.has(b.period) ? order.get(b.period) : 99;
    return ai - bi;
  });
}

const MONTH_NAMES = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAY_NAMES = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

function addDaysLocal(baseDate, delta) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
  d.setDate(d.getDate() + delta);
  return d;
}

/**
 * Parse natural-language date queries like:
 *   "today", "yesterday", "2 days ago",
 *   "this week", "last week", "past week", "last 7 days",
 *   "this month", "last month", "this year", "last year",
 *   "december", "dec", "december 2025", "dec 29",
 *   "monday", "last friday"
 *
 * Returns a predicate `(isoDateStr) => boolean` or `null` if not a date query.
 */
export function parseDateQuery(rawQuery, now = new Date()) {
  const q = String(rawQuery || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q) return null;

  const todayISO = getJournalDate(now);
  const [ty, tm, td] = todayISO.split('-').map(Number);
  const today = new Date(ty, tm - 1, td);

  const inRange = (startDate, endDate) => {
    const startISO = formatDateISO(startDate);
    const endISO = formatDateISO(endDate);
    return (iso) => iso >= startISO && iso <= endISO;
  };

  if (q === 'today') {
    return (iso) => iso === todayISO;
  }

  if (q === 'yesterday') {
    const yISO = formatDateISO(addDaysLocal(today, -1));
    return (iso) => iso === yISO;
  }

  // "N days ago"
  const daysAgoMatch = q.match(/^(\d+)\s+days?\s+ago$/);
  if (daysAgoMatch) {
    const n = Number.parseInt(daysAgoMatch[1], 10);
    const target = formatDateISO(addDaysLocal(today, -n));
    return (iso) => iso === target;
  }

  // "last N days" / "past N days"
  const lastNDaysMatch = q.match(/^(?:last|past)\s+(\d+)\s+days?$/);
  if (lastNDaysMatch) {
    const n = Number.parseInt(lastNDaysMatch[1], 10);
    return inRange(addDaysLocal(today, -n), today);
  }

  // "this week" (Monday .. Sunday of current week)
  if (q === 'this week') {
    const dow = today.getDay(); // 0=Sun, 1=Mon...
    const diffToMon = dow === 0 ? -6 : 1 - dow;
    const mon = addDaysLocal(today, diffToMon);
    const sun = addDaysLocal(mon, 6);
    return inRange(mon, sun);
  }

  // "last week" (previous Monday .. Sunday)
  if (q === 'last week') {
    const dow = today.getDay();
    const diffToMon = dow === 0 ? -6 : 1 - dow;
    const prevMon = addDaysLocal(today, diffToMon - 7);
    const prevSun = addDaysLocal(prevMon, 6);
    return inRange(prevMon, prevSun);
  }

  // "past week" (rolling 7 days)
  if (q === 'past week') {
    return inRange(addDaysLocal(today, -7), today);
  }

  // "this month" / "last month"
  if (q === 'this month') {
    const prefix = `${ty}-${pad2(tm)}-`;
    return (iso) => iso.startsWith(prefix);
  }
  if (q === 'last month') {
    const lm = new Date(ty, tm - 2, 1);
    const prefix = `${lm.getFullYear()}-${pad2(lm.getMonth() + 1)}-`;
    return (iso) => iso.startsWith(prefix);
  }

  // "this year" / "last year"
  if (q === 'this year') {
    return (iso) => iso.startsWith(`${ty}-`);
  }
  if (q === 'last year') {
    return (iso) => iso.startsWith(`${ty - 1}-`);
  }

  // Weekday: "wednesday", "last wednesday", "this wednesday"
  const weekdayMatch = q.match(/^(last\s+|this\s+)?([a-z]+)$/);
  if (weekdayMatch && weekdayMatch[2] in WEEKDAY_NAMES) {
    const targetDow = WEEKDAY_NAMES[weekdayMatch[2]];
    const qualifier = (weekdayMatch[1] || '').trim();
    const todayDow = today.getDay();
    let targetISO;
    if (qualifier === 'this') {
      const diffToMon = todayDow === 0 ? -6 : 1 - todayDow;
      const targetOffsetFromMon = targetDow === 0 ? 6 : targetDow - 1;
      targetISO = formatDateISO(addDaysLocal(today, diffToMon + targetOffsetFromMon));
    } else if (qualifier === 'last') {
      let delta = (todayDow - targetDow + 7) % 7;
      if (delta === 0) delta = 7;
      targetISO = formatDateISO(addDaysLocal(today, -delta));
    } else {
      const delta = (todayDow - targetDow + 7) % 7;
      targetISO = formatDateISO(addDaysLocal(today, -delta));
    }
    return (iso) => iso === targetISO;
  }

  // Month name with optional day or year: "december", "dec", "december 2025", "dec 29"
  const monthMatch = q.match(/^([a-z]+)(?:\s+(\d{1,4}))?$/);
  if (monthMatch && monthMatch[1] in MONTH_NAMES) {
    const monthNum = pad2(MONTH_NAMES[monthMatch[1]]);
    const second = monthMatch[2];
    if (!second) {
      return (iso) => iso.slice(5, 7) === monthNum;
    }
    if (second.length === 4) {
      const prefix = `${second}-${monthNum}-`;
      return (iso) => iso.startsWith(prefix);
    }
    const dayNum = pad2(Number.parseInt(second, 10));
    return (iso) => iso.slice(5, 10) === `${monthNum}-${dayNum}`;
  }

  // DD/MM or DDMM shorthand (e.g. "29/12" or "2912")
  const slashDate = q.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (slashDate) {
    const a = Number.parseInt(slashDate[1], 10);
    const b = Number.parseInt(slashDate[2], 10);
    const ddmm = `${pad2(b)}-${pad2(a)}`; // DD/MM -> MM-DD
    const mmdd = `${pad2(a)}-${pad2(b)}`; // MM/DD fallback
    return (iso) => iso.slice(5, 10) === ddmm || iso.slice(5, 10) === mmdd;
  }
  const compactDDMM = q.match(/^(\d{2})(\d{2})$/);
  if (compactDDMM) {
    const dd = compactDDMM[1];
    const mm = compactDDMM[2];
    return (iso) => iso.slice(5, 10) === `${mm}-${dd}`;
  }

  return null;
}

/**
 * Format YYYY-MM-DD as DDMM (e.g. "2912") or DD/MM (e.g. "29/12").
 */
export function formatDDMM(iso, sep = '') {
  if (!isValidDateISO(iso)) return '';
  const [, mm, dd] = iso.split('-');
  return `${dd}${sep}${mm}`;
}
