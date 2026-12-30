import { shufflePrompts } from '../public/journalPrompts.js';
import { getCurrentContext } from '../server/timeUtils.js';
import {
  apiRequest,
  bufferTextToSections,
  countBufferWords,
  displayWidth,
  findPeriodAtLine,
  formatEditorialDate,
  mapBookmarkedLines,
  padEndVisible,
  parseTerminalControlKey,
  sectionsToBufferText,
  truncateVisible,
  wrapLineVisible,
} from './tui-shared.js';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const ITALIC = '\x1b[3m';
const FG_INK = '\x1b[38;2;235;230;220m';
const FG_BODY = '\x1b[38;2;217;211;199m';
const FG_MUTED = '\x1b[38;2;156;152;142m';
const FG_FAINT = '\x1b[38;2;107;104;96m';
const FG_OCHRE = '\x1b[38;2;212;151;90m';
const FG_SAGE = '\x1b[38;2;141;163;121m';
const FG_WINE = '\x1b[38;2;166;98;112m';
const FG_FLOOR = '\x1b[38;2;20;20;19m';
const BG_FLOOR = '\x1b[48;2;20;20;19m';
const BG_PAPER = '\x1b[48;2;27;26;24m';
const BG_CURSOR = '\x1b[48;2;34;32;29m';
const BG_CONTROL = '\x1b[48;2;38;37;34m';
const BG_BOOKMARK = '\x1b[48;2;40;29;32m';
const BG_OCHRE = '\x1b[48;2;212;151;90m';
const BG_WINE = '\x1b[48;2;166;98;112m';

function highlightDisplayLine(raw, text, width) {
  const safe = truncateVisible(text, width);
  const pad = Math.max(0, width - displayWidth(safe));
  const spaces = ' '.repeat(pad);

  if (/^##\s+(Morning|Afternoon|Evening)/.test(raw)) {
    return `${FG_OCHRE}${BOLD}${safe}${RESET}${spaces}`;
  }
  if (/^(?:---+|\u2500{3,})/.test(raw)) {
    return `${FG_FAINT}${safe}${RESET}${spaces}`;
  }
  if (/^- \[[xX]\] /.test(raw)) {
    const body = safe.replace(/^- \[[xX]\] /, '');
    return `${FG_SAGE}${BOLD}[✓]${RESET} ${FG_FAINT}${body}${RESET}${spaces}`;
  }
  if (/^- \[ \] /.test(raw)) {
    const body = safe.replace(/^- \[ \] /, '');
    return `${FG_OCHRE}[ ]${RESET} ${FG_BODY}${body}${RESET}${spaces}`;
  }
  if (/^>\s?/.test(raw)) {
    return `${FG_INK}${ITALIC}${safe}${RESET}${spaces}`;
  }
  return `${FG_BODY}${safe}${RESET}${spaces}`;
}

/**
 * Zero-dependency Neovim-style fallback TUI (used on Android Termux or Node < 26.4 without Bun).
 * Uses alternate screen buffer, grapheme-safe Unicode/emoji display widths, full vertical scroll,
 * Neo-tree sidebar toggle, line numbers, sign column, Lualine, and /prompt modal.
 */
export async function runFallbackTui({ onQuickAppend } = {}) {
  if (!process.stdin.isTTY) {
    const day = await apiRequest('/api/journal/today');
    console.log(sectionsToBufferText(day.sections || []));
    return;
  }

  let daysData = await apiRequest('/api/days');
  let bmData = await apiRequest('/api/bookmarks');
  let days = daysData.days || [];
  let bookmarks = bmData.bookmarks || [];

  const todayIso = getCurrentContext().date;
  let dates = [...new Set([todayIso, ...days.map((d) => d.date)])].sort((a, b) => a.localeCompare(b));
  let dateIdx = Math.max(0, dates.indexOf(todayIso));
  let activeDay = await apiRequest(`/api/journal/${dates[dateIdx]}`);
  let bufferLines = sectionsToBufferText(activeDay.sections || []).split('\n');
  let cursorLine = Math.max(0, bufferLines.length - 1);
  let scrollTop = 0;
  let sidebarOpen = (process.stdout.columns || 80) >= 72;
  let mode = 'NORMAL'; // 'NORMAL' | 'PROMPT'
  let promptDeck = [];
  let promptIdx = 0;
  let statusMsg = '';

  const getDayNum = (iso) => {
    const found = days.find((d) => d.date === iso);
    if (found?.dayNumber) return found.dayNumber;
    return Math.max(1, dates.indexOf(iso) + 1);
  };

  const reloadAll = async (targetDate = dates[dateIdx]) => {
    daysData = await apiRequest('/api/days');
    bmData = await apiRequest('/api/bookmarks');
    days = daysData.days || [];
    bookmarks = bmData.bookmarks || [];
    dates = [...new Set([todayIso, ...days.map((d) => d.date)])].sort((a, b) => a.localeCompare(b));
    dateIdx = Math.max(0, dates.indexOf(targetDate));
    activeDay = await apiRequest(`/api/journal/${dates[dateIdx]}`);
    bufferLines = sectionsToBufferText(activeDay.sections || []).split('\n');
    cursorLine = Math.min(cursorLine, Math.max(0, bufferLines.length - 1));
  };

  const render = () => {
    const cols = Math.max(48, process.stdout.columns || 80);
    const rows = Math.max(14, process.stdout.rows || 24);
    const innerW = cols - 2;
    const showTree = sidebarOpen && innerW >= 62;
    const treeW = showTree ? 24 : 0;
    const mainW = innerW - (showTree ? treeW + 1 : 0);
    const bodyRows = Math.max(4, rows - 7);
    const gutterW = 6; // " 123▌ "
    const contentW = Math.max(12, mainW - gutterW);
    const B = `${BG_FLOOR}${FG_FAINT}`;

    // Flatten bufferLines into visual wrapped rows with source line indices
    const bookmarkedMap = mapBookmarkedLines(bufferLines, bookmarks, activeDay.date);
    const visualRows = [];
    let cursorVisualRow = 0;

    if (bufferLines.length === 1 && bufferLines[0] === '') {
      visualRows.push({
        lineIdx: 0,
        firstWrap: true,
        raw: '',
        text: "(No entries yet — press 'a' to write or 'p' for /prompt)",
        isPlaceholder: true,
      });
    } else {
      bufferLines.forEach((raw, lineIdx) => {
        const wrapped = wrapLineVisible(raw, contentW);
        wrapped.forEach((seg, wIdx) => {
          if (lineIdx === cursorLine && wIdx === 0) cursorVisualRow = visualRows.length;
          visualRows.push({ lineIdx, firstWrap: wIdx === 0, raw, text: seg, isPlaceholder: false });
        });
      });
    }

    // Clamp scrollTop so cursor is always visible
    if (cursorVisualRow < scrollTop) scrollTop = cursorVisualRow;
    if (cursorVisualRow >= scrollTop + bodyRows) scrollTop = cursorVisualRow - bodyRows + 1;
    scrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, visualRows.length - bodyRows)));

    // Build sidebar rows
    const treeRows = [];
    if (showTree) {
      treeRows.push(`${BG_CONTROL}${FG_OCHRE}${padEndVisible(' EXPLORER · Days', treeW)}${RESET}`);
      const listDays = [...days];
      if (!listDays.some((d) => d.date === todayIso)) {
        listDays.unshift({ date: todayIso, periods: [] });
      }
      for (const d of listDays) {
        const fmt = formatEditorialDate(d.date);
        const active = d.date === activeDay.date;
        const mark = active ? '●' : '▸';
        const label = truncateVisible(` ${mark} DAY ${getDayNum(d.date)} · ${fmt.dayMonth}`, treeW);
        const fg = active ? FG_OCHRE : FG_MUTED;
        const bg = active ? BG_CONTROL : BG_FLOOR;
        treeRows.push(`${bg}${fg}${padEndVisible(label, treeW)}${RESET}`);
        if (active && d.periods?.length) {
          d.periods.forEach((p, idx) => {
            const br = idx === d.periods.length - 1 ? '└─' : '├─';
            const sub = truncateVisible(`   ${br} ${p}`, treeW);
            treeRows.push(`${BG_FLOOR}${FG_FAINT}${padEndVisible(sub, treeW)}${RESET}`);
          });
        }
      }
    }

    const rowsOut = [];
    const ctx = getCurrentContext();
    const fmt = formatEditorialDate(activeDay.date);
    const dayNum = getDayNum(activeDay.date);

    // Row 1: Top outer border
    rowsOut.push(`${B}╭${'─'.repeat(innerW)}╮${RESET}`);

    // Row 2: Top Status Bar
    const tabLeftRaw = ` DAY ${dayNum} · ${fmt.short} `;
    const tabLeftMax = Math.max(0, innerW - 9);
    const tabLeft = `${BG_OCHRE}${FG_FLOOR} JOURNAL ${RESET}${BG_CONTROL}${FG_INK}${truncateVisible(tabLeftRaw, tabLeftMax)}${RESET}`;
    const tabRem = Math.max(0, innerW - displayWidth(tabLeft));
    const tabRightPlain = truncateVisible(`${ctx.period.toLowerCase()} ${ctx.time} `, tabRem);
    const tabRight = `${BG_FLOOR}${FG_MUTED}${tabRightPlain}${RESET}`;
    const tabGap = Math.max(0, tabRem - displayWidth(tabRightPlain));
    rowsOut.push(`${B}│${RESET}${tabLeft}${BG_FLOOR}${' '.repeat(tabGap)}${tabRight}${B}│${RESET}`);

    // Row 3: Header divider
    const topSep = showTree
      ? `├${'─'.repeat(treeW)}┬${'─'.repeat(mainW)}┤`
      : `├${'─'.repeat(innerW)}┤`;
    rowsOut.push(`${B}${topSep}${RESET}`);

    // Rows 4..(rows-4): Sidebar + Buffer Text Area
    for (let r = 0; r < bodyRows; r++) {
      let leftStr = '';
      if (showTree) {
        const tRow = treeRows[r] || `${BG_FLOOR}${' '.repeat(treeW)}${RESET}`;
        leftStr = `${tRow}${B}│${RESET}`;
      }

      if (mode === 'PROMPT') {
        const pText = promptDeck[promptIdx] || '';
        const wrappedP = wrapLineVisible(pText, Math.max(16, mainW - 8));
        const midStart = Math.max(1, Math.floor((bodyRows - wrappedP.length - 4) / 2));
        let cell = `${BG_PAPER}${' '.repeat(mainW)}${RESET}`;
        if (r === midStart) {
          const hdr = truncateVisible(`  /prompt (${promptIdx + 1} / ${promptDeck.length})`, mainW);
          cell = `${BG_CONTROL}${FG_OCHRE}${BOLD}${padEndVisible(hdr, mainW)}${RESET}`;
        } else if (r >= midStart + 2 && r < midStart + 2 + wrappedP.length) {
          const line = truncateVisible(`  ${wrappedP[r - (midStart + 2)]}`, mainW);
          cell = `${BG_CONTROL}${FG_INK}${ITALIC}${padEndVisible(line, mainW)}${RESET}`;
        } else if (r === midStart + 3 + wrappedP.length) {
          const hint = truncateVisible('  j/k step · Enter insert · Esc cancel', mainW);
          cell = `${BG_CONTROL}${FG_MUTED}${padEndVisible(hint, mainW)}${RESET}`;
        }
        rowsOut.push(`${B}│${RESET}${leftStr}${cell}${B}│${RESET}`);
        continue;
      }

      const vr = visualRows[scrollTop + r];
      if (!vr) {
        const tilde = `${BG_FLOOR}${FG_FAINT}   ~  ${RESET}${BG_PAPER}${' '.repeat(contentW)}${RESET}`;
        rowsOut.push(`${B}│${RESET}${leftStr}${tilde}${B}│${RESET}`);
        continue;
      }

      const isCur = vr.lineIdx === cursorLine;
      const isBm = bookmarkedMap.has(vr.lineIdx);
      const isQuote = /^>\s?/.test(vr.raw);
      const isHead = /^##\s+(Morning|Afternoon|Evening)/.test(vr.raw);

      const numStr = vr.firstWrap ? String(vr.lineIdx + 1).padStart(3, ' ') : '   ';
      const sign = isHead
        ? `${FG_OCHRE}▌`
        : isBm
        ? `${FG_WINE}▎`
        : isQuote
        ? `${FG_OCHRE}▎`
        : ' ';
      const rowBg = isBm ? BG_BOOKMARK : isQuote ? BG_CONTROL : isCur ? BG_CURSOR : BG_PAPER;
      const gutterBg = isBm ? BG_BOOKMARK : isCur ? BG_CONTROL : BG_FLOOR;
      const numFg = isCur ? FG_OCHRE : FG_FAINT;

      const gutter = `${gutterBg}${numFg} ${numStr}${sign}${gutterBg} ${RESET}`;
      const bodyCell = vr.isPlaceholder
        ? `${rowBg}${FG_FAINT}${padEndVisible(truncateVisible(vr.text, contentW), contentW)}${RESET}`
        : `${rowBg}${highlightDisplayLine(vr.raw, vr.text, contentW)}${RESET}`;

      rowsOut.push(`${B}│${RESET}${leftStr}${gutter}${bodyCell}${B}│${RESET}`);
    }

    // Row N-3: Footer divider
    const botSep = showTree
      ? `├${'─'.repeat(treeW)}┴${'─'.repeat(mainW)}┤`
      : `├${'─'.repeat(innerW)}┤`;
    rowsOut.push(`${B}${botSep}${RESET}`);

    // Row N-2: Lualine footer bar
    const words = countBufferWords(bufferLines.join('\n'));
    const period = findPeriodAtLine(bufferLines, cursorLine) || ctx.period;
    const pct =
      bufferLines.length <= 1 ? 100 : Math.round(((cursorLine + 1) / bufferLines.length) * 100);
    const pillBg = mode === 'PROMPT' ? BG_WINE : BG_OCHRE;
    const pillFg = mode === 'PROMPT' ? FG_INK : FG_FLOOR;
    const pillText = ` ${mode} `;
    const luaCtxText = truncateVisible(
      ` DAY ${dayNum} · ${period} │ ${words}w `,
      Math.max(0, innerW - displayWidth(pillText))
    );
    const luaLeft = `${pillBg}${pillFg}${pillText}${RESET}${BG_CONTROL}${FG_INK}${luaCtxText}${RESET}`;
    const luaRem = Math.max(0, innerW - displayWidth(luaLeft));
    const luaRightPlain = truncateVisible(
      `★ ${bookmarks.length} │ Ln ${cursorLine + 1}/${bufferLines.length} │ ${pct}% `,
      luaRem
    );
    const luaRight = `${BG_CONTROL}${FG_MUTED}${luaRightPlain}${RESET}`;
    const luaGap = Math.max(0, luaRem - displayWidth(luaRightPlain));
    rowsOut.push(`${B}│${RESET}${luaLeft}${BG_CONTROL}${' '.repeat(luaGap)}${luaRight}${B}│${RESET}`);

    // Row N-1: Command/hint row
    const msg = statusMsg
      ? ` ${statusMsg}`
      : ' j/k scroll · a write · p /prompt · Space todo · b bookmark · [/] day · e tree · Ctrl+C/q quit';
    const msgColor = statusMsg ? FG_SAGE : FG_FAINT;
    rowsOut.push(
      `${B}│${RESET}${BG_FLOOR}${msgColor}${padEndVisible(truncateVisible(msg, innerW), innerW)}${B}│${RESET}`
    );

    // Row N: Bottom outer border
    rowsOut.push(`${B}╰${'─'.repeat(innerW)}╯${RESET}`);

    // Synchronized in-place render: explicit 1-based row addressing, zero newlines -> impossible to scroll!
    const frame = rowsOut.map((line, i) => `\x1b[${i + 1};1H${line}\x1b[K`).join('');
    process.stdout.write(`\x1b[?2026h${frame}\x1b[?2026l`);
  };

  const stdin = process.stdin;
  const enterScreen = () => {
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
  };
  const leaveScreen = () => {
    try {
      stdin.setRawMode(false);
    } catch {
      // ignore if stream already closed
    }
    stdin.pause();
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  };

  const onResize = () => render();
  process.stdout.on('resize', onResize);

  enterScreen();
  render();

  return new Promise((resolve) => {
    let exited = false;
    const exit = () => {
      if (exited) return;
      exited = true;
      stdin.removeListener('data', onData);
      process.stdout.removeListener('resize', onResize);
      process.removeListener('SIGINT', exit);
      process.removeListener('SIGTERM', exit);
      if (process.platform === 'win32') process.removeListener('SIGBREAK', exit);
      leaveScreen();
      resolve();
    };

    process.on('SIGINT', exit);
    process.on('SIGTERM', exit);
    if (process.platform === 'win32') process.on('SIGBREAK', exit);

    const onData = async (chunk) => {
      statusMsg = '';
      const ctrlKey = parseTerminalControlKey(chunk);
      if (ctrlKey === 'ignore') return;
      if (ctrlKey === 'ctrl+c') {
        exit();
        return;
      }

      if (mode === 'PROMPT') {
        if (ctrlKey === 'escape' || chunk === 'q') {
          mode = 'NORMAL';
          render();
          return;
        }
        if (chunk === '\x1b[B' || chunk === 'j' || chunk === '\x1b[C') {
          promptIdx = (promptIdx + 1) % promptDeck.length;
          render();
          return;
        }
        if (chunk === '\x1b[A' || chunk === 'k' || chunk === '\x1b[D') {
          promptIdx = (promptIdx - 1 + promptDeck.length) % promptDeck.length;
          render();
          return;
        }
        if (ctrlKey === 'enter' || chunk === '\r' || chunk === '\n') {
          const chosen = promptDeck[promptIdx];
          mode = 'NORMAL';
          await apiRequest('/api/journal/append', {
            method: 'POST',
            body: JSON.stringify({ text: `> ${chosen}`, blankLineBefore: true }),
          });
          await reloadAll(todayIso);
          cursorLine = Math.max(0, bufferLines.length - 1);
          statusMsg = 'Inserted prompt into today';
          render();
        }
        return;
      }

      if (chunk === 'q') {
        exit();
        return;
      }
      if (chunk === 'j' || chunk === '\x1b[B') {
        cursorLine = Math.min(bufferLines.length - 1, cursorLine + 1);
        render();
        return;
      }
      if (chunk === 'k' || chunk === '\x1b[A') {
        cursorLine = Math.max(0, cursorLine - 1);
        render();
        return;
      }
      if (ctrlKey === 'ctrl+d') {
        cursorLine = Math.min(bufferLines.length - 1, cursorLine + 10);
        render();
        return;
      }
      if (ctrlKey === 'ctrl+u') {
        cursorLine = Math.max(0, cursorLine - 10);
        render();
        return;
      }
      if (chunk === 'g') {
        cursorLine = 0;
        render();
        return;
      }
      if (chunk === 'G') {
        cursorLine = Math.max(0, bufferLines.length - 1);
        render();
        return;
      }
      if (chunk === 'e' || ctrlKey === 'ctrl+b') {
        sidebarOpen = !sidebarOpen;
        render();
        return;
      }
      if (chunk === '[' || chunk === '\x1b[D') {
        if (dateIdx > 0) {
          dateIdx -= 1;
          await reloadAll(dates[dateIdx]);
          cursorLine = 0;
          render();
        }
        return;
      }
      if (chunk === ']' || chunk === '\x1b[C') {
        if (dateIdx < dates.length - 1) {
          dateIdx += 1;
          await reloadAll(dates[dateIdx]);
          cursorLine = 0;
          render();
        }
        return;
      }
      if (chunk === 'p') {
        promptDeck = shufflePrompts();
        promptIdx = 0;
        mode = 'PROMPT';
        render();
        return;
      }
      if (chunk === ' ' || chunk === 'x') {
        const cur = bufferLines[cursorLine] || '';
        if (/^- \[ \] /.test(cur)) {
          bufferLines[cursorLine] = cur.replace(/^- \[ \] /, '- [x] ');
        } else if (/^- \[[xX]\] /.test(cur)) {
          bufferLines[cursorLine] = cur.replace(/^- \[[xX]\] /, '- [ ] ');
        } else {
          return;
        }
        const sections = bufferTextToSections(bufferLines.join('\n'), activeDay.date);
        await apiRequest(`/api/journal/${activeDay.date}`, {
          method: 'POST',
          body: JSON.stringify({ sections }),
        });
        statusMsg = 'Toggled task';
        render();
        return;
      }
      if (chunk === 'b') {
        const raw = (bufferLines[cursorLine] || '')
          .replace(/^>\s?/, '')
          .replace(/^- \[[ xX]\]\s+/, '')
          .trim();
        if (raw && !/^##\s/.test(bufferLines[cursorLine] || '')) {
          const period = findPeriodAtLine(bufferLines, cursorLine);
          await apiRequest('/api/bookmarks', {
            method: 'POST',
            body: JSON.stringify({ text: raw, date: activeDay.date, period }),
          });
          await reloadAll(activeDay.date);
          statusMsg = 'Saved ★ bookmark';
          render();
        }
        return;
      }
      if ((chunk === 'a' || chunk === 'i') && typeof onQuickAppend === 'function') {
        stdin.removeListener('data', onData);
        leaveScreen();
        await onQuickAppend();
        await reloadAll(todayIso);
        cursorLine = Math.max(0, bufferLines.length - 1);
        statusMsg = 'Entry saved';
        enterScreen();
        stdin.on('data', onData);
        render();
      }
    };

    stdin.on('data', onData);
  });
}
