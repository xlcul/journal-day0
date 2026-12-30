#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFilePathForDate } from '../server/storage.js';
import { getCurrentContext, isValidDateISO } from '../server/timeUtils.js';
import {
  BASE_URL,
  DATA_DIR,
  ROOT_DIR,
  apiRequest,
  expandEmojis,
  formatDividerLine,
  formatEditorialDate,
  wrapLineVisible,
} from './tui-shared.js';
import { runInlineMultiLineEditor } from './cli-editor.js';
import { runFallbackTui } from './tui-fallback.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';
const FG_OCHRE = '\x1b[38;2;212;151;90m';

function printHelp() {
  console.log(
    `
journal — Warm Editorial daily journal CLI & Neovim-style OpenTUI

Usage:
  journal tui [--fallback]               Neovim-style OpenTUI (Neo-tree, live Markdown, /prompt)
  journal qt [-n 12] [text]              Multi-line entry WITH timestamped divider (─── HH:MM ───)
  journal q  [-n 12] [text]              Multi-line entry WITHOUT divider
  journal "Your entry here :yay:"        Quick single-line append
  journal -t "Buy coffee beans"          Append a checkbox todo item (- [ ])
  journal -T "Started deep work"         Append entry prefixed with [HH:MM]
  journal todo "Call dentist"            Alias for -t
  journal read [YYYY-MM-DD]              Print today's (or a specific date's) journal
  journal open                           Open the portrait journal window in app mode
  journal nvim [YYYY-MM-DD]              Open the underlying Markdown file in Neovim
  journal update                         Pull latest updates (+ npm install if needed; hot-reloads dev server)

Multi-line controls (journal qt / journal q):
  Enter            New line (soft-wrapped lines keep the │ indent automatically)
  Arrow keys       Move cursor freely (Home/End, Ctrl+Left/Right, Backspace across lines)
  Ctrl+D           Prompt to confirm save & exit (Enter/y save · n/Esc keep writing)
  Ctrl+C           Cancel without saving

Environment:
  JOURNAL_URL      Server URL (default: https://localhost:3456)
  JOURNAL_TOKEN    Optional Bearer token for remote/hotspot servers
  JOURNAL_CA_CERT  Path to server cert.pem to trust (default: ./certs/cert.pem)
  JOURNAL_INSECURE Set to 1 to skip TLS verification for remote self-signed certs
  JOURNAL_DATA_DIR Local Markdown directory (used by 'journal nvim')
`.trim()
  );
}

function openJournalWindow() {
  const url = BASE_URL;
  const candidates = [
    ['chromium', [`--app=${url}`, '--window-size=504,820']],
    ['chromium-browser', [`--app=${url}`, '--window-size=504,820']],
    ['google-chrome', [`--app=${url}`, '--window-size=504,820']],
    ['brave-browser', [`--app=${url}`, '--window-size=504,820']],
  ];

  for (const [cmd, args] of candidates) {
    const check = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      stdio: 'ignore',
    });
    if (check.status === 0) {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.unref();
      console.log(`Opened portrait journal window (${url})`);
      return;
    }
  }

  const fallback =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  const child = spawn(fallback, [url], {
    detached: true,
    stdio: 'ignore',
    shell: process.platform === 'win32',
  });
  child.unref();
  console.log(`Opened ${url}`);
}

async function openInNvim(dateArg) {
  const ctx = getCurrentContext();
  const dateStr = dateArg && isValidDateISO(dateArg) ? dateArg : ctx.date;
  const filePath = getFilePathForDate(DATA_DIR, dateStr);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const child = spawn('nvim', [filePath], { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
}

async function readJournal(dateArg) {
  const endpoint =
    dateArg && isValidDateISO(dateArg) ? `/api/journal/${dateArg}` : '/api/journal/today';
  const day = await apiRequest(endpoint);
  const fmt = formatEditorialDate(day.date);
  console.log(`\n  ${BOLD}JOURNAL — ${fmt.short}${RESET} ${DIM}(${day.date})${RESET}`);
  console.log(`  ${DIM}${'─'.repeat(38)}${RESET}`);
  if (!day.sections || day.sections.length === 0) {
    console.log(`  ${DIM}(No entries yet)${RESET}\n`);
    return;
  }
  for (const sec of day.sections) {
    const stamp = sec.startedAt ? ` ${DIM}(${sec.startedAt})${RESET}` : '';
    console.log(`\n  ${BOLD}${sec.period}${RESET}${stamp}`);
    for (const line of sec.content.split('\n')) {
      const formatted = formatDividerLine(line, 24);
      console.log(formatted !== line ? `    ${DIM}${formatted}${RESET}` : `    ${line}`);
    }
  }
  console.log('');
}

function resolveDayNumber(days, targetDate) {
  const existing = (days || []).find((d) => d.date === targetDate);
  if (existing?.dayNumber) return existing.dayNumber;
  const allDates = [...new Set([...(days || []).map((d) => d.date), targetDate])].sort((a, b) =>
    a.localeCompare(b)
  );
  return Math.max(1, allDates.indexOf(targetDate) + 1);
}

function printRecentContext(day, { contextLines = 12, dayNumber = null } = {}) {
  if (contextLines <= 0) return;

  const fmt = formatEditorialDate(day.date);
  const dayLabel = dayNumber ? `DAY ${dayNumber} · ` : '';
  console.log(`  ${FG_OCHRE}${BOLD}${dayLabel}${fmt.short}${RESET} ${DIM}(${day.date})${RESET}`);
  console.log(`  ${DIM}${'─'.repeat(38)}${RESET}`);

  const wrapW = Math.max(36, (process.stdout.columns || 80) - 6);
  const allLines = [];
  for (const sec of day.sections || []) {
    allLines.push({
      kind: 'heading',
      text: `${sec.period}${sec.startedAt ? ` · ${sec.startedAt}` : ''}`,
    });
    for (const l of sec.content.split('\n')) {
      if (l.trim() === '') continue;
      const formatted = formatDividerLine(l, 22);
      if (formatted !== l) {
        allLines.push({ kind: 'divider', text: formatted });
      } else {
        for (const wrapped of wrapLineVisible(l, wrapW)) {
          allLines.push({ kind: 'body', text: wrapped });
        }
      }
    }
  }

  if (allLines.length === 0) {
    console.log(`${DIM}  (No entries yet for ${day.date})${RESET}`);
    return;
  }

  const tail = allLines.slice(-contextLines);
  if (allLines.length > contextLines) {
    console.log(`${DIM}  …${RESET}`);
  }
  for (const item of tail) {
    if (item.kind === 'heading') {
      console.log(`${DIM}  ${BOLD}${item.text}${RESET}`);
    } else {
      console.log(`${DIM}    ${item.text}${RESET}`);
    }
  }
}

async function runQuickEntry(args, { timestampSubheading }) {
  let contextLines = 12;
  const inlineParts = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-n' || a === '--lines') && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1], 10);
      if (!Number.isNaN(parsed) && parsed >= 0) contextLines = parsed;
      i += 1;
    } else {
      inlineParts.push(a);
    }
  }

  let rawText = inlineParts.join(' ').trim();

  if (!rawText) {
    const [day, daysData] = await Promise.all([
      apiRequest('/api/journal/today'),
      apiRequest('/api/days', {}, { throwOnError: true }).catch(() => ({ days: [] })),
    ]);
    const ctx = day.context || getCurrentContext();
    const dayNumber = resolveDayNumber(daysData.days || [], day.date);

    console.log('');
    printRecentContext(day, { contextLines, dayNumber });
    console.log('');
    const headerStamp = timestampSubheading ? ` · ─── ${ctx.time} ───` : '';
    console.log(
      `  ${BOLD}${ctx.period}${headerStamp}${RESET}  ${DIM}(Ctrl+D to save · Ctrl+C to cancel)${RESET}`
    );

    const result = await runInlineMultiLineEditor();
    if (result.cancelled) {
      console.log(`${DIM}  Cancelled.${RESET}\n`);
      return;
    }
    rawText = result.text;
    if (!rawText) {
      console.log(`${DIM}  Empty entry — nothing written.${RESET}\n`);
      return;
    }
  }

  const text = expandEmojis(rawText);
  const saved = await apiRequest('/api/journal/append', {
    method: 'POST',
    body: JSON.stringify({
      text,
      timestampSubheading,
      blankLineBefore: true,
    }),
  });

  const targetSection = saved.sections[saved.sections.length - 1];
  console.log(`  Wrote to ${saved.date} - ${targetSection?.period || getCurrentContext().period}\n`);
}

function parseSemver(v) {
  const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function isVersionAtLeast(v, minMajor, minMinor) {
  const [maj, min] = parseSemver(v);
  return maj > minMajor || (maj === minMajor && min >= minMinor);
}

const OPENTUI_UNAVAILABLE_EXIT = 78;

function spawnOpenTuiChild(cmd, childArgs) {
  return new Promise((resolve) => {
    const ignoreSigint = () => {};
    process.on('SIGINT', ignoreSigint);
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGINT', ignoreSigint);
      resolve(result);
    };

    const child = spawn(cmd, childArgs, { stdio: 'inherit' });
    child.on('error', () => done({ fallback: true, code: 1 }));
    child.on('exit', (code, signal) => {
      if (signal === 'SIGINT' || signal === 'SIGTERM' || code === 0 || code === 130) {
        done({ fallback: false, code: 0 });
      } else if (code === OPENTUI_UNAVAILABLE_EXIT) {
        done({ fallback: true, code });
      } else {
        done({ fallback: false, code: code ?? 1 });
      }
    });
  });
}

/**
 * Launch the full Neovim-style OpenTUI app (`bin/tui-opentui.js`) via Bun or Node 26.4+ --experimental-ffi.
 * Automatically falls back to the zero-dependency alternate-screen TUI on unsupported platforms (e.g. Termux).
 */
async function launchTui(args) {
  const forceFallback = args.includes('--fallback');
  const openTuiPkg = path.join(ROOT_DIR, 'node_modules', '@opentui', 'core', 'package.json');
  const openTuiEntry = path.join(__dirname, 'tui-opentui.js');

  if (!forceFallback && fsSync.existsSync(openTuiPkg) && fsSync.existsSync(openTuiEntry)) {
    // 1. Prefer Bun if available on PATH (fast native FFI, zero flags)
    const bunCmd = process.platform === 'win32' ? 'bun.exe' : 'bun';
    const bunCheck = spawnSync(bunCmd, ['--version'], { stdio: 'pipe', encoding: 'utf8' });
    if (bunCheck.status === 0) {
      const res = await spawnOpenTuiChild(bunCmd, [openTuiEntry]);
      if (!res.fallback) {
        if (res.code !== 0) process.exit(res.code);
        return;
      }
    }

    // 2. Otherwise use Node 26.4+ with --experimental-ffi
    if (isVersionAtLeast(process.versions.node, 26, 4)) {
      const res = await spawnOpenTuiChild(process.execPath, [
        '--no-warnings',
        '--experimental-ffi',
        openTuiEntry,
      ]);
      if (!res.fallback) {
        if (res.code !== 0) process.exit(res.code);
        return;
      }
    }
  }

  // 3. Universal zero-dependency fallback (Android Termux / older Node without Bun)
  await runFallbackTui({
    onQuickAppend: () => runQuickEntry([], { timestampSubheading: true }),
  });
}

function runUpdate() {
  const git = (gitArgs, capture = false) =>
    spawnSync('git', gitArgs, {
      cwd: ROOT_DIR,
      stdio: capture ? 'pipe' : 'inherit',
      encoding: 'utf8',
    });

  const beforeHead = (git(['rev-parse', 'HEAD'], true).stdout || '').trim();
  console.log(`\n  ${BOLD}Updating journal-app${RESET} ${DIM}(${ROOT_DIR})${RESET}\n`);

  const pull = git(['pull', '--ff-only'], false);
  if (pull.status !== 0) {
    console.error(
      `\n  git pull failed. If local files conflict, run:\n    git stash && journal update\n`
    );
    process.exit(pull.status ?? 1);
  }

  const afterHead = (git(['rev-parse', 'HEAD'], true).stdout || '').trim();
  if (!beforeHead || beforeHead === afterHead) {
    console.log(`\n  ${DIM}Already up to date.${RESET}\n`);
    return;
  }

  const diffOut = (git(['diff', '--name-only', beforeHead, afterHead], true).stdout || '').trim();
  const changed = diffOut ? diffOut.split(/\r?\n/).filter(Boolean) : [];
  const pkgChanged = changed.includes('package.json');
  const serverChanged = changed.some((f) => f.startsWith('server/'));
  const publicChanged = changed.some((f) => f.startsWith('public/'));

  if (pkgChanged) {
    console.log(`\n  ${BOLD}package.json changed — running npm install…${RESET}\n`);
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const inst = spawnSync(npmCmd, ['install'], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (inst.status !== 0) process.exit(inst.status ?? 1);
  }

  console.log(`\n  ${BOLD}Updated ${changed.length} file${changed.length === 1 ? '' : 's'}.${RESET}`);
  if (serverChanged || publicChanged) {
    console.log(
      `  ${DIM}Running 'npm run dev'? Server & open browser tabs reload automatically.${RESET}`
    );
    if (serverChanged) {
      console.log(`  ${DIM}Running 'npm start'? Restart the server to apply server/ changes.${RESET}`);
    }
  }
  console.log('');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    printHelp();
    return;
  }

  const cmd = args[0];
  if (cmd === 'update' || cmd === 'pull') {
    runUpdate();
    return;
  }
  if (cmd === 'tui') {
    await launchTui(args.slice(1));
    return;
  }
  if (cmd === 'qt') {
    await runQuickEntry(args.slice(1), { timestampSubheading: true });
    return;
  }
  if (cmd === 'q') {
    await runQuickEntry(args.slice(1), { timestampSubheading: false });
    return;
  }
  if (cmd === 'open') {
    openJournalWindow();
    return;
  }
  if (cmd === 'read') {
    await readJournal(args[1]);
    return;
  }
  if (cmd === 'nvim') {
    await openInNvim(args[1]);
    return;
  }

  let todo = false;
  let withTimestamp = false;
  const textParts = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (i === 0 && a === 'todo') {
      todo = true;
    } else if (a === '-t' || a === '--todo') {
      todo = true;
    } else if (a === '-T' || a === '--time') {
      withTimestamp = true;
    } else {
      textParts.push(a);
    }
  }

  const rawText = textParts.join(' ').trim();
  if (!rawText) {
    printHelp();
    process.exit(1);
  }

  const text = expandEmojis(rawText);
  const saved = await apiRequest('/api/journal/append', {
    method: 'POST',
    body: JSON.stringify({ text, todo, withTimestamp }),
  });

  const lastSection = saved.sections[saved.sections.length - 1];
  console.log(`Wrote to ${saved.date} - ${lastSection?.period || getCurrentContext().period}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
