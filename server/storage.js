import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PERIODS,
  getCurrentContext,
  isValidDateISO,
  parseDateQuery,
  sortSections,
} from './timeUtils.js';

/**
 * Resolve the Markdown file path for a given YYYY-MM-DD date inside dataDir.
 * Layout: <dataDir>/YYYY/MM/YYYY-MM-DD.md
 */
export function getFilePathForDate(dataDir, dateStr) {
  if (!isValidDateISO(dateStr)) {
    throw new Error(`Invalid date format: ${dateStr}`);
  }
  const [year, month] = dateStr.split('-');
  return path.join(dataDir, year, month, `${dateStr}.md`);
}

/**
 * Parse a journal Markdown string into structured sections.
 *
 * Format:
 * ---
 * date: 2026-12-30
 * ---
 *
 * ## Morning <!-- started: 08:15 -->
 * Entry text...
 */
export function parseJournalMarkdown(markdown, fallbackDate = '') {
  const text = (markdown || '').replace(/\r\n/g, '\n');
  let date = fallbackDate;
  let body = text;

  const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n*/);
  if (fmMatch) {
    const dateLine = fmMatch[1].match(/^date:\s*(\d{4}-\d{2}-\d{2})/m);
    if (dateLine) date = dateLine[1];
    body = text.slice(fmMatch[0].length);
  }

  const sections = [];
  const headingRegex = /^##\s+(Morning|Afternoon|Evening)(?:\s*<!--\s*started:\s*(\d{2}:\d{2})\s*-->)?\s*$/gm;
  const matches = [...body.matchAll(headingRegex)];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const period = m[1];
    const startedAt = m[2] || null;
    const contentStart = m.index + m[0].length;
    const contentEnd = i + 1 < matches.length ? matches[i + 1].index : body.length;
    let content = body.slice(contentStart, contentEnd);
    // Strip leading single newline and trailing blank lines between sections
    content = content.replace(/^\n/, '').replace(/\n+$/, '');
    sections.push({ period, startedAt, content });
  }

  return {
    date,
    sections: sortSections(sections),
  };
}

/**
 * Serialize a journal day object back into clean, human-readable Markdown.
 * Drops completely empty sections unless explicitly kept? No — lazy creation
 * means empty sections are never written to disk unless they have content.
 */
export function serializeJournalMarkdown(journal) {
  const nonEmpty = sortSections(journal.sections || []).filter(
    (s) => PERIODS.includes(s.period) && typeof s.content === 'string' && s.content.trim().length > 0
  );

  if (nonEmpty.length === 0) {
    return '';
  }

  const lines = ['---', `date: ${journal.date}`, '---', ''];
  for (const sec of nonEmpty) {
    const stamp = sec.startedAt ? ` <!-- started: ${sec.startedAt} -->` : '';
    lines.push(`## ${sec.period}${stamp}`);
    lines.push(sec.content.replace(/\n+$/, ''));
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Storage manager backed by plain Markdown files.
 */
export class JournalStorage {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.pendingWrites = new Set();
    this.writeQueues = new Map();
    this.appendQueues = new Map();
    this.bookmarkQueue = Promise.resolve();
  }

  async ensureDir(dirPath) {
    await fs.mkdir(dirPath, { recursive: true });
  }

  /**
   * Run `fn` after all previously queued operations under `key` have settled.
   * Keeps concurrent writes to the same file ordered and avoids lost updates
   * from interleaved read-modify-write cycles.
   */
  async withQueue(map, key, fn) {
    const prev = map.get(key) || Promise.resolve();
    const current = prev.catch(() => {}).then(fn);
    map.set(key, current);
    try {
      return await current;
    } finally {
      if (map.get(key) === current) map.delete(key);
    }
  }

  withBookmarkQueue(fn) {
    const prev = this.bookmarkQueue;
    const current = prev.catch(() => {}).then(fn);
    this.bookmarkQueue = current;
    current.catch(() => {}).finally(() => {
      if (this.bookmarkQueue === current) this.bookmarkQueue = Promise.resolve();
    });
    return current;
  }

  /**
   * Track an async write operation so graceful shutdown can await all in-flight writes.
   */
  trackWrite(promise) {
    this.pendingWrites.add(promise);
    const cleanup = () => this.pendingWrites.delete(promise);
    // Attach both handlers so a rejected write still cleans up without creating
    // an unhandled rejection on the derived promise.
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * Wait for all in-flight disk writes to finish.
   */
  async flush() {
    if (this.pendingWrites.size === 0) return;
    await Promise.allSettled([...this.pendingWrites]);
  }

  /**
   * Atomically write UTF-8 content via temp file + rename so a sudden exit
   * or Ctrl+C can never leave a truncated/corrupted Markdown or JSON file.
   */
  async writeFileAtomic(filePath, content) {
    const write = this.withQueue(this.writeQueues, filePath, async () => {
      await this.ensureDir(path.dirname(filePath));
      const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}.${randomUUID()}`;
      try {
        await fs.writeFile(tmpPath, content, 'utf8');
        await fs.rename(tmpPath, filePath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
    });
    return this.trackWrite(write);
  }

  async readDay(dateStr) {
    const filePath = getFilePathForDate(this.dataDir, dateStr);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = parseJournalMarkdown(raw, dateStr);
      return {
        date: dateStr,
        exists: true,
        filePath,
        sections: parsed.sections,
      };
    } catch (err) {
      if (err.code === 'ENOENT') {
        return {
          date: dateStr,
          exists: false,
          filePath,
          sections: [],
        };
      }
      throw err;
    }
  }

  async writeDay(dateStr, sections) {
    const filePath = getFilePathForDate(this.dataDir, dateStr);
    const md = serializeJournalMarkdown({ date: dateStr, sections });

    if (!md) {
      // Remove empty journal file if all sections were cleared
      await this.trackWrite(
        fs.unlink(filePath).catch((err) => {
          if (err.code !== 'ENOENT') throw err;
        })
      );
      return {
        date: dateStr,
        exists: false,
        filePath,
        sections: [],
      };
    }

    await this.writeFileAtomic(filePath, md);
    const parsed = parseJournalMarkdown(md, dateStr);
    return {
      date: dateStr,
      exists: true,
      filePath,
      sections: parsed.sections,
    };
  }

  /**
   * Append an entry (or checkbox todo) to the active time-of-day section.
   * Lazily creates and timestamps the section only when first written to.
   */
  async appendEntry({
    text,
    todo = false,
    withTimestamp = false,
    timestampSubheading = false,
    blankLineBefore = false,
    dateOverride = null,
    periodOverride = null,
    now = new Date(),
  }) {
    const trimmed = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!trimmed) {
      throw new Error('Entry text cannot be empty');
    }

    const ctx = getCurrentContext(now);
    const dateStr = dateOverride && isValidDateISO(dateOverride) ? dateOverride : ctx.date;
    const period = PERIODS.includes(periodOverride) ? periodOverride : ctx.period;
    const timeStr = ctx.time;

    return this.withQueue(this.appendQueues, dateStr, async () => {
      const day = await this.readDay(dateStr);
      const sections = [...day.sections];
      let target = sections.find((s) => s.period === period);

      let block = trimmed;
      if (todo) {
        block = block
          .split('\n')
          .map((l) => (l.startsWith('- [ ] ') || l.startsWith('- [x] ') ? l : `- [ ] ${l}`))
          .join('\n');
      } else if (timestampSubheading) {
        block = `--- <!-- at: ${timeStr} -->\n\n${block}`;
      } else if (withTimestamp) {
        block = `[${timeStr}] ${block}`;
      }

      if (!target) {
        target = {
          period,
          startedAt: timeStr,
          content: block,
        };
        sections.push(target);
      } else {
        const sep = blankLineBefore || timestampSubheading ? '\n\n' : '\n';
        target.content = target.content ? `${target.content}${sep}${block}` : block;
      }

      return this.writeDay(dateStr, sections);
    });
  }

  /**
   * List all recorded journal dates sorted newest-first, with period indicators.
   */
  async listDays() {
    const results = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name)) {
          const date = entry.name.slice(0, 10);
          const raw = await fs.readFile(full, 'utf8');
          const parsed = parseJournalMarkdown(raw, date);
          const periods = parsed.sections.map((s) => s.period);
          const periodTimes = Object.fromEntries(
            parsed.sections.map((s) => [s.period, s.startedAt || ''])
          );
          const preview = parsed.sections[0]?.content?.split('\n')[0]?.slice(0, 80) || '';
          const startedTimes = parsed.sections.map((s) => s.startedAt || '').filter(Boolean);
          results.push({ date, periods, periodTimes, startedTimes, preview });
        }
      }
    };

    await walk(this.dataDir);
    // Assign chronological DAY 1, DAY 2, ... (oldest = DAY 1)
    results.sort((a, b) => a.date.localeCompare(b.date));
    results.forEach((item, idx) => {
      item.dayNumber = idx + 1;
    });
    // Return newest-first for sidebar display
    results.reverse();
    return results;
  }

  /**
   * Search across all journal Markdown files by natural-language date queries
   * (e.g. "yesterday", "last wednesday", "this week", "last week", "december", "day 1")
   * and/or full-text.
   */
  async search(query, now = new Date()) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const dateMatcher = parseDateQuery(q, now);
    const dayNumMatch = q.match(/^day\s*(\d+)$/);
    const targetDayNum = dayNumMatch ? Number.parseInt(dayNumMatch[1], 10) : null;
    const days = await this.listDays();
    const hits = [];

    for (const d of days) {
      const dateHit =
        (dateMatcher ? dateMatcher(d.date) : false) ||
        (targetDayNum !== null && d.dayNumber === targetDayNum);
      const day = await this.readDay(d.date);
      const matchedLines = [];
      for (const sec of day.sections) {
        for (const line of sec.content.split('\n')) {
          if (line.toLowerCase().includes(q)) {
            matchedLines.push({ period: sec.period, text: line.trim() });
          }
        }
      }
      if (dateHit || matchedLines.length > 0 || d.date.includes(q)) {
        const previewFallback =
          matchedLines.length > 0
            ? matchedLines.slice(0, 3)
            : d.preview
            ? [{ period: d.periods[0] || '', text: d.preview }]
            : [];
        hits.push({
          date: d.date,
          dayNumber: d.dayNumber,
          periods: d.periods,
          periodTimes: d.periodTimes || {},
          matches: previewFallback,
        });
      }
    }
    return hits;
  }

  get bookmarksPath() {
    return path.join(this.dataDir, 'bookmarks.json');
  }

  async listBookmarks() {
    try {
      const raw = await fs.readFile(this.bookmarksPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async addBookmark({ text, date, period = '' }) {
    const cleaned = String(text || '').trim();
    if (!cleaned) throw new Error('Bookmark text cannot be empty');
    if (!isValidDateISO(date)) throw new Error(`Invalid date format: ${date}`);

    return this.withBookmarkQueue(async () => {
      const list = await this.listBookmarks();
      const item = {
        id: `bm_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
        text: cleaned,
        date,
        period: PERIODS.includes(period) ? period : '',
        createdAt: new Date().toISOString(),
      };
      list.unshift(item);
      await this.writeFileAtomic(this.bookmarksPath, JSON.stringify(list, null, 2));
      return item;
    });
  }

  async deleteBookmark(id) {
    return this.withBookmarkQueue(async () => {
      const list = await this.listBookmarks();
      const next = list.filter((b) => b.id !== id);
      if (next.length === list.length) return false;
      await this.writeFileAtomic(this.bookmarksPath, JSON.stringify(next, null, 2));
      return true;
    });
  }

  /**
   * Find unfinished `- [ ]` todo items from the most recent recorded day strictly before `beforeDate`.
   */
  async getCarryCandidates(beforeDate) {
    const days = await this.listDays(); // newest-first
    const prev = days.find((d) => d.date < beforeDate);
    if (!prev) return { sourceDate: null, sourceDayNumber: null, todos: [] };

    const day = await this.readDay(prev.date);
    const todos = [];
    for (const sec of day.sections) {
      for (const line of sec.content.split('\n')) {
        const m = line.match(/^- \[ \]\s+(.+)$/);
        if (m && m[1].trim()) {
          todos.push({ period: sec.period, text: m[1].trim() });
        }
      }
    }
    return {
      sourceDate: prev.date,
      sourceDayNumber: prev.dayNumber || null,
      todos,
    };
  }
}
