import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  JournalStorage,
  parseJournalMarkdown,
  serializeJournalMarkdown,
} from '../server/storage.js';
import { createApp } from '../server/index.js';

describe('storage & REST API', () => {
  let tmpDir;
  let storage;
  let server;
  let baseUrl;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-app-test-'));
    storage = new JournalStorage(tmpDir);
    const { app } = createApp({ dataDir: tmpDir });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('round-trips Markdown with started timestamps and checkboxes', () => {
    const md = serializeJournalMarkdown({
      date: '2026-12-30',
      sections: [
        {
          period: 'Afternoon',
          startedAt: '14:22',
          content: '- [x] Walk outside\n- [ ] Make tea\nFeeling good',
        },
        {
          period: 'Morning',
          startedAt: '08:15',
          content: 'Coffee time ☕',
        },
        {
          period: 'Evening',
          startedAt: '19:00',
          content: '   ', // empty section should be omitted
        },
      ],
    });

    const parsed = parseJournalMarkdown(md, '2026-12-30');
    assert.equal(parsed.date, '2026-12-30');
    assert.equal(parsed.sections.length, 2);
    assert.equal(parsed.sections[0].period, 'Morning');
    assert.equal(parsed.sections[0].startedAt, '08:15');
    assert.equal(parsed.sections[1].period, 'Afternoon');
    assert.equal(parsed.sections[1].startedAt, '14:22');
    assert.match(parsed.sections[1].content, /- \[x\] Walk outside/);
  });

  it('lazily creates sections only when entries are appended in that window', async () => {
    const afternoonTime = new Date(2026, 11, 30, 14, 10);
    const day1 = await storage.appendEntry({
      text: 'Skipped morning, started in afternoon',
      now: afternoonTime,
    });
    assert.equal(day1.date, '2026-12-30');
    assert.equal(day1.sections.length, 1);
    assert.equal(day1.sections[0].period, 'Afternoon');
    assert.equal(day1.sections[0].startedAt, '14:10');

    // Append a todo later in the same afternoon: keeps original startedAt
    const laterAfternoon = new Date(2026, 11, 30, 15, 45);
    const day2 = await storage.appendEntry({
      text: 'Buy coffee beans',
      todo: true,
      now: laterAfternoon,
    });
    assert.equal(day2.sections.length, 1);
    assert.equal(day2.sections[0].startedAt, '14:10');
    assert.match(day2.sections[0].content, /- \[ \] Buy coffee beans/);

    // Late night at 01:20 on Dec 31 attaches to Dec 30 Evening
    const lateNight = new Date(2026, 11, 31, 1, 20);
    const day3 = await storage.appendEntry({
      text: 'Late night wrap up',
      withTimestamp: true,
      now: lateNight,
    });
    assert.equal(day3.date, '2026-12-30');
    assert.equal(day3.sections.length, 2);
    assert.equal(day3.sections[1].period, 'Evening');
    assert.equal(day3.sections[1].startedAt, '01:20');
    assert.equal(day3.sections[1].content, '[01:20] Late night wrap up');
  });

  it('serves REST endpoints for append, read, save, list, and search', async () => {
    const appendRes = await fetch(`${baseUrl}/api/journal/append`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Hello from API test',
        date: '2026-12-28',
        period: 'Morning',
      }),
    });
    assert.equal(appendRes.status, 201);
    const appended = await appendRes.json();
    assert.equal(appended.date, '2026-12-28');
    assert.equal(appended.sections[0].period, 'Morning');

    const searchRes = await fetch(`${baseUrl}/api/search?q=API%20test`);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assert.equal(searchData.results.length, 1);
    assert.equal(searchData.results[0].date, '2026-12-28');

    const daysRes = await fetch(`${baseUrl}/api/days`);
    const daysData = await daysRes.json();
    assert.ok(daysData.days.some((d) => d.date === '2026-12-28'));
  });

  it('formats qt (timestamped divider) and q (blank line only) multi-line entries cleanly', async () => {
    const t1 = new Date(2026, 11, 27, 9, 10);
    await storage.appendEntry({
      text: 'entry 1',
      now: t1,
    });

    const t2 = new Date(2026, 11, 27, 10, 35);
    const afterQt = await storage.appendEntry({
      text: 'entry 2 line a\nentry 2 line b',
      timestampSubheading: true,
      blankLineBefore: true,
      now: t2,
    });
    assert.equal(
      afterQt.sections[0].content,
      'entry 1\n\n--- <!-- at: 10:35 -->\n\nentry 2 line a\nentry 2 line b'
    );

    const t3 = new Date(2026, 11, 27, 11, 5);
    const afterQ = await storage.appendEntry({
      text: 'entry 3 without subheading',
      timestampSubheading: false,
      blankLineBefore: true,
      now: t3,
    });
    assert.equal(
      afterQ.sections[0].content,
      'entry 1\n\n--- <!-- at: 10:35 -->\n\nentry 2 line a\nentry 2 line b\n\nentry 3 without subheading'
    );
  });

  it('creates, lists, and deletes highlighted bookmarks via REST API', async () => {
    const createRes = await fetch(`${baseUrl}/api/bookmarks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'A line worth remembering\nacross two paragraphs',
        date: '2026-12-28',
        period: 'Morning',
      }),
    });
    assert.equal(createRes.status, 201);
    const { bookmark } = await createRes.json();
    assert.ok(bookmark.id);
    assert.equal(bookmark.date, '2026-12-28');

    const listRes = await fetch(`${baseUrl}/api/bookmarks`);
    const listData = await listRes.json();
    assert.equal(listData.bookmarks.length, 1);
    assert.equal(listData.bookmarks[0].text, 'A line worth remembering\nacross two paragraphs');

    const delRes = await fetch(`${baseUrl}/api/bookmarks/${bookmark.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    const listAfter = await (await fetch(`${baseUrl}/api/bookmarks`)).json();
    assert.equal(listAfter.bookmarks.length, 0);
  });

  it('handles concurrent writes to the same day without temp-file collisions or lost entries', async () => {
    const now = new Date(2026, 11, 26, 9, 0);
    const count = 25;
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        storage.appendEntry({
          text: `concurrent entry ${i}`,
          withTimestamp: true,
          now,
        })
      )
    );

    const day = await storage.readDay('2026-12-26');
    assert.equal(day.exists, true);
    const content = day.sections[0].content;
    for (let i = 0; i < count; i++) {
      assert.ok(content.includes(`concurrent entry ${i}`), `missing entry ${i}`);
    }

    // Concurrent full-day saves to the same path should also all resolve cleanly
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        storage.writeDay('2026-12-26', [
          { period: 'Morning', startedAt: '09:00', content: `final write ${i}` },
        ])
      )
    );
    const entries = await fs.readdir(path.join(tmpDir, '2026', '12'));
    assert.deepEqual(
      entries.filter((name) => name.includes('.tmp.')),
      []
    );
  });

  it('returns unfinished todos from the most recent previous day via carry-candidates', async () => {
    await storage.writeDay('2026-12-29', [
      {
        period: 'Morning',
        startedAt: '08:00',
        content: '- [x] Done task\n- [ ] Carry me forward\nPlain note',
      },
      {
        period: 'Evening',
        startedAt: '20:00',
        content: '- [ ] Evening unfinished task',
      },
    ]);

    const res = await fetch(`${baseUrl}/api/journal/carry-candidates?before=2026-12-30`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sourceDate, '2026-12-29');
    assert.equal(data.todos.length, 2);
    assert.deepEqual(
      data.todos.map((t) => t.text),
      ['Carry me forward', 'Evening unfinished task']
    );
  });
});
