import fsSync from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMOJI_LIST } from '../public/emojis.js';
import { parseJournalMarkdown } from '../server/storage.js';
import { getCurrentContext, PERIODS } from '../server/timeUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

export const BASE_URL = (process.env.JOURNAL_URL || 'https://localhost:3456').replace(/\/+$/, '');
export const TOKEN = process.env.JOURNAL_TOKEN || '';
export const DATA_DIR = process.env.JOURNAL_DATA_DIR || path.join(ROOT_DIR, 'data');
export const CA_CERT_PATH = process.env.JOURNAL_CA_CERT || path.join(ROOT_DIR, 'certs', 'cert.pem');
export const INSECURE_TLS =
  process.env.JOURNAL_INSECURE === '1' || process.env.JOURNAL_INSECURE === 'true';

export const EMOJI_MAP = new Map(EMOJI_LIST.map((e) => [e.code, e.glyph]));

// Warm Editorial Ink Palette (matches Windows Terminal + Web App)
export const THEME = Object.freeze({
  bgFloor: '#141413',
  bgPaper: '#1b1a18',
  bgCursorLine: '#22201d',
  bgControl: '#262522',
  bgControlHover: '#302e2a',
  bgBookmark: '#281d20',
  border: '#353430',
  borderStrong: '#4a4842',
  ink: '#ebe6dc',
  body: '#d9d3c7',
  muted: '#9c988e',
  faint: '#6b6860',
  ochre: '#d4975a',
  sage: '#8da379',
  gold: '#d4a65a',
  slate: '#7a95a8',
  teal: '#7da69e',
  wine: '#a66270',
  red: '#c4746e',
});

export function expandEmojis(text) {
  return String(text || '').replace(/:([a-z0-9_]+):/gi, (full, code) => {
    return EMOJI_MAP.get(code.toLowerCase()) || full;
  });
}

export function formatEditorialDate(iso) {
  const [y, m, d] = String(iso || '2026-01-01').split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const mon = dt.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
  const dow = dt.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
  const monthKey = dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }).toUpperCase();
  return {
    dayMonth: `${String(d).padStart(2, '0')} ${mon}`,
    dow,
    monthKey,
    short: `${String(d).padStart(2, '0')} ${mon} · ${dow}`,
  };
}

/**
 * HTTP/HTTPS client with local CA cert pinning and optional Bearer token auth.
 * When `throwOnError` is true (used inside TUI), rejects instead of calling process.exit().
 */
export function apiRequest(endpoint, options = {}, { throwOnError = false } = {}) {
  const url = new URL(`${BASE_URL}${endpoint}`);
  const isHttps = url.protocol === 'https:';
  const bodyStr = options.body ? String(options.body) : null;

  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  if (bodyStr) headers['Content-Length'] = Buffer.byteLength(bodyStr);

  const reqOpts = {
    method: options.method || 'GET',
    hostname: url.hostname,
    port: url.port || (isHttps ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    headers,
  };

  if (isHttps) {
    if (INSECURE_TLS) {
      reqOpts.rejectUnauthorized = false;
    } else if (fsSync.existsSync(CA_CERT_PATH)) {
      reqOpts.ca = fsSync.readFileSync(CA_CERT_PATH);
    }
  }

  return new Promise((resolve, reject) => {
    const client = isHttps ? https : http;
    const req = client.request(reqOpts, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (raw += chunk));
      res.on('end', () => {
        let parsed = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          parsed = { error: raw || res.statusMessage };
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg = `Error (${res.statusCode}): ${parsed.error || res.statusMessage}`;
          if (throwOnError) {
            reject(new Error(msg));
            return;
          }
          console.error(msg);
          process.exit(1);
        }
        resolve(parsed);
      });
    });

    req.on('error', (err) => {
      const msg =
        err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
        err.code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
        err.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
          ? `TLS verification failed for ${BASE_URL} (${err.code}). Set JOURNAL_CA_CERT or JOURNAL_INSECURE=1.`
          : `Could not reach journal server at ${BASE_URL}. Start it with: npm start`;
      if (throwOnError) {
        reject(new Error(msg));
        return;
      }
      console.error(msg);
      process.exit(1);
    });

    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

const TUI_HEADING_RE =
  /^##\s+(Morning|Afternoon|Evening)(?:\s*(?:·\s*(\d{2}:\d{2})|<!--\s*started:\s*(\d{2}:\d{2})\s*-->))?\s*$/;
const TUI_DIVIDER_RE =
  /^(?:---+|\u2500{3,})(?:\s*(?:(\d{2}:\d{2})\s*\u2500*|<!--\s*(?:at:\s*)?(\d{2}:\d{2})\s*-->))?\s*$/;

/**
 * Format a canonical Markdown divider (`--- <!-- at: HH:MM -->` or `---`) cleanly for terminal display.
 * Returns the original line if it is not a divider.
 */
export function formatDividerLine(line, width = 28) {
  const dm = String(line || '').match(TUI_DIVIDER_RE);
  if (!dm) return line;
  const t = dm[1] || dm[2];
  return t ? `─── ${t} ${'─'.repeat(width)}` : '─'.repeat(width + 8);
}

/**
 * Parse control / modified key sequences across legacy VT, Kitty CSI u, xterm modifyOtherKeys,
 * and Windows Terminal win32-input-mode so Ctrl+C / Ctrl+D / Shift+Enter / Esc work reliably everywhere.
 */
export function parseTerminalControlKey(chunk) {
  if (!chunk) return null;

  // Kitty key-release events (:3u) should be ignored rather than triggering actions
  if (/^\x1b\[\d+(?:;\d+)?:3u$/.test(chunk)) return 'ignore';

  // Legacy Ctrl+C anywhere in chunk
  if (chunk.includes('\x03')) return 'ctrl+c';

  // Kitty CSI u / modifyOtherKeys Ctrl+C (incl. Ctrl+Shift+C)
  if (/^\x1b\[(?:99|67);(?:5|6)(?::[12])?u$|^\x1b\[27;(?:5|6);(?:99|67)~$/.test(chunk)) {
    return 'ctrl+c';
  }

  // Windows Terminal win32-input-mode: CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _
  const win32 = chunk.match(/^\x1b\[(\d+);(\d+);(\d+);([01]);(\d+);(\d+)_$/);
  if (win32) {
    const [, vkStr, , ucStr, kd, csStr] = win32;
    if (kd === '0') return 'ignore'; // key-up
    const vk = Number(vkStr);
    const uc = Number(ucStr);
    const cs = Number(csStr);
    const hasCtrl = (cs & 0x0c) !== 0; // RIGHT_CTRL_PRESSED (4) | LEFT_CTRL_PRESSED (8)
    const hasShift = (cs & 0x10) !== 0;
    if (uc === 3 || (vk === 67 && hasCtrl)) return 'ctrl+c';
    if (uc === 4 || (vk === 68 && hasCtrl)) return 'ctrl+d';
    if (uc === 19 || (vk === 83 && hasCtrl)) return 'ctrl+s';
    if (uc === 21 || (vk === 85 && hasCtrl)) return 'ctrl+u';
    if (uc === 2 || (vk === 66 && hasCtrl)) return 'ctrl+b';
    if (vk === 27 || uc === 27) return 'escape';
    if (vk === 13 && hasShift) return 'shift+enter';
    if (vk === 13) return 'enter';
    if (vk === 8) return 'backspace';
    return 'ignore';
  }

  // Ctrl+D
  if (chunk === '\x04' || /^\x1b\[(?:100|68);5(?::[12])?u$|^\x1b\[27;5;(?:100|68)~$/.test(chunk)) {
    return 'ctrl+d';
  }
  // Ctrl+S
  if (chunk === '\x13' || /^\x1b\[(?:115|83);5(?::[12])?u$|^\x1b\[27;5;(?:115|83)~$/.test(chunk)) {
    return 'ctrl+s';
  }
  // Ctrl+U
  if (chunk === '\x15' || /^\x1b\[(?:117|85);5(?::[12])?u$|^\x1b\[27;5;(?:117|85)~$/.test(chunk)) {
    return 'ctrl+u';
  }
  // Ctrl+B
  if (chunk === '\x02' || /^\x1b\[(?:98|66);5(?::[12])?u$|^\x1b\[27;5;(?:98|66)~$/.test(chunk)) {
    return 'ctrl+b';
  }
  // Shift+Enter or Alt+Enter
  if (
    chunk === '\x1b\r' ||
    chunk === '\x1b\n' ||
    /^\x1b\[13;(?:2|3)(?::[12])?u$|^\x1b\[27;(?:2|3);13~$/.test(chunk)
  ) {
    return 'shift+enter';
  }
  // Plain Enter in Kitty / modifyOtherKeys mode
  if (/^\x1b\[13(?:;1)?(?::[12])?u$|^\x1b\[27;1;13~$/.test(chunk)) {
    return 'enter';
  }
  // Backspace in Kitty / modifyOtherKeys mode
  if (/^\x1b\[(?:127|8)(?:;1)?(?::[12])?u$/.test(chunk)) {
    return 'backspace';
  }
  // Standalone Escape
  if (chunk === '\x1b' || /^\x1b\[27(?:;1)?(?::[12])?u$/.test(chunk)) {
    return 'escape';
  }

  return null;
}

/**
 * Convert a day's structured sections into clean Neovim-friendly editable Markdown
 * (hides verbose HTML comments by rendering `## Period · HH:MM` and `─── HH:MM ──────────`).
 */
export function sectionsToBufferText(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return '';
  const chunks = [];
  for (const sec of sections) {
    const stamp = sec.startedAt ? ` · ${sec.startedAt}` : '';
    const prettyContent = String(sec.content || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => formatDividerLine(line, 28))
      .join('\n');
    chunks.push(`## ${sec.period}${stamp}\n${prettyContent}`);
  }
  return chunks.join('\n\n');
}

/**
 * Parse editable TUI buffer text back into canonical Markdown sections for storage.
 * Restores `startedAt` and canonical `--- <!-- at: HH:MM -->` dividers so web & TUI stay 100% synced.
 */
export function bufferTextToSections(text, dateStr) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [];

  // Canonicalize pretty TUI headings and dividers back to standard storage Markdown
  const canonical = normalized
    .split('\n')
    .map((line) => {
      const hm = line.match(TUI_HEADING_RE);
      if (hm) {
        const t = hm[2] || hm[3];
        return t ? `## ${hm[1]} <!-- started: ${t} -->` : `## ${hm[1]}`;
      }
      const dm = line.match(TUI_DIVIDER_RE);
      if (dm) {
        const t = dm[1] || dm[2];
        return t ? `--- <!-- at: ${t} -->` : '---';
      }
      return line;
    })
    .join('\n');

  const parsed = parseJournalMarkdown(canonical, dateStr);
  if (parsed.sections.length > 0) {
    return parsed.sections;
  }

  // No explicit ## heading yet — attach lazily to current period
  const ctx = getCurrentContext();
  return [
    {
      period: ctx.period,
      startedAt: ctx.time,
      content: canonical.trim(),
    },
  ];
}

/**
 * Count words in the editable Markdown buffer (excluding heading comments, dividers, and [HH:MM] stamps).
 */
export function countBufferWords(text) {
  const lines = String(text || '').split('\n');
  let count = 0;
  for (const raw of lines) {
    if (TUI_HEADING_RE.test(raw) || /^##\s+(Morning|Afternoon|Evening)\b/.test(raw)) continue;
    if (TUI_DIVIDER_RE.test(raw)) continue;
    const cleaned = raw
      .replace(/^- \[[ xX]\]\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/\[\d{2}:\d{2}\]/g, ' ')
      .trim();
    if (!cleaned) continue;
    count += cleaned.split(/\s+/).filter(Boolean).length;
  }
  return count;
}

/**
 * Find the active period heading above (or at) `rowIdx` in buffer lines.
 */
export function findPeriodAtLine(lines, rowIdx) {
  let current = '';
  for (let i = 0; i <= Math.min(rowIdx, lines.length - 1); i++) {
    const m = lines[i].match(/^##\s+(Morning|Afternoon|Evening)\b/);
    if (m) current = m[1];
  }
  return current;
}

/**
 * Locate line indices belonging to bookmarks on the active day.
 * Returns Map<lineIdx, bookmarkId>.
 */
export function mapBookmarkedLines(lines, bookmarks, activeDate) {
  const lineMap = new Map();
  const dayBms = (bookmarks || []).filter((b) => b.date === activeDate);
  if (dayBms.length === 0) return lineMap;

  const fullText = lines.join('\n');
  for (const bm of dayBms) {
    const needle = String(bm.text || '').trim();
    if (!needle) continue;
    let idx = fullText.indexOf(needle);
    let len = needle.length;
    if (idx === -1) {
      const firstLine = needle
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean);
      if (firstLine && firstLine.length >= 6) {
        idx = fullText.indexOf(firstLine);
        len = firstLine.length;
      }
    }
    if (idx === -1) continue;

    const startLine = fullText.slice(0, idx).split('\n').length - 1;
    const endLine = fullText.slice(0, idx + len).split('\n').length - 1;
    for (let l = startLine; l <= endLine; l++) {
      if (!lineMap.has(l)) lineMap.set(l, bm.id);
    }
  }
  return lineMap;
}

/**
 * Find the first line index of a specific bookmark in buffer lines (or -1).
 */
export function findBookmarkLine(lines, bm) {
  const needle = String(bm?.text || '').trim();
  if (!needle) return -1;
  const fullText = lines.join('\n');
  let idx = fullText.indexOf(needle);
  if (idx === -1) {
    const firstLine = needle
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine && firstLine.length >= 6) idx = fullText.indexOf(firstLine);
  }
  if (idx === -1) return -1;
  return fullText.slice(0, idx).split('\n').length - 1;
}

/**
 * Compute terminal cell display width for strings containing wide emojis / CJK / ANSI escapes.
 */
const graphemeSeg =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

export function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function graphemeWidth(g) {
  if (!g) return 0;
  const cp = g.codePointAt(0);
  if (cp === undefined || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Emoji presentation, pictographs, regional indicators, ZWJ sequences
  if (
    g.includes('\u200d') ||
    g.includes('\ufe0f') ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(str) {
  const plain = stripAnsi(str);
  let w = 0;
  if (graphemeSeg) {
    for (const { segment } of graphemeSeg.segment(plain)) {
      w += graphemeWidth(segment);
    }
  } else {
    for (const ch of plain) w += graphemeWidth(ch);
  }
  return w;
}

export function truncateVisible(str, maxWidth) {
  if (maxWidth <= 0) return '';
  const plain = stripAnsi(str);
  let w = 0;
  let out = '';
  const iter = graphemeSeg ? [...graphemeSeg.segment(plain)].map((s) => s.segment) : [...plain];
  for (const seg of iter) {
    const sw = graphemeWidth(seg);
    if (w + sw > maxWidth) break;
    out += seg;
    w += sw;
  }
  return out;
}

export function padEndVisible(str, targetWidth) {
  const w = displayWidth(str);
  if (w >= targetWidth) return str;
  return str + ' '.repeat(targetWidth - w);
}

export function wrapLineVisible(text, maxWidth) {
  const width = Math.max(8, maxWidth);
  const str = String(text || '');
  if (!str) return [''];

  const segments = graphemeSeg ? [...graphemeSeg.segment(str)].map((s) => s.segment) : [...str];
  const lines = [];
  let cur = '';
  let curW = 0;

  // Tokenize by spaces while preserving indentation and breaking overly long words safely
  const tokens = [];
  let tok = '';
  let tokSpace = false;
  for (const seg of segments) {
    const isSp = seg === ' ';
    if (tok && isSp !== tokSpace) {
      tokens.push({ text: tok, isSpace: tokSpace });
      tok = seg;
      tokSpace = isSp;
    } else {
      tok += seg;
      tokSpace = isSp;
    }
  }
  if (tok) tokens.push({ text: tok, isSpace: tokSpace });

  for (const t of tokens) {
    const tw = displayWidth(t.text);
    if (curW + tw <= width) {
      cur += t.text;
      curW += tw;
      continue;
    }
    if (t.isSpace) {
      lines.push(cur);
      cur = '';
      curW = 0;
      continue;
    }
    if (cur.trim().length > 0) {
      lines.push(cur.replace(/\s+$/, ''));
      cur = '';
      curW = 0;
    }
    if (tw <= width) {
      cur = t.text;
      curW = tw;
    } else {
      // Hard-break long unbroken token (e.g., URL)
      const chars = graphemeSeg ? [...graphemeSeg.segment(t.text)].map((s) => s.segment) : [...t.text];
      for (const ch of chars) {
        const cw = graphemeWidth(ch);
        if (curW + cw > width && curW > 0) {
          lines.push(cur);
          cur = '';
          curW = 0;
        }
        cur += ch;
        curW += cw;
      }
    }
  }
  lines.push(cur);
  return lines.length ? lines : [''];
}

export { PERIODS };
