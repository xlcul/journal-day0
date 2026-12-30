import {
  displayWidth,
  graphemeWidth,
  parseTerminalControlKey,
} from './tui-shared.js';

const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';
const FG_OCHRE = '\x1b[38;2;212;151;90m';

const graphemeSegmenter =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

export function splitGraphemes(str) {
  const s = String(str || '');
  if (!s) return [];
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(s)].map((seg) => seg.segment);
  }
  return Array.from(s);
}

/**
 * Soft-wrap logical lines to `contentW` terminal cells while mapping logical
 * `(cursorRow, cursorCol)` to exact visual `(cursorVisualRow, cursorCellCol)`.
 * Every visual row corresponds to a single line drawn with a `│ ` left margin.
 */
export function computeVisualLayout(lines, cursorRow, cursorCol, contentW) {
  const width = Math.max(8, contentW);
  const visualRows = [];
  let cursorVisualRow = 0;
  let cursorCellCol = 0;

  for (let r = 0; r < lines.length; r++) {
    const graphemes = splitGraphemes(lines[r]);
    const rowStartIdx = visualRows.length;

    if (graphemes.length === 0) {
      visualRows.push({
        row: r,
        startCol: 0,
        endCol: 0,
        text: '',
        cellWidth: 0,
        isLastSegment: true,
      });
    } else {
      let pos = 0;
      while (pos < graphemes.length) {
        let w = 0;
        let i = pos;
        let lastSpaceBreak = -1;

        while (i < graphemes.length) {
          const gw = graphemeWidth(graphemes[i]);
          if (w + gw > width && i > pos) break;
          w += gw;
          if (graphemes[i] === ' ' && i >= pos) {
            lastSpaceBreak = i + 1;
          }
          i += 1;
        }

        let end = i;
        if (end < graphemes.length && lastSpaceBreak > pos) {
          end = lastSpaceBreak;
        }
        if (end <= pos) end = pos + 1;

        const slice = graphemes.slice(pos, end).join('');
        visualRows.push({
          row: r,
          startCol: pos,
          endCol: end,
          text: slice,
          cellWidth: displayWidth(slice),
          isLastSegment: end >= graphemes.length,
        });
        pos = end;
      }
    }

    if (r === cursorRow) {
      const clampedCol = Math.max(0, Math.min(cursorCol, graphemes.length));
      for (let v = rowStartIdx; v < visualRows.length; v++) {
        const seg = visualRows[v];
        const fits = seg.isLastSegment
          ? clampedCol >= seg.startCol && clampedCol <= seg.endCol
          : clampedCol >= seg.startCol && clampedCol < seg.endCol;
        if (fits) {
          cursorVisualRow = v;
          cursorCellCol = displayWidth(graphemes.slice(seg.startCol, clampedCol).join(''));
          break;
        }
      }
    }
  }

  return { visualRows, cursorVisualRow, cursorCellCol };
}

/**
 * Pure, testable multi-line editor state machine supporting:
 * - Left / Right / Up / Down / Home / End / Ctrl+Left / Ctrl+Right navigation
 * - Backspace across lines & Delete across lines
 * - Mid-line character insert & Enter line splitting
 * - Soft-wrapped visual Up/Down movement preserving preferred column
 * - Confirmation prompt state before save
 */
export class InlineMultiLineEditor {
  constructor(initialText = '') {
    const normalized = String(initialText || '').replace(/\r\n/g, '\n');
    this.lines = normalized.length ? normalized.split('\n') : [''];
    this.cursorRow = this.lines.length - 1;
    this.cursorCol = splitGraphemes(this.lines[this.cursorRow]).length;
    this.preferredCellCol = null;
    this.confirming = false;
  }

  getText() {
    return this.lines.join('\n').trim();
  }

  hasContent() {
    return this.getText().length > 0;
  }

  getLineGraphemes(row = this.cursorRow) {
    return splitGraphemes(this.lines[row] || '');
  }

  insertText(str) {
    const normalized = String(str || '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\t/g, '  ');
    if (!normalized) return;
    this.preferredCellCol = null;

    const parts = normalized.split('\n');
    const g = this.getLineGraphemes(this.cursorRow);
    const before = g.slice(0, this.cursorCol).join('');
    const after = g.slice(this.cursorCol).join('');

    if (parts.length === 1) {
      const added = splitGraphemes(parts[0]);
      this.lines[this.cursorRow] = before + parts[0] + after;
      this.cursorCol += added.length;
      return;
    }

    const first = before + parts[0];
    const middle = parts.slice(1, -1);
    const lastPart = parts[parts.length - 1];
    const last = lastPart + after;

    this.lines.splice(this.cursorRow, 1, first, ...middle, last);
    this.cursorRow += parts.length - 1;
    this.cursorCol = splitGraphemes(lastPart).length;
  }

  insertNewLine() {
    this.preferredCellCol = null;
    const g = this.getLineGraphemes(this.cursorRow);
    const before = g.slice(0, this.cursorCol).join('');
    const after = g.slice(this.cursorCol).join('');
    this.lines.splice(this.cursorRow, 1, before, after);
    this.cursorRow += 1;
    this.cursorCol = 0;
  }

  backspace() {
    this.preferredCellCol = null;
    if (this.cursorCol > 0) {
      const g = this.getLineGraphemes(this.cursorRow);
      g.splice(this.cursorCol - 1, 1);
      this.lines[this.cursorRow] = g.join('');
      this.cursorCol -= 1;
      return;
    }
    if (this.cursorRow > 0) {
      const prevG = this.getLineGraphemes(this.cursorRow - 1);
      const joinCol = prevG.length;
      this.lines[this.cursorRow - 1] += this.lines[this.cursorRow];
      this.lines.splice(this.cursorRow, 1);
      this.cursorRow -= 1;
      this.cursorCol = joinCol;
    }
  }

  deleteForward() {
    this.preferredCellCol = null;
    const g = this.getLineGraphemes(this.cursorRow);
    if (this.cursorCol < g.length) {
      g.splice(this.cursorCol, 1);
      this.lines[this.cursorRow] = g.join('');
      return;
    }
    if (this.cursorRow < this.lines.length - 1) {
      this.lines[this.cursorRow] += this.lines[this.cursorRow + 1];
      this.lines.splice(this.cursorRow + 1, 1);
    }
  }

  deleteWordBackward() {
    this.preferredCellCol = null;
    if (this.cursorCol === 0) {
      this.backspace();
      return;
    }
    const g = this.getLineGraphemes(this.cursorRow);
    let idx = this.cursorCol;
    while (idx > 0 && /\s/.test(g[idx - 1])) idx -= 1;
    while (idx > 0 && !/\s/.test(g[idx - 1])) idx -= 1;
    g.splice(idx, this.cursorCol - idx);
    this.lines[this.cursorRow] = g.join('');
    this.cursorCol = idx;
  }

  deleteToLineStart() {
    this.preferredCellCol = null;
    if (this.cursorCol === 0) return;
    const g = this.getLineGraphemes(this.cursorRow);
    this.lines[this.cursorRow] = g.slice(this.cursorCol).join('');
    this.cursorCol = 0;
  }

  moveLeft() {
    this.preferredCellCol = null;
    if (this.cursorCol > 0) {
      this.cursorCol -= 1;
    } else if (this.cursorRow > 0) {
      this.cursorRow -= 1;
      this.cursorCol = this.getLineGraphemes(this.cursorRow).length;
    }
  }

  moveRight() {
    this.preferredCellCol = null;
    const len = this.getLineGraphemes(this.cursorRow).length;
    if (this.cursorCol < len) {
      this.cursorCol += 1;
    } else if (this.cursorRow < this.lines.length - 1) {
      this.cursorRow += 1;
      this.cursorCol = 0;
    }
  }

  moveWordLeft() {
    this.preferredCellCol = null;
    if (this.cursorCol === 0) {
      this.moveLeft();
      return;
    }
    const g = this.getLineGraphemes(this.cursorRow);
    let idx = this.cursorCol;
    while (idx > 0 && /\s/.test(g[idx - 1])) idx -= 1;
    while (idx > 0 && !/\s/.test(g[idx - 1])) idx -= 1;
    this.cursorCol = idx;
  }

  moveWordRight() {
    this.preferredCellCol = null;
    const g = this.getLineGraphemes(this.cursorRow);
    if (this.cursorCol >= g.length) {
      this.moveRight();
      return;
    }
    let idx = this.cursorCol;
    while (idx < g.length && !/\s/.test(g[idx])) idx += 1;
    while (idx < g.length && /\s/.test(g[idx])) idx += 1;
    this.cursorCol = idx;
  }

  moveHome() {
    this.preferredCellCol = null;
    this.cursorCol = 0;
  }

  moveEnd() {
    this.preferredCellCol = null;
    this.cursorCol = this.getLineGraphemes(this.cursorRow).length;
  }

  moveVertical(delta, contentW) {
    const layout = computeVisualLayout(this.lines, this.cursorRow, this.cursorCol, contentW);
    const targetIdx = layout.cursorVisualRow + delta;
    if (targetIdx < 0 || targetIdx >= layout.visualRows.length) return;

    if (this.preferredCellCol === null) {
      this.preferredCellCol = layout.cursorCellCol;
    }
    const targetSeg = layout.visualRows[targetIdx];
    const g = this.getLineGraphemes(targetSeg.row);
    const maxCol = targetSeg.isLastSegment
      ? targetSeg.endCol
      : Math.max(targetSeg.startCol, targetSeg.endCol - 1);

    let bestCol = targetSeg.startCol;
    let bestDist = this.preferredCellCol;
    let cellPos = 0;

    for (let col = targetSeg.startCol; col < maxCol; col++) {
      cellPos += graphemeWidth(g[col]);
      const dist = Math.abs(this.preferredCellCol - cellPos);
      if (dist <= bestDist) {
        bestDist = dist;
        bestCol = col + 1;
      }
    }

    this.cursorRow = targetSeg.row;
    this.cursorCol = bestCol;
  }
}

/**
 * Tokenize a raw stdin chunk into discrete editor actions so fast arrow repeats,
 * Kitty/modifyOtherKeys/Win32 control sequences, and multi-line pastes all work reliably.
 */
export function tokenizeTerminalInput(chunk) {
  if (!chunk) return [];

  // Check whole-chunk protocol control key first (covers Kitty CSI u, modifyOtherKeys, Win32)
  const wholeCtrl = parseTerminalControlKey(chunk);
  if (wholeCtrl) return [{ type: wholeCtrl }];

  const tokens = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === '\x1b') {
      // Standalone ESC at end of chunk
      if (i + 1 >= chunk.length) {
        tokens.push({ type: 'escape' });
        i += 1;
        continue;
      }

      // CSI sequence: ESC [ ... finalByte
      if (chunk[i + 1] === '[') {
        let j = i + 2;
        while (j < chunk.length && !/[@-~_]/.test(chunk[j])) j += 1;
        const seq = chunk.slice(i, Math.min(chunk.length, j + 1));
        i = j + 1;

        const ctrl = parseTerminalControlKey(seq);
        if (ctrl) {
          tokens.push({ type: ctrl });
        } else if (seq === '\x1b[A' || seq === '\x1b[1;1A') {
          tokens.push({ type: 'up' });
        } else if (seq === '\x1b[B' || seq === '\x1b[1;1B') {
          tokens.push({ type: 'down' });
        } else if (seq === '\x1b[C' || seq === '\x1b[1;1C') {
          tokens.push({ type: 'right' });
        } else if (seq === '\x1b[D' || seq === '\x1b[1;1D') {
          tokens.push({ type: 'left' });
        } else if (seq === '\x1b[1;5D' || seq === '\x1b[1;3D' || seq === '\x1b[5D') {
          tokens.push({ type: 'word-left' });
        } else if (seq === '\x1b[1;5C' || seq === '\x1b[1;3C' || seq === '\x1b[5C') {
          tokens.push({ type: 'word-right' });
        } else if (seq === '\x1b[H' || seq === '\x1b[1~' || seq === '\x1b[7~') {
          tokens.push({ type: 'home' });
        } else if (seq === '\x1b[F' || seq === '\x1b[4~' || seq === '\x1b[8~') {
          tokens.push({ type: 'end' });
        } else if (seq === '\x1b[3~' || seq === '\x1b[3;1~') {
          tokens.push({ type: 'delete' });
        } else {
          tokens.push({ type: 'ignore' });
        }
        continue;
      }

      // SS3 sequence: ESC O A/B/C/D/H/F (application cursor mode)
      if (chunk[i + 1] === 'O' && i + 2 < chunk.length) {
        const code = chunk[i + 2];
        i += 3;
        if (code === 'A') tokens.push({ type: 'up' });
        else if (code === 'B') tokens.push({ type: 'down' });
        else if (code === 'C') tokens.push({ type: 'right' });
        else if (code === 'D') tokens.push({ type: 'left' });
        else if (code === 'H') tokens.push({ type: 'home' });
        else if (code === 'F') tokens.push({ type: 'end' });
        else tokens.push({ type: 'ignore' });
        continue;
      }

      // Alt + key sequences
      const next = chunk[i + 1];
      i += 2;
      if (next === '\r' || next === '\n') tokens.push({ type: 'enter' });
      else if (next === '\x7f' || next === '\b') tokens.push({ type: 'delete-word' });
      else if (next === 'b' || next === 'B') tokens.push({ type: 'word-left' });
      else if (next === 'f' || next === 'F') tokens.push({ type: 'word-right' });
      else tokens.push({ type: 'ignore' });
      continue;
    }

    const ch = chunk[i];
    if (ch === '\x03') {
      tokens.push({ type: 'ctrl+c' });
      i += 1;
    } else if (ch === '\x04') {
      tokens.push({ type: 'ctrl+d' });
      i += 1;
    } else if (ch === '\x01') {
      tokens.push({ type: 'home' });
      i += 1;
    } else if (ch === '\x05') {
      tokens.push({ type: 'end' });
      i += 1;
    } else if (ch === '\x17') {
      tokens.push({ type: 'delete-word' });
      i += 1;
    } else if (ch === '\x15') {
      tokens.push({ type: 'delete-line-start' });
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && chunk[i + 1] === '\n') i += 2;
      else i += 1;
      tokens.push({ type: 'enter' });
    } else if (ch === '\x7f' || ch === '\b') {
      tokens.push({ type: 'backspace' });
      i += 1;
    } else if (ch >= ' ' || ch === '\t') {
      // Collect contiguous printable text run (handles UTF-16 surrogate pairs & fast paste cleanly)
      let j = i + 1;
      while (j < chunk.length && (chunk[j] >= ' ' || chunk[j] === '\t') && chunk[j] !== '\x7f') {
        j += 1;
      }
      tokens.push({ type: 'text', value: chunk.slice(i, j) });
      i = j;
    } else {
      i += 1;
    }
  }

  return tokens;
}

/**
 * Interactive inline multi-line journal editor for `journal q` and `journal qt`:
 * - Soft-wraps every line with `│ ` left margin
 * - Full cursor navigation (arrows, Home/End, Ctrl+Left/Right, Backspace/Delete across lines)
 * - Ctrl+D triggers inline save confirmation (`Enter`/`y` save, `n`/`Esc` keep writing)
 * - Ctrl+C cancels without saving
 */
export function runInlineMultiLineEditor({
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => (buf += chunk));
      stdin.on('end', () => resolve({ cancelled: false, text: buf.trimEnd() }));
    });
  }

  return new Promise((resolve) => {
    const editor = new InlineMultiLineEditor('');
    let finished = false;
    let renderedRows = 0;
    let renderedCursorRow = 0;
    let scrollTop = 0;

    const getContentWidth = () => Math.max(16, (stdout.columns || 80) - 3);
    const getMaxViewport = () => Math.max(4, (stdout.rows || 24) - 5);

    const render = () => {
      const contentW = getContentWidth();
      const maxViewport = getMaxViewport();
      const layout = computeVisualLayout(editor.lines, editor.cursorRow, editor.cursorCol, contentW);

      if (layout.cursorVisualRow < scrollTop) {
        scrollTop = layout.cursorVisualRow;
      } else if (layout.cursorVisualRow >= scrollTop + maxViewport) {
        scrollTop = layout.cursorVisualRow - maxViewport + 1;
      }
      scrollTop = Math.max(
        0,
        Math.min(scrollTop, Math.max(0, layout.visualRows.length - maxViewport))
      );

      const visibleSlice = layout.visualRows.slice(scrollTop, scrollTop + maxViewport);
      const outRows = visibleSlice.map((vr) => `${DIM}│ ${RESET}${vr.text}`);

      if (editor.confirming) {
        outRows.push('');
        outRows.push(
          `  ${FG_OCHRE}${BOLD}Save & exit?${RESET} ${DIM}[Enter / y] save · [n / Esc] keep writing${RESET}`
        );
      }

      let buf = '\x1b[?2026h';
      if (renderedCursorRow > 0) {
        buf += `\x1b[${renderedCursorRow}A`;
      }
      buf += '\r';

      for (let i = 0; i < outRows.length; i++) {
        buf += outRows[i] + '\x1b[K';
        if (i < outRows.length - 1) buf += '\n';
      }

      if (outRows.length < renderedRows) {
        buf += '\x1b[J';
      }

      let targetRow;
      if (editor.confirming) {
        targetRow = outRows.length - 1;
      } else {
        targetRow = layout.cursorVisualRow - scrollTop;
        const moveUp = outRows.length - 1 - targetRow;
        if (moveUp > 0) buf += `\x1b[${moveUp}A`;
        buf += `\x1b[${3 + layout.cursorCellCol}G`;
      }

      buf += '\x1b[?2026l';
      stdout.write(buf);

      renderedRows = outRows.length;
      renderedCursorRow = targetRow;
    };

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdout.removeListener('resize', onResize);
      process.removeListener('SIGINT', onSigint);
      try {
        stdin.setRawMode(false);
      } catch {
        // ignore if already closed
      }
      stdin.pause();
    };

    const finish = (cancelled) => {
      if (finished) return;
      finished = true;

      // Clear any confirmation prompt cleanly so only the journal entry remains in scrollback
      if (editor.confirming) {
        editor.confirming = false;
        render();
      }

      const moveDown = Math.max(0, renderedRows - 1 - renderedCursorRow);
      if (moveDown > 0) stdout.write(`\x1b[${moveDown}B`);
      // Trailing blank line gives clean spacing before "Wrote to ..." / "Cancelled."
      stdout.write('\r\n\n');

      cleanup();
      resolve({ cancelled, text: cancelled ? '' : editor.getText() });
    };

    const onSigint = () => finish(true);
    const onResize = () => {
      if (!finished) render();
    };

    const handleToken = (tok) => {
      if (tok.type === 'ignore') return;
      if (tok.type === 'ctrl+c') {
        finish(true);
        return;
      }

      if (editor.confirming) {
        if (
          tok.type === 'enter' ||
          tok.type === 'shift+enter' ||
          tok.type === 'ctrl+d' ||
          (tok.type === 'text' && /^y$/i.test(tok.value.trim()))
        ) {
          finish(false);
          return;
        }
        // Any other key (n, Esc, Backspace, arrows, typing) returns cleanly to editing
        editor.confirming = false;
        return;
      }

      if (tok.type === 'ctrl+d') {
        if (!editor.hasContent()) {
          finish(false);
          return;
        }
        editor.confirming = true;
        return;
      }

      switch (tok.type) {
        case 'enter':
        case 'shift+enter':
          editor.insertNewLine();
          break;
        case 'backspace':
          editor.backspace();
          break;
        case 'delete':
          editor.deleteForward();
          break;
        case 'delete-word':
          editor.deleteWordBackward();
          break;
        case 'delete-line-start':
          editor.deleteToLineStart();
          break;
        case 'left':
          editor.moveLeft();
          break;
        case 'right':
          editor.moveRight();
          break;
        case 'up':
          editor.moveVertical(-1, getContentWidth());
          break;
        case 'down':
          editor.moveVertical(1, getContentWidth());
          break;
        case 'word-left':
          editor.moveWordLeft();
          break;
        case 'word-right':
          editor.moveWordRight();
          break;
        case 'home':
          editor.moveHome();
          break;
        case 'end':
          editor.moveEnd();
          break;
        case 'text':
          editor.insertText(tok.value);
          break;
        default:
          break;
      }
    };

    const onData = (chunk) => {
      const tokens = tokenizeTerminalInput(chunk);
      for (const tok of tokens) {
        if (finished) return;
        handleToken(tok);
      }
      if (!finished) render();
    };

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    process.on('SIGINT', onSigint);
    stdout.on('resize', onResize);
    stdin.on('data', onData);
    render();
  });
}
