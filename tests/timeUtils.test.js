import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getPeriodForTime,
  getJournalDate,
  getCurrentContext,
  isValidDateISO,
  parseDateQuery,
  sortSections,
} from '../server/timeUtils.js';

describe('timeUtils', () => {
  it('maps boundary hours to Morning, Afternoon, and Evening', () => {
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 5, 0)), 'Morning');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 12, 59)), 'Morning');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 13, 0)), 'Afternoon');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 17, 59)), 'Afternoon');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 18, 0)), 'Evening');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 23, 59)), 'Evening');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 0, 0)), 'Evening');
    assert.equal(getPeriodForTime(new Date(2026, 11, 30, 4, 59)), 'Evening');
  });

  it('attaches 00:00-04:59 entries to the previous calendar day', () => {
    const lateNight = new Date(2026, 11, 30, 2, 15);
    assert.equal(getJournalDate(lateNight), '2026-12-29');
    assert.deepEqual(getCurrentContext(lateNight), {
      date: '2026-12-29',
      period: 'Evening',
      time: '02:15',
    });

    const earlyMorning = new Date(2026, 11, 30, 5, 0);
    assert.equal(getJournalDate(earlyMorning), '2026-12-30');
    assert.equal(getCurrentContext(earlyMorning).period, 'Morning');
  });

  it('validates ISO dates strictly', () => {
    assert.equal(isValidDateISO('2026-12-30'), true);
    assert.equal(isValidDateISO('2026-02-29'), false);
    assert.equal(isValidDateISO('not-a-date'), false);
  });

  it('sorts sections into Morning -> Afternoon -> Evening order', () => {
    const sorted = sortSections([
      { period: 'Evening', startedAt: '19:00', content: 'c' },
      { period: 'Morning', startedAt: '08:00', content: 'a' },
      { period: 'Afternoon', startedAt: '14:00', content: 'b' },
    ]);
    assert.deepEqual(
      sorted.map((s) => s.period),
      ['Morning', 'Afternoon', 'Evening']
    );
  });

  it('parses natural-language date queries (yesterday, this week, last week, december)', () => {
    // Wednesday Dec 30, 2026 at 10:00
    const now = new Date(2026, 11, 30, 10, 0);

    const isYesterday = parseDateQuery('yesterday', now);
    assert.equal(isYesterday('2026-12-29'), true);
    assert.equal(isYesterday('2026-12-30'), false);

    // This week: Mon 2026-12-28 .. Sun 2027-01-03
    const isThisWeek = parseDateQuery('this week', now);
    assert.equal(isThisWeek('2026-12-28'), true);
    assert.equal(isThisWeek('2026-12-30'), true);
    assert.equal(isThisWeek('2026-12-27'), false);

    // Last week: Mon 2026-12-21 .. Sun 2026-12-27
    const isLastWeek = parseDateQuery('last week', now);
    assert.equal(isLastWeek('2026-12-21'), true);
    assert.equal(isLastWeek('2026-12-27'), true);
    assert.equal(isLastWeek('2026-12-28'), false);

    // Month names
    const isDec = parseDateQuery('december', now);
    assert.equal(isDec('2026-12-01'), true);
    assert.equal(isDec('2025-12-15'), true);
    assert.equal(isDec('2026-11-30'), false);

    const isDec2025 = parseDateQuery('dec 2025', now);
    assert.equal(isDec2025('2025-12-15'), true);
    assert.equal(isDec2025('2026-12-15'), false);

    // Weekdays: now is Wed Dec 30, 2026
    const isLastWed = parseDateQuery('last wednesday', now);
    assert.equal(isLastWed('2026-12-23'), true);
    assert.equal(isLastWed('2026-12-30'), false);

    const isLastTue = parseDateQuery('last tuesday', now);
    assert.equal(isLastTue('2026-12-29'), true);

    const isLastMon = parseDateQuery('last monday', now);
    assert.equal(isLastMon('2026-12-28'), true);

    const isThisWed = parseDateQuery('this wednesday', now);
    assert.equal(isThisWed('2026-12-30'), true);

    // DDMM compact shorthand
    const is2912 = parseDateQuery('2912', now);
    assert.equal(is2912('2026-12-29'), true);

    // Non-date query returns null
    assert.equal(parseDateQuery('coffee beans', now), null);
  });
});
