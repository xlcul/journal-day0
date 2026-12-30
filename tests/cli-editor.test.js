import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  InlineMultiLineEditor,
  computeVisualLayout,
  runInlineMultiLineEditor,
  tokenizeTerminalInput,
} from '../bin/cli-editor.js';

function createMockTty(cols = 40, rows = 20) {
  const stdin = new EventEmitter();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.resume = () => {};
  stdin.pause = () => {};
  stdin.setEncoding = () => {};

  const stdout = new EventEmitter();
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  stdout.write = (s) => {
    stdout.chunks.push(String(s));
    return true;
  };
  return { stdin, stdout };
}

describe('InlineMultiLineEditor & journal qt/q UX', () => {
  it('soft-wraps long lines so every visual continuation line keeps its own row and tracks cursor accurately', () => {
    const ed = new InlineMultiLineEditor('');
    ed.insertText('When typing multi-line inputs it should always show the side indent');
    const layout = computeVisualLayout(ed.lines, ed.cursorRow, ed.cursorCol, 24);

    assert.ok(layout.visualRows.length >= 3, `Expected >= 3 wrapped rows, got ${layout.visualRows.length}`);
    for (const vr of layout.visualRows) {
      assert.ok(vr.cellWidth <= 24, `Row "${vr.text}" exceeded width 24 (${vr.cellWidth})`);
    }
    assert.equal(layout.cursorVisualRow, layout.visualRows.length - 1);
  });

  it('merges lines on Backspace at column 0 and joins next line on Delete at line end', () => {
    const ed = new InlineMultiLineEditor('');
    ed.insertText('First line');
    ed.insertNewLine();
    ed.insertText('Second line');

    // Move to start of line 2 and hit backspace -> joins onto line 1 right after "First line"
    ed.moveHome();
    assert.equal(ed.cursorRow, 1);
    assert.equal(ed.cursorCol, 0);

    ed.backspace();
    assert.equal(ed.lines.length, 1);
    assert.equal(ed.lines[0], 'First lineSecond line');
    assert.equal(ed.cursorRow, 0);
    assert.equal(ed.cursorCol, 'First line'.length);

    // Split again and test Delete at end of line 0
    ed.insertNewLine();
    ed.moveLeft();
    assert.equal(ed.cursorRow, 0);
    ed.deleteForward();
    assert.equal(ed.lines.length, 1);
    assert.equal(ed.lines[0], 'First lineSecond line');
  });

  it('supports arrow-key navigation across logical newlines and soft-wrapped lines', () => {
    const ed = new InlineMultiLineEditor('Hello warm world from Australia\nSecond line');
    // Cursor starts at end of "Second line" (row 1, col 11)
    assert.equal(ed.cursorRow, 1);

    // Up moves into last wrapped segment of row 0
    ed.moveVertical(-1, 18);
    assert.equal(ed.cursorRow, 0);
    const afterFirstUpCol = ed.cursorCol;

    // Up again moves into first wrapped segment of row 0
    ed.moveVertical(-1, 18);
    assert.equal(ed.cursorRow, 0);
    assert.ok(ed.cursorCol < afterFirstUpCol);

    // Insert mid-line
    ed.moveHome();
    ed.moveRight();
    ed.insertText('!');
    assert.ok(ed.lines[0].startsWith('H!ello'));
  });

  it('tokenizes arrows, Ctrl+D, Ctrl+C, Shift+Enter (as newline), and multi-key chunks', () => {
    const toks = tokenizeTerminalInput('\x1b[A\x1b[B\x1b[C\x1b[D');
    assert.deepEqual(
      toks.map((t) => t.type),
      ['up', 'down', 'right', 'left']
    );
    assert.deepEqual(tokenizeTerminalInput('\x04'), [{ type: 'ctrl+d' }]);
    assert.deepEqual(tokenizeTerminalInput('\x1b[100;5u'), [{ type: 'ctrl+d' }]);
    assert.deepEqual(tokenizeTerminalInput('\x1b[27;5;100~'), [{ type: 'ctrl+d' }]);
    assert.deepEqual(tokenizeTerminalInput('\x1b[13;2u'), [{ type: 'shift+enter' }]);
    assert.deepEqual(tokenizeTerminalInput('\x03'), [{ type: 'ctrl+c' }]);
    assert.deepEqual(tokenizeTerminalInput('\x1b[99;5u'), [{ type: 'ctrl+c' }]);
  });

  it('does NOT save on Shift+Enter, prompts confirmation on Ctrl+D, lets n/Esc keep writing, and saves on Enter/y', async () => {
    const { stdin, stdout } = createMockTty(36, 20);
    const promise = runInlineMultiLineEditor({ stdin, stdout });

    // Type a long line that wraps -> must draw `│ ` on every wrapped row
    stdin.emit('data', 'Long line that wraps onto the next visual line cleanly');
    // Shift+Enter should insert a newline, NOT save!
    stdin.emit('data', '\x1b[13;2u');
    stdin.emit('data', 'Line two');

    // Backspace across lines? Move left over "Line two", backspace once, then re-split
    stdin.emit('data', '\x1b[H'); // Home
    stdin.emit('data', '\x7f'); // Backspace -> joins onto line 1
    stdin.emit('data', '\r'); // Enter -> splits cleanly again

    // Press Ctrl+D -> enters confirmation prompt
    stdin.emit('data', '\x04');
    const afterCtrlD = stdout.chunks.join('');
    assert.match(afterCtrlD, /Save & exit\?/);

    // Press 'n' -> dismisses confirmation and keeps writing!
    stdin.emit('data', 'n');
    stdin.emit('data', ' edited');

    // Press Ctrl+D again (via Kitty CSI u) -> confirm with Enter
    stdin.emit('data', '\x1b[100;5u');
    stdin.emit('data', '\r');

    const res = await promise;
    assert.equal(res.cancelled, false);
    assert.equal(
      res.text,
      'Long line that wraps onto the next visual line cleanly\n editedLine two'
    );

    // Verify rendered output included multiple `│ ` margins for soft-wrapped rows
    const allOut = stdout.chunks.join('');
    const marginCount = (allOut.match(/│ /g) || []).length;
    assert.ok(marginCount >= 3, `Expected multiple '│ ' margins on wrapped rows, got ${marginCount}`);
    // Verify clean blank-line spacing at finish
    assert.ok(allOut.endsWith('\r\n\n'));
  });

  it('cancels immediately on Ctrl+C without saving', async () => {
    const { stdin, stdout } = createMockTty(60, 20);
    const promise = runInlineMultiLineEditor({ stdin, stdout });
    stdin.emit('data', 'Draft text');
    stdin.emit('data', '\x03');
    const res = await promise;
    assert.equal(res.cancelled, true);
    assert.equal(res.text, '');
  });
});
