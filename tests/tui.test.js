import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bufferTextToSections,
  countBufferWords,
  displayWidth,
  findBookmarkLine,
  formatDividerLine,
  mapBookmarkedLines,
  parseTerminalControlKey,
  sectionsToBufferText,
  wrapLineVisible,
} from '../bin/tui-shared.js';

describe('TUI shared buffer, bookmark & display-width helpers', () => {
  it('round-trips clean Neovim headings and timestamped dividers losslessly', () => {
    const sections = [
      {
        period: 'Morning',
        startedAt: '08:15',
        content: 'Coffee on porch\n- [x] Walk outside\n- [ ] Buy oat milk',
      },
      {
        period: 'Afternoon',
        startedAt: '16:00',
        content: '> What counts as real progress?\n\n--- <!-- at: 17:15 -->\n\nFocused work.',
      },
    ];

    const buf = sectionsToBufferText(sections);
    assert.match(buf, /## Morning · 08:15/);
    assert.match(buf, /─── 17:15 ─+/);
    assert.doesNotMatch(buf, /<!--/);

    const restored = bufferTextToSections(buf, '2026-12-30');
    assert.equal(restored.length, 2);
    assert.equal(restored[0].period, 'Morning');
    assert.equal(restored[0].startedAt, '08:15');
    assert.equal(restored[1].period, 'Afternoon');
    assert.equal(restored[1].startedAt, '16:00');
    assert.match(restored[1].content, /--- <!-- at: 17:15 -->/);
  });

  it('counts words accurately excluding headings, dividers, and [HH:MM] stamps', () => {
    const buf = [
      '## Morning · 08:15',
      '[08:20] Hello warm world',
      '- [x] Walk outside',
      '─── 12:30 ──────────',
      '> Quiet thought',
    ].join('\n');
    assert.equal(countBufferWords(buf), 7);
  });

  it('maps and locates bookmarked lines accurately', () => {
    const lines = [
      '## Afternoon · 16:00',
      'First line.',
      'Buying things that benefit me tomorrow.',
      'Last line.',
    ];
    const bms = [
      { id: 'bm1', date: '2026-12-30', text: 'Buying things that benefit me tomorrow.' },
      { id: 'bm2', date: '2026-12-29', text: 'Other day' },
    ];
    const map = mapBookmarkedLines(lines, bms, '2026-12-30');
    assert.equal(map.size, 1);
    assert.equal(map.get(2), 'bm1');
    assert.equal(findBookmarkLine(lines, bms[0]), 2);
  });

  it('calculates display width and wraps wide emojis without overflowing columns', () => {
    assert.equal(displayWidth('abc'), 3);
    assert.equal(displayWidth('🎉'), 2);
    assert.equal(displayWidth('Yay 🎉'), 6);
    const wrapped = wrapLineVisible('Hello 🎉 world from Australia', 12);
    for (const line of wrapped) {
      assert.ok(displayWidth(line) <= 12, `Expected "${line}" width <= 12, got ${displayWidth(line)}`);
    }
  });

  it('parses legacy, Kitty CSI u, modifyOtherKeys, and Win32 Ctrl+C / Esc / Shift+Enter sequences', () => {
    assert.equal(parseTerminalControlKey('\x03'), 'ctrl+c');
    assert.equal(parseTerminalControlKey('\x1b[99;5u'), 'ctrl+c');
    assert.equal(parseTerminalControlKey('\x1b[99;5:1u'), 'ctrl+c');
    assert.equal(parseTerminalControlKey('\x1b[27;5;99~'), 'ctrl+c');
    assert.equal(parseTerminalControlKey('\x1b[67;46;3;1;8;1_'), 'ctrl+c');
    assert.equal(parseTerminalControlKey('\x1b[67;46;3;0;8;1_'), 'ignore');
    assert.equal(parseTerminalControlKey('\x1b[99;5:3u'), 'ignore');
    assert.equal(parseTerminalControlKey('\x1b'), 'escape');
    assert.equal(parseTerminalControlKey('\x1b[27u'), 'escape');
    assert.equal(parseTerminalControlKey('\x1b[13;2u'), 'shift+enter');
    assert.equal(parseTerminalControlKey('\x1b[100;5u'), 'ctrl+d');
    assert.equal(parseTerminalControlKey('\x1b[13u'), 'enter');
    assert.equal(parseTerminalControlKey('a'), null);
    assert.match(formatDividerLine('--- <!-- at: 10:35 -->', 10), /^─── 10:35 ─{10}$/);
    assert.equal(formatDividerLine('normal prose'), 'normal prose');
  });
});
