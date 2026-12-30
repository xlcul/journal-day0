import { EMOJI_LIST, searchEmojis } from './emojis.js';
import { shufflePrompts } from './journalPrompts.js';

// ── Time & Date Helpers (mirrors server/timeUtils.js) ───────────────────────
const PERIODS = ['Morning', 'Afternoon', 'Evening'];
const ASPECT_RATIOS = ['9:16', '5:8', '3:4'];
const EXACT_EMOJI_MAP = new Map(EMOJI_LIST.map((e) => [e.code, e.glyph]));

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateISO(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTimeHHMM(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function getPeriodForTime(d = new Date()) {
  const h = d.getHours();
  if (h >= 5 && h < 13) return 'Morning';
  if (h >= 13 && h < 18) return 'Afternoon';
  return 'Evening';
}

function getJournalDate(d = new Date()) {
  const copy = new Date(d.getTime());
  if (copy.getHours() < 5) copy.setDate(copy.getDate() - 1);
  return formatDateISO(copy);
}

function formatEditorialDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const monthShort = dt.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
  const dow = dt.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
  const monthKey = dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }).toUpperCase();
  return {
    dayMonth: `${pad2(d)} ${monthShort}`,
    ddmm: `${pad2(d)}${pad2(m)}`,
    dow,
    monthKey,
  };
}

// ── Markdown <-> Structured Hybrid Blocks ───────────────────────────────────
// Block types:
// - { type: 'todo', checked: boolean, text: string }
// - { type: 'quote', text: string }
// - { type: 'divider', time: string | null }   (`--- <!-- at: HH:MM -->` or `---`)
// - { type: 'prose', text: string }
const DIVIDER_LINE_RE =
  /^(?:---+|\u2500{3,})(?:\s*<!--\s*(?:at:\s*)?(\d{2}:\d{2})\s*-->)?\s*$/;

function parseBlocks(content) {
  if (!content) return [{ type: 'prose', text: '' }];
  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];

  for (const raw of rawLines) {
    const todoMatch = raw.match(/^- \[([ xX])\] (.*)$/);
    if (todoMatch) {
      blocks.push({
        type: 'todo',
        checked: todoMatch[1].toLowerCase() === 'x',
        text: todoMatch[2],
      });
      continue;
    }

    const divMatch = raw.match(DIVIDER_LINE_RE);
    if (divMatch) {
      blocks.push({
        type: 'divider',
        time: divMatch[1] || null,
      });
      continue;
    }

    const quoteMatch = raw.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.type === 'quote') {
        prev.text += `\n${quoteMatch[1]}`;
      } else {
        blocks.push({ type: 'quote', text: quoteMatch[1] });
      }
      continue;
    }

    const prev = blocks[blocks.length - 1];
    if (prev && prev.type === 'prose') {
      prev.text += `\n${raw}`;
    } else {
      blocks.push({ type: 'prose', text: raw });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: 'prose', text: '' }];
}

function serializeBlocks(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b.type === 'todo') {
      out.push(`- [${b.checked ? 'x' : ' '}] ${b.text}`);
    } else if (b.type === 'divider') {
      out.push(b.time ? `--- <!-- at: ${b.time} -->` : '---');
    } else if (b.type === 'quote') {
      for (const line of String(b.text || '').split('\n')) {
        out.push(`> ${line}`);
      }
    } else {
      out.push(String(b.text || ''));
    }
  }
  return out.join('\n');
}

function normalizeSectionBlocks(sec) {
  if (!sec.blocks || sec.blocks.length === 0) {
    sec.blocks = [{ type: 'prose', text: '' }];
    return;
  }
  const merged = [];
  for (const b of sec.blocks) {
    const prev = merged[merged.length - 1];
    if (b.type === 'prose' && prev && prev.type === 'prose') {
      prev.text = prev.text === '' && b.text === '' ? '' : `${prev.text}\n${b.text}`;
    } else {
      merged.push(b);
    }
  }
  sec.blocks = merged;
}

function computeDayWordCount(sections) {
  let count = 0;
  for (const sec of sections || []) {
    for (const b of sec.blocks || []) {
      if (b.type === 'divider') continue;
      const cleaned = String(b.text || '')
        .replace(/\[\d{2}:\d{2}\]/g, ' ')
        .trim();
      if (!cleaned) continue;
      count += cleaned.split(/\s+/).filter(Boolean).length;
    }
  }
  return count;
}

// ── App State ───────────────────────────────────────────────────────────────
const CLIENT_ID = `web-${Math.random().toString(36).slice(2, 10)}`;

const state = {
  token: localStorage.getItem('journal_token') || '',
  activeDate: getJournalDate(),
  view: 'day', // 'day' | 'day0' | 'day0_draft' | 'prev_day0' | 'day_minus_1'
  day0: null, // server Day 0 / Day -1 epoch state
  day0Dirty: false,
  day0SaveTimer: null,
  draftDirty: false,
  draftSaveTimer: null,
  dm1Dirty: false,
  dm1SaveTimer: null,
  day0RefOpen: false,
  day0RefTab: 'prev', // 'prev' | 'minus1'
  draftCaret: null,
  draftScrollTop: 0,
  pendingNavAction: null,
  sections: [], // [{ period, startedAt, blocks: [...] }]
  days: [],
  bookmarks: [],
  sidebarTab: 'days', // 'days' | 'bookmarks'
  drawerOpen: false,
  previewMode: false,
  activePeriodHighlight: null,
  activeDividerSelection: null, // { secIdx, blockIdx }
  dividerScrolledToHeader: false,
  sidebarFocused: false,
  pendingSelection: null, // { text, date, period }
  searchQuery: '',
  searchResults: [],
  focused: null, // { secIdx, blockIdx }
  saveTimer: null,
  dirty: false,
  isSaving: false,
  emojiMenu: {
    open: false,
    items: [],
    selectedIdx: 0,
    secIdx: -1,
    blockIdx: -1,
    colonIndex: -1,
    query: '',
  },
  slashMenu: {
    open: false,
    items: [],
    selectedIdx: 0,
    secIdx: -1,
    blockIdx: -1,
    slashIndex: -1,
    query: '',
  },
  promptPicker: {
    open: false,
    prompts: [],
    index: 0,
    secIdx: -1,
    blockIdx: -1,
    caret: 0,
  },
  jumpPalette: {
    open: false,
    items: [],
    selectedIdx: 0,
  },
};

// ── DOM References ──────────────────────────────────────────────────────────
const el = {
  frame: document.getElementById('journal-frame'),
  body: document.getElementById('journal-body'),
  clockPeriod: document.getElementById('clock-period'),
  clockTime: document.getElementById('clock-time'),
  btnSidebar: document.getElementById('btn-sidebar'),
  btnTimestamp: document.getElementById('btn-timestamp'),
  btnCheckbox: document.getElementById('btn-checkbox'),
  btnRatio: document.getElementById('btn-ratio'),
  btnFont: document.getElementById('btn-font'),
  btnTheme: document.getElementById('btn-theme'),
  btnHelp: document.getElementById('btn-help'),
  btnToday: document.getElementById('btn-today'),
  tabDays: document.getElementById('tab-days'),
  tabBookmarks: document.getElementById('tab-bookmarks'),
  bookmarkCount: document.getElementById('bookmark-count'),
  searchInput: document.getElementById('search-input'),
  sidebarList: document.getElementById('sidebar-list'),
  dayName: document.getElementById('day-name'),
  dayDate: document.getElementById('day-date'),
  pageCanvas: document.getElementById('page-canvas'),
  sectionsContainer: document.getElementById('sections-container'),
  specialSurface: document.getElementById('special-surface'),
  lazyPrompt: document.getElementById('lazy-prompt'),
  lazyPromptBtn: document.getElementById('lazy-prompt-btn'),
  lazyPromptPeriod: document.getElementById('lazy-prompt-period'),
  btnPreview: document.getElementById('btn-preview'),
  btnSlashTrigger: document.getElementById('btn-slash-trigger'),
  btnDraftRef: document.getElementById('btn-draft-ref'),
  btnDraftDiscard: document.getElementById('btn-draft-discard'),
  btnDraftCommit: document.getElementById('btn-draft-commit'),
  btnPrevBack: document.getElementById('btn-prev-back'),
  footerModeText: document.getElementById('footer-mode-text'),
  wordCount: document.getElementById('word-count'),
  saveStatus: document.getElementById('save-status'),
  btnPrevDay: document.getElementById('btn-prev-day'),
  btnNextDay: document.getElementById('btn-next-day'),
  dayFooterIndicator: document.getElementById('day-footer-indicator'),
  emojiPopover: document.getElementById('emoji-popover'),
  slashPopover: document.getElementById('slash-popover'),
  selectionPopover: document.getElementById('selection-popover'),
  btnSaveBookmark: document.getElementById('btn-save-bookmark'),
  promptPicker: document.getElementById('prompt-picker'),
  promptPickerBox: document.getElementById('prompt-picker-box'),
  promptPickerText: document.getElementById('prompt-picker-text'),
  promptPickerIndex: document.getElementById('prompt-picker-index'),
  btnPromptPrev: document.getElementById('btn-prompt-prev'),
  btnPromptNext: document.getElementById('btn-prompt-next'),
  btnPromptConfirm: document.getElementById('btn-prompt-confirm'),
  btnPromptCancel: document.getElementById('btn-prompt-cancel'),
  jumpModal: document.getElementById('jump-modal'),
  jumpInput: document.getElementById('jump-input'),
  jumpResults: document.getElementById('jump-results'),
  helpModal: document.getElementById('help-modal'),
  btnCloseHelp: document.getElementById('btn-close-help'),
  authModal: document.getElementById('auth-modal'),
  authForm: document.getElementById('auth-form'),
  authTokenInput: document.getElementById('auth-token-input'),
  bookmarkModal: document.getElementById('bookmark-modal'),
  btnCloseBookmarkModal: document.getElementById('btn-close-bookmark-modal'),
  bookmarkModalQuote: document.getElementById('bookmark-modal-quote'),
  bookmarkModalMeta: document.getElementById('bookmark-modal-meta'),
  rolloverModal: document.getElementById('rollover-modal'),
  rolloverPreview: document.getElementById('rollover-preview'),
  btnRolloverStart: document.getElementById('btn-rollover-start'),
  btnRolloverKeep: document.getElementById('btn-rollover-keep'),
  btnRolloverCancel: document.getElementById('btn-rollover-cancel'),
  btnRolloverX: document.getElementById('btn-rollover-x'),
  dm1Modal: document.getElementById('dm1-modal'),
  dm1ModalTitle: document.getElementById('dm1-modal-title'),
  dm1ModalError: document.getElementById('dm1-modal-error'),
  dm1ExtraInput: document.getElementById('dm1-extra-input'),
  btnDm1Cancel: document.getElementById('btn-dm1-cancel'),
  btnDm1Confirm: document.getElementById('btn-dm1-confirm'),
  btnDm1X: document.getElementById('btn-dm1-x'),
  epochsModal: document.getElementById('epochs-modal'),
  epochArchiveBody: document.getElementById('epoch-archive-body'),
  btnCloseEpochs: document.getElementById('btn-close-epochs'),
  toast: document.getElementById('toast'),
};

// ── Toast, Word Count & Scroll-Safe Textarea Geometry ───────────────────────
let toastTimer = null;
function showToast(msg) {
  if (!el.toast) return;
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.remove('show');
  }, 2000);
}

function countWordsText(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function updateWordCount() {
  if (!el.wordCount) return;
  let words = 0;
  if (state.view === 'day0') {
    words = countWordsText(state.day0?.day0_state?.text);
  } else if (state.view === 'day0_draft') {
    words = countWordsText(state.day0?.day0_draft?.text);
  } else if (state.view === 'day_minus_1') {
    const dm1 = state.day0?.day_minus_1_state || {};
    words = countWordsText(dm1.pinned_text) + countWordsText(dm1.generated_text);
  } else {
    words = computeDayWordCount(state.sections);
  }
  el.wordCount.textContent = `${words}w`;
  el.wordCount.title = `${words} ${words === 1 ? 'word' : 'words'}`;
}

/**
 * Resize a textarea to fit its content WITHOUT letting #page-canvas clamp/jump scrollTop to 0!
 */
function autoGrow(ta, { preserveScroll = true } = {}) {
  if (!ta) return;
  const canvas = el.pageCanvas;
  const prevScroll = preserveScroll && canvas ? canvas.scrollTop : null;
  ta.style.height = 'auto';
  ta.style.height = `${Math.max(26, ta.scrollHeight)}px`;
  if (prevScroll !== null && canvas && canvas.scrollTop !== prevScroll) {
    canvas.scrollTop = prevScroll;
  }
}

function autoGrowAllTextareas({ preserveScroll = true } = {}) {
  const canvas = el.pageCanvas;
  const prevScroll = preserveScroll && canvas ? canvas.scrollTop : null;
  el.sectionsContainer.querySelectorAll('textarea').forEach((ta) => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(26, ta.scrollHeight)}px`;
  });
  el.specialSurface?.querySelectorAll('textarea').forEach((ta) => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(26, ta.scrollHeight)}px`;
  });
  if (prevScroll !== null && canvas) {
    canvas.scrollTop = prevScroll;
  }
}

function scrollCanvasToBottom() {
  if (!el.pageCanvas) return;
  autoGrowAllTextareas({ preserveScroll: false });
  el.pageCanvas.scrollTop = el.pageCanvas.scrollHeight;
}

// Offscreen mirror element for pixel-accurate textarea caret & bookmark-range measurement
let mirrorDiv = null;
function getMirrorDiv(ta) {
  if (!mirrorDiv) {
    mirrorDiv = document.createElement('div');
    mirrorDiv.style.position = 'fixed';
    mirrorDiv.style.top = '-99999px';
    mirrorDiv.style.left = '-99999px';
    mirrorDiv.style.visibility = 'hidden';
    mirrorDiv.style.pointerEvents = 'none';
    mirrorDiv.style.whiteSpace = 'pre-wrap';
    mirrorDiv.style.wordBreak = 'break-word';
    mirrorDiv.style.overflowWrap = 'break-word';
    document.body.appendChild(mirrorDiv);
  }
  const cs = getComputedStyle(ta);
  mirrorDiv.style.boxSizing = cs.boxSizing;
  mirrorDiv.style.width = `${ta.clientWidth}px`;
  mirrorDiv.style.fontFamily = cs.fontFamily;
  mirrorDiv.style.fontSize = cs.fontSize;
  mirrorDiv.style.fontWeight = cs.fontWeight;
  mirrorDiv.style.fontStyle = cs.fontStyle;
  mirrorDiv.style.letterSpacing = cs.letterSpacing;
  mirrorDiv.style.lineHeight = cs.lineHeight;
  mirrorDiv.style.paddingTop = cs.paddingTop;
  mirrorDiv.style.paddingRight = cs.paddingRight;
  mirrorDiv.style.paddingBottom = cs.paddingBottom;
  mirrorDiv.style.paddingLeft = cs.paddingLeft;
  mirrorDiv.style.textAlign = cs.textAlign;
  return mirrorDiv;
}

/**
 * Measure the exact { top, left, height } of a character range [startIdx, endIdx] inside a textarea.
 */
function measureRangeInTextarea(ta, startIdx, endIdx) {
  if (!ta || ta.clientWidth === 0) return null;
  const val = ta.value;
  const s = Math.max(0, Math.min(startIdx, val.length));
  const e = Math.max(s, Math.min(endIdx, val.length));
  const m = getMirrorDiv(ta);
  m.textContent = '';

  const before = document.createTextNode(val.slice(0, s));
  const span = document.createElement('span');
  span.textContent = val.slice(s, e) || '\u200b';
  const after = document.createTextNode(val.slice(e) + '\u200b');
  m.append(before, span, after);

  const mRect = m.getBoundingClientRect();
  const rects = span.getClientRects();
  if (!rects || rects.length === 0) {
    return { top: span.offsetTop, left: span.offsetLeft, height: span.offsetHeight || 22 };
  }
  let minTop = Infinity;
  let maxBottom = -Infinity;
  let firstLeft = rects[0].left - mRect.left;
  for (const r of rects) {
    if (r.top < minTop) minTop = r.top;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }
  return {
    top: Math.max(0, minTop - mRect.top),
    left: Math.max(0, firstLeft),
    height: Math.max(20, maxBottom - minTop),
  };
}

/**
 * Measure viewport { top, bottom, left } of the active caret in a textarea or input.
 */
function getCaretViewportRect(field) {
  const rect = field.getBoundingClientRect();
  if (field.tagName !== 'TEXTAREA') {
    return { top: rect.top, bottom: rect.bottom, left: rect.left + 8 };
  }
  const pos = field.selectionStart ?? field.value.length;
  const m = measureRangeInTextarea(field, pos, pos);
  if (!m) return { top: rect.top, bottom: rect.bottom, left: rect.left + 8 };
  return {
    top: rect.top + m.top - field.scrollTop,
    bottom: rect.top + m.top + m.height - field.scrollTop,
    left: rect.left + m.left,
  };
}

/**
 * Gently nudge #page-canvas ONLY if the active caret line moved outside the visible scroll viewport.
 */
function ensureCaretVisible(field) {
  if (!field || !el.pageCanvas) return;
  const caretRect = getCaretViewportRect(field);
  const canvasRect = el.pageCanvas.getBoundingClientRect();
  const padBottom = 36;
  const padTop = 24;
  if (caretRect.bottom > canvasRect.bottom - padBottom) {
    el.pageCanvas.scrollTop += caretRect.bottom - (canvasRect.bottom - padBottom);
  } else if (caretRect.top < canvasRect.top + padTop) {
    el.pageCanvas.scrollTop -= canvasRect.top + padTop - caretRect.top;
  }
}

function isQuotePrompt(str) {
  const t = String(str || '').trim();
  return t.startsWith('“') || t.startsWith('"');
}

// ── API Client ──────────────────────────────────────────────────────────────
async function apiFetch(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    el.authModal.hidden = false;
    el.authTokenInput.focus();
    throw new Error('Unauthorized');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Request failed');
  }
  return res.json();
}

// ── Live Clock & Lazy Section Visibility ────────────────────────────────────
function updateClock() {
  const now = new Date();
  const period = getPeriodForTime(now);
  el.clockPeriod.textContent = period.toLowerCase();
  el.clockTime.textContent = formatTimeHHMM(now);
  updateLazyPromptVisibility();
}

function updateLazyPromptVisibility() {
  const isToday = state.view === 'day' && state.activeDate === getJournalDate();
  const currentPeriod = getPeriodForTime();
  const hasCurrent = state.sections.some((s) => s.period === currentPeriod);

  if (isToday && !hasCurrent && !state.previewMode) {
    el.lazyPromptPeriod.textContent = currentPeriod;
    el.lazyPrompt.hidden = false;
  } else {
    el.lazyPrompt.hidden = true;
  }
}

// ── Day 0 / Day -1 Epoch Helpers (mirrors server/day0.js) ───────────────────
function getLocalDateKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function dateKeyDiffDays(a, b) {
  const [ay, am, ad] = String(a).split('-').map(Number);
  const [by, bm, bd] = String(b).split('-').map(Number);
  return (Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86400000;
}

function getActiveEpoch() {
  const d0 = state.day0;
  if (!d0?.active_epoch_id) return null;
  return (d0.epochs || []).find((ep) => ep.id === d0.active_epoch_id) || d0.active_epoch || null;
}

function getRelativeDayNumberForDate(dateStr) {
  const active = getActiveEpoch();
  if (!active?.started_at) return null;
  const started = new Date(active.started_at);
  if (Number.isNaN(started.getTime())) return null;
  const startKey = getLocalDateKey(started);
  const diff = dateKeyDiffDays(dateStr, startKey);
  if (diff > 0) return diff + 1;
  if (diff < 0) return diff - 1;

  // Same calendar date as epoch start: examine entry timestamps to distinguish
  // pre-start entries (DAY -2) from post-start entries (DAY 1).
  const info = state.days.find((d) => d.date === dateStr);
  const times = info?.startedTimes || [];
  if (times.length > 0) {
    const [y, m, d] = dateStr.split('-').map(Number);
    let hasAfter = false;
    let hasBefore = false;
    for (const t of times) {
      if (!/^\d{2}:\d{2}$/.test(t)) continue;
      const [hh, mm] = t.split(':').map(Number);
      const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
      if (dt.getTime() >= started.getTime()) hasAfter = true;
      else hasBefore = true;
    }
    if (hasAfter) return 1;
    if (hasBefore) return -2;
  }
  return 1;
}

function getDayLabel(dateStr) {
  const active = getActiveEpoch();
  if (active) {
    const num = getRelativeDayNumberForDate(dateStr);
    if (num !== null) return `DAY ${num}`;
  }
  return `DAY ${getDayNumber(dateStr)}`;
}

function getSpecialViewLabel(view) {
  if (view === 'day_minus_1') return 'DAY -1';
  if (view === 'day0') return 'DAY 0';
  if (view === 'day0_draft') return 'DAY 0 DRAFT';
  if (view === 'prev_day0') return 'PREV DAY 0';
  return '';
}

function getPagerEntries() {
  const entries = [{ kind: 'day_minus_1', label: 'DAY -1' }];
  const draftActive = Boolean(state.day0?.day0_draft?.active);
  if (draftActive) {
    entries.push({ kind: 'prev_day0', label: 'PREV DAY 0' });
    entries.push({ kind: 'day0_draft', label: 'DAY 0 DRAFT' });
  } else {
    entries.push({ kind: 'day0', label: 'DAY 0' });
  }
  const active = getActiveEpoch();
  let dates = getChronologicalDates();
  if (active) {
    dates = dates.filter((d) => {
      const n = getRelativeDayNumberForDate(d);
      return n !== null && n >= 1;
    });
  }
  for (const date of dates) {
    entries.push({ kind: 'day', date, label: getDayLabel(date) });
  }
  return entries;
}

function currentPagerIndex(entries = getPagerEntries()) {
  if (state.view === 'day') {
    return entries.findIndex((e) => e.kind === 'day' && e.date === state.activeDate);
  }
  return entries.findIndex((e) => e.kind === state.view);
}

// ── Data Loading & Saving ───────────────────────────────────────────────────
async function loadDays() {
  try {
    const data = await apiFetch('/api/days');
    state.days = data.days || [];
    updatePageHeader();
    renderSidebar();
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
  }
}

function getDayNumber(dateStr) {
  const existing = state.days.find((d) => d.date === dateStr);
  if (existing && existing.dayNumber) return existing.dayNumber;
  const allDates = new Set(state.days.map((d) => d.date));
  allDates.add(dateStr);
  const sorted = [...allDates].sort((a, b) => a.localeCompare(b));
  return sorted.indexOf(dateStr) + 1;
}

function getChronologicalDates() {
  const today = getJournalDate();
  return [...new Set([today, ...state.days.map((d) => d.date)])].sort((a, b) => a.localeCompare(b));
}

function updateDayNavControls() {
  const entries = getPagerEntries();
  const idx = currentPagerIndex(entries);
  const current = idx >= 0 ? entries[idx] : null;
  let label = current?.label;
  if (!label) {
    label = state.view === 'day' ? getDayLabel(state.activeDate) : getSpecialViewLabel(state.view);
  }
  if (el.dayFooterIndicator) el.dayFooterIndicator.textContent = label || 'DAY 1';
  if (el.btnPrevDay) el.btnPrevDay.disabled = idx <= 0;
  if (el.btnNextDay) el.btnNextDay.disabled = idx === -1 || idx >= entries.length - 1;
}

function updateFooterChrome() {
  const v = state.view;
  const isDay = v === 'day';
  const isDraft = v === 'day0_draft';
  const isPrev = v === 'prev_day0';
  const isDay0 = v === 'day0';
  const isDm1 = v === 'day_minus_1';
  if (el.btnPreview) el.btnPreview.hidden = !isDay;
  if (el.saveStatus) el.saveStatus.hidden = isDraft || isPrev;
  if (el.btnDraftRef) {
    el.btnDraftRef.hidden = !isDraft;
    el.btnDraftRef.classList.toggle('active', state.day0RefOpen);
  }
  if (el.footerModeText) {
    el.footerModeText.hidden = !isPrev;
    el.footerModeText.textContent = isPrev ? 'preview · outgoing' : '';
  }
  if (el.wordCount) el.wordCount.hidden = isDraft || isPrev;
  if (el.btnSlashTrigger) el.btnSlashTrigger.hidden = !isDay;
  if (el.btnDraftDiscard) el.btnDraftDiscard.hidden = !isDraft;
  if (el.btnDraftCommit) el.btnDraftCommit.hidden = !isDraft;
  if (el.btnPrevBack) el.btnPrevBack.hidden = !isPrev;
  void isDay0;
  void isDm1;
}

function updatePageHeader() {
  if (state.view === 'day') {
    const { dayMonth, dow } = formatEditorialDate(state.activeDate);
    el.dayName.textContent = getDayLabel(state.activeDate);
    el.dayDate.textContent = `${dayMonth} · ${dow}`;
  } else if (state.view === 'day0') {
    const active = getActiveEpoch();
    const startKey = active?.started_at ? getLocalDateKey(active.started_at) : getJournalDate();
    const { dayMonth, dow } = formatEditorialDate(startKey);
    el.dayName.textContent = 'DAY 0';
    el.dayDate.textContent = `${dayMonth} · ${dow}`;
  } else if (state.view === 'day_minus_1') {
    const active = getActiveEpoch();
    const startKey = active?.started_at ? getLocalDateKey(active.started_at) : getJournalDate();
    const { dayMonth } = formatEditorialDate(startKey);
    el.dayName.textContent = 'DAY -1';
    el.dayDate.textContent = `COUPLED CONTEXT · ${dayMonth}`;
  } else if (state.view === 'day0_draft') {
    const draftStart = state.day0?.day0_draft?.started_at || new Date().toISOString();
    const { dayMonth, dow } = formatEditorialDate(getLocalDateKey(draftStart));
    el.dayName.textContent = 'DAY 0 (DRAFT)';
    el.dayDate.textContent = `${dayMonth} · ${dow}`;
  } else if (state.view === 'prev_day0') {
    const active = getActiveEpoch();
    const startKey = active?.started_at ? getLocalDateKey(active.started_at) : getJournalDate();
    const { dayMonth, dow } = formatEditorialDate(startKey);
    el.dayName.textContent = 'PREV DAY 0';
    el.dayDate.textContent = `${dayMonth} · ${dow} · read-only`;
  }
  updateFooterChrome();
  updateDayNavControls();
}

async function loadDay(dateStr, { selectPeriod = null, scrollToBottom = false, skipGuard = false } = {}) {
  if (state.view === 'day0' && !skipGuard) {
    return requestNavigate(() => loadDay(dateStr, { selectPeriod, scrollToBottom, skipGuard: true }));
  }
  captureDraftViewState();
  try {
    const data = await apiFetch(`/api/journal/${dateStr}`);
    state.view = 'day';
    state.activeDate = data.date;
    state.sections = (data.sections || []).map((s) => ({
      period: s.period,
      startedAt: s.startedAt || null,
      blocks: parseBlocks(s.content),
    }));

    if (selectPeriod && state.sections.some((s) => s.period === selectPeriod)) {
      state.activePeriodHighlight = selectPeriod;
    } else if (scrollToBottom && state.sections.length > 0) {
      state.activePeriodHighlight = state.sections[state.sections.length - 1].period;
    } else if (state.sections.length > 0) {
      state.activePeriodHighlight = state.sections[0].period;
    } else if (dateStr === getJournalDate()) {
      state.activePeriodHighlight = getPeriodForTime();
    } else {
      state.activePeriodHighlight = null;
    }

    if (el.specialSurface) el.specialSurface.hidden = true;
    if (el.sectionsContainer) el.sectionsContainer.hidden = false;
    updatePageHeader();
    renderSections();
    highlightSelectedSectionHeading();
    renderSidebar();
    setSaveStatus('');

    if (scrollToBottom) {
      scrollCanvasToBottom();
      requestAnimationFrame(() => scrollCanvasToBottom());
    }
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
  }
}

function buildSavePayload() {
  return state.sections
    .map((s) => ({
      period: s.period,
      startedAt: s.startedAt,
      content: serializeBlocks(s.blocks),
    }))
    .filter((s) => s.content.trim().length > 0);
}

function scheduleSave() {
  state.dirty = true;
  setSaveStatus('saving…');
  updateWordCount();
  if (state.saveTimer) clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    saveNow();
  }, 420);
}

async function saveNow() {
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
  state.dirty = false;
  state.isSaving = true;
  const payloadSections = buildSavePayload();

  try {
    await apiFetch(`/api/journal/${state.activeDate}`, {
      method: 'POST',
      body: JSON.stringify({ sections: payloadSections, clientId: CLIENT_ID }),
    });
    setSaveStatus('saved');
    loadDays();
  } catch (err) {
    state.dirty = true;
    if (err.message !== 'Unauthorized') {
      setSaveStatus('save error');
      console.error(err);
    }
  } finally {
    state.isSaving = false;
  }
}

function keepaliveJsonFetch(url, method, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  try {
    fetch(url, {
      method,
      headers,
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // ignore unload errors
  }
}

function flushSaveOnExit() {
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
  if (state.dirty) {
    state.dirty = false;
    keepaliveJsonFetch(`/api/journal/${state.activeDate}`, 'POST', {
      sections: buildSavePayload(),
      clientId: CLIENT_ID,
    });
  }

  if (state.day0SaveTimer) {
    clearTimeout(state.day0SaveTimer);
    state.day0SaveTimer = null;
  }
  if (state.day0Dirty && state.day0) {
    state.day0Dirty = false;
    keepaliveJsonFetch('/api/day0', 'PUT', { text: state.day0.day0_state?.text ?? '' });
  }

  if (state.draftSaveTimer) {
    clearTimeout(state.draftSaveTimer);
    state.draftSaveTimer = null;
  }
  if (state.draftDirty && state.day0?.day0_draft?.active) {
    state.draftDirty = false;
    keepaliveJsonFetch('/api/day0/draft', 'PUT', { text: state.day0.day0_draft?.text ?? '' });
  }

  if (state.dm1SaveTimer) {
    clearTimeout(state.dm1SaveTimer);
    state.dm1SaveTimer = null;
  }
  if (state.dm1Dirty && state.day0) {
    state.dm1Dirty = false;
    keepaliveJsonFetch('/api/day-minus-1', 'PUT', {
      pinned_text: state.day0.day_minus_1_state?.pinned_text ?? '',
      generated_text: state.day0.day_minus_1_state?.generated_text ?? '',
    });
  }
}

function setSaveStatus(text) {
  if (el.saveStatus) el.saveStatus.textContent = text;
}

// ── Day 0 / Day -1 State, Saving & Special Surfaces ─────────────────────────
function applyDay0Data(data, { preserveEditable = false } = {}) {
  if (!data) return;
  if (!preserveEditable || !state.day0) {
    state.day0 = data;
    return;
  }
  const prev = state.day0;
  const localDay0Text = prev.day0_state?.text;
  const localDraftText = prev.day0_draft?.text;
  const localPinned = prev.day_minus_1_state?.pinned_text;
  const localGen = prev.day_minus_1_state?.generated_text;
  state.day0 = data;
  if (localDay0Text !== undefined && data.day0_state?.text !== localDay0Text) {
    state.day0.day0_state.text = localDay0Text;
  }
  if (
    localDraftText !== undefined &&
    prev.day0_draft?.active &&
    data.day0_draft?.text !== localDraftText
  ) {
    state.day0.day0_draft.text = localDraftText;
  }
  if (localPinned !== undefined && data.day_minus_1_state?.pinned_text !== localPinned) {
    state.day0.day_minus_1_state.pinned_text = localPinned;
  }
  if (localGen !== undefined && data.day_minus_1_state?.generated_text !== localGen) {
    state.day0.day_minus_1_state.generated_text = localGen;
  }
}

async function loadDay0({ preserveEditable = false } = {}) {
  try {
    const data = await apiFetch('/api/day0');
    applyDay0Data(data, { preserveEditable });
    updatePageHeader();
    renderSidebar();
    if (state.view !== 'day' && !preserveEditable) renderCurrentView();
    return state.day0;
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
    return null;
  }
}

function updateSpecialMeta() {
  const d0 = state.day0;
  const dm1 = d0?.day_minus_1_state;
  if (!dm1) return;
  const statusEls = el.specialSurface?.querySelectorAll('[data-dm1-status]');
  statusEls?.forEach((node) => {
    node.textContent = dm1.status || 'synced';
    node.className = `dm1-status-pill is-${dm1.status || 'synced'}`;
  });
  const editedEls = el.specialSurface?.querySelectorAll('[data-dm1-edited]');
  editedEls?.forEach((node) => {
    node.hidden = !d0.generated_edited;
  });
  updateDraftFooterState();
  updateWordCount();
}

function updateDraftFooterState() {
  if (el.btnDraftCommit) {
    const text = state.day0?.day0_draft?.text ?? '';
    el.btnDraftCommit.disabled = !String(text).trim();
  }
  if (el.btnDraftRef) {
    el.btnDraftRef.classList.toggle('active', Boolean(state.day0RefOpen));
  }
}

function scheduleDay0Save() {
  state.day0Dirty = true;
  setSaveStatus('saving…');
  updateWordCount();
  if (state.day0SaveTimer) clearTimeout(state.day0SaveTimer);
  state.day0SaveTimer = setTimeout(() => {
    saveDay0Now().catch(() => {});
  }, 420);
}

async function saveDay0Now() {
  if (!state.day0) return null;
  if (state.day0SaveTimer) {
    clearTimeout(state.day0SaveTimer);
    state.day0SaveTimer = null;
  }
  if (!state.day0Dirty) return state.day0;
  const text = state.day0.day0_state.text ?? '';
  state.day0Dirty = false;
  try {
    const data = await apiFetch('/api/day0', {
      method: 'PUT',
      body: JSON.stringify({ text }),
    });
    applyDay0Data(data, { preserveEditable: true });
    if (state.day0?.day0_state?.text !== text) {
      state.day0Dirty = true;
      scheduleDay0Save();
    } else {
      setSaveStatus('saved');
    }
    updatePageHeader();
    renderSidebar();
    return state.day0;
  } catch (err) {
    state.day0Dirty = true;
    if (err.message !== 'Unauthorized') {
      setSaveStatus('save error');
      console.error(err);
    }
    throw err;
  }
}

function scheduleDraftSave() {
  state.draftDirty = true;
  setSaveStatus('saving…');
  updateWordCount();
  updateDraftFooterState();
  if (state.draftSaveTimer) clearTimeout(state.draftSaveTimer);
  state.draftSaveTimer = setTimeout(() => {
    saveDraftNow().catch(() => {});
  }, 420);
}

async function saveDraftNow() {
  if (!state.day0?.day0_draft?.active) return null;
  if (state.draftSaveTimer) {
    clearTimeout(state.draftSaveTimer);
    state.draftSaveTimer = null;
  }
  if (!state.draftDirty) return state.day0;
  const text = state.day0.day0_draft.text ?? '';
  state.draftDirty = false;
  try {
    const data = await apiFetch('/api/day0/draft', {
      method: 'PUT',
      body: JSON.stringify({ text }),
    });
    applyDay0Data(data, { preserveEditable: true });
    if (state.day0?.day0_draft?.text !== text) {
      state.draftDirty = true;
      scheduleDraftSave();
    } else {
      setSaveStatus('saved');
    }
    updateDraftFooterState();
    return state.day0;
  } catch (err) {
    state.draftDirty = true;
    if (err.message !== 'Unauthorized') {
      setSaveStatus('save error');
      console.error(err);
    }
    throw err;
  }
}

function scheduleDm1Save() {
  state.dm1Dirty = true;
  setSaveStatus('saving…');
  updateWordCount();
  if (state.dm1SaveTimer) clearTimeout(state.dm1SaveTimer);
  state.dm1SaveTimer = setTimeout(() => {
    saveDm1Now().catch(() => {});
  }, 420);
}

async function saveDm1Now() {
  if (!state.day0) return null;
  if (state.dm1SaveTimer) {
    clearTimeout(state.dm1SaveTimer);
    state.dm1SaveTimer = null;
  }
  if (!state.dm1Dirty) return state.day0;
  const dm1 = state.day0.day_minus_1_state;
  const pinned = dm1.pinned_text ?? '';
  const generated = dm1.generated_text ?? '';
  state.dm1Dirty = false;
  try {
    const data = await apiFetch('/api/day-minus-1', {
      method: 'PUT',
      body: JSON.stringify({ pinned_text: pinned, generated_text: generated }),
    });
    applyDay0Data(data, { preserveEditable: true });
    const cur = state.day0.day_minus_1_state;
    if (cur.pinned_text !== pinned || cur.generated_text !== generated) {
      state.dm1Dirty = true;
      scheduleDm1Save();
    } else {
      setSaveStatus('saved');
    }
    renderSidebar();
    updateSpecialMeta();
    return state.day0;
  } catch (err) {
    state.dm1Dirty = true;
    if (err.message !== 'Unauthorized') {
      setSaveStatus('save error');
      console.error(err);
    }
    throw err;
  }
}

function isLiveDay0Unacknowledged() {
  const d0 = state.day0?.day0_state;
  if (!d0 || state.day0?.day0_draft?.active) return false;
  return Boolean(d0.current_hash && d0.current_hash !== d0.acknowledged_hash);
}

async function requestNavigate(action) {
  if (state.view === 'day0') {
    try {
      await saveDay0Now();
    } catch {
      showToast('Could not save Day 0 — staying here');
      return;
    }
    if (isLiveDay0Unacknowledged()) {
      state.pendingNavAction = action;
      openRolloverModal();
      return;
    }
  }
  await action();
}

function openRolloverModal() {
  if (!el.rolloverModal) return;
  const stats = state.day0?.active_epoch_stats || { days: 0, stars: 0 };
  if (el.rolloverPreview) {
    el.rolloverPreview.textContent = `Archives current epoch (${stats.days} days, ${stats.stars} ★) into negative days and updates Day -1.`;
  }
  el.rolloverModal.hidden = false;
}

function closeRolloverModal({ clearPending = true } = {}) {
  if (clearPending) state.pendingNavAction = null;
  if (el.rolloverModal) el.rolloverModal.hidden = true;
}

async function handleRolloverStart() {
  const action = state.pendingNavAction;
  closeRolloverModal({ clearPending: false });
  state.pendingNavAction = null;
  try {
    await saveDay0Now().catch(() => {});
    const data = await apiFetch('/api/day0/rollover-live', { method: 'POST' });
    applyDay0Data(data);
    await loadDays();
    updatePageHeader();
    renderSidebar();
    if (state.view === 'day0') renderCurrentView();
    showToast('New Day 0 started — Day -1 updating…');
    if (action) await action();
  } catch (err) {
    showToast(err.message || 'Rollover failed');
  }
}

async function handleRolloverKeep() {
  const action = state.pendingNavAction;
  closeRolloverModal({ clearPending: false });
  state.pendingNavAction = null;
  try {
    const data = await apiFetch('/api/day0/acknowledge', { method: 'POST' });
    applyDay0Data(data);
    renderSidebar();
    updatePageHeader();
    if (action) await action();
  } catch (err) {
    showToast(err.message || 'Could not keep current epoch');
  }
}

function captureDraftViewState() {
  if (state.view !== 'day0_draft') return;
  const ta = el.specialSurface?.querySelector('.draft-textarea');
  if (ta) state.draftCaret = ta.selectionStart;
  if (el.pageCanvas) state.draftScrollTop = el.pageCanvas.scrollTop;
}

async function switchView(view, { skipGuard = false } = {}) {
  if (state.view === 'day0' && !skipGuard) {
    return requestNavigate(() => switchView(view, { skipGuard: true }));
  }
  if (view === 'day') return loadDay(state.activeDate || getJournalDate(), { skipGuard: true });
  captureDraftViewState();
  // If switching into draft/prev/day-1, flush any pending live Day 0 save silently.
  state.view = view;
  if (view === 'day0_draft' || view === 'prev_day0') {
    state.draftScrollTop = state.draftScrollTop || 0;
  }
  updatePageHeader();
  renderCurrentView();
  renderSidebar();
  setSaveStatus('');
  if (el.pageCanvas && view !== 'day0_draft') el.pageCanvas.scrollTop = 0;
}

async function startNewDay0Draft() {
  try {
    if (state.day0?.day0_draft?.active) {
      await switchView('day0_draft', { skipGuard: true });
      return;
    }
    await saveDay0Now().catch(() => {});
    const data = await apiFetch('/api/day0/draft', { method: 'POST' });
    applyDay0Data(data);
    state.day0RefOpen = false;
    state.day0RefTab = 'prev';
    state.draftCaret = null;
    state.draftScrollTop = 0;
    await switchView('day0_draft', { skipGuard: true });
    showToast('Blank Day 0 draft started');
  } catch (err) {
    showToast(err.message || 'Could not start draft');
  }
}

async function discardDraft() {
  try {
    if (state.draftSaveTimer) {
      clearTimeout(state.draftSaveTimer);
      state.draftSaveTimer = null;
    }
    state.draftDirty = false;
    const data = await apiFetch('/api/day0/draft', { method: 'DELETE' });
    applyDay0Data(data);
    state.draftCaret = null;
    state.draftScrollTop = 0;
    await loadDays();
    await switchView('day0', { skipGuard: true });
    showToast('Draft discarded');
  } catch (err) {
    showToast(err.message || 'Could not discard draft');
  }
}

async function commitDraft() {
  if (!state.day0?.day0_draft?.text?.trim()) return;
  try {
    await saveDraftNow().catch(() => {});
    const data = await apiFetch('/api/day0/draft/commit', { method: 'POST' });
    if (state.draftSaveTimer) {
      clearTimeout(state.draftSaveTimer);
      state.draftSaveTimer = null;
    }
    state.draftDirty = false;
    state.draftCaret = null;
    state.draftScrollTop = 0;
    applyDay0Data(data);
    await loadDays();
    await switchView('day0', { skipGuard: true });
    showToast('New Day 0 committed — Day -1 updating…');
  } catch (err) {
    showToast(err.message || 'Could not commit draft');
  }
}

function openRegenerateModal() {
  const d0 = state.day0;
  if (!d0 || !el.dm1Modal) return;
  const dm1 = d0.day_minus_1_state;
  if (dm1.status === 'pending') return;
  if (!d0.can_regenerate && dm1.status !== 'failed') return;
  const failed = dm1.status === 'failed';
  if (el.dm1ModalTitle) {
    el.dm1ModalTitle.textContent = failed ? 'Retry Day -1' : 'Regenerate Day -1';
  }
  if (el.dm1ModalError) {
    el.dm1ModalError.hidden = !failed;
    el.dm1ModalError.textContent = failed ? dm1.last_error || 'Generation failed' : '';
  }
  if (el.dm1ExtraInput) {
    el.dm1ExtraInput.value = failed ? dm1.last_extra_instructions || '' : '';
  }
  el.dm1Modal.hidden = false;
  requestAnimationFrame(() => {
    el.dm1ExtraInput?.focus();
    const len = el.dm1ExtraInput?.value?.length || 0;
    el.dm1ExtraInput?.setSelectionRange?.(len, len);
  });
}

function closeRegenerateModal() {
  if (el.dm1Modal) el.dm1Modal.hidden = true;
}

async function confirmRegenerateModal() {
  const extra = el.dm1ExtraInput?.value?.trim() || '';
  closeRegenerateModal();
  try {
    if (state.dm1Dirty) await saveDm1Now().catch(() => {});
    const data = await apiFetch('/api/day-minus-1/regenerate', {
      method: 'POST',
      body: JSON.stringify({ extra_instructions: extra }),
    });
    applyDay0Data(data);
    updatePageHeader();
    renderSidebar();
    updateSpecialMeta();
    if (state.view === 'day_minus_1') renderCurrentView();
    showToast('Regenerating Day -1…');
  } catch (err) {
    showToast(err.message || 'Could not regenerate Day -1');
  }
}

async function openEpochsModal() {
  try {
    const data = await apiFetch('/api/epochs');
    const epochs = data.epochs || [];
    if (!el.epochArchiveBody) return;
    el.epochArchiveBody.innerHTML = '';
    if (epochs.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'modal-note';
      empty.textContent = 'No epochs recorded yet.';
      el.epochArchiveBody.appendChild(empty);
    }
    for (const ep of epochs) {
      const card = document.createElement('div');
      card.className = 'epoch-archive-item';
      const head = document.createElement('div');
      head.className = 'epoch-archive-head';
      const active = ep.id === state.day0?.active_epoch_id;
      head.textContent = `${ep.id} · ${active ? 'ACTIVE' : 'CLOSED'} · ${getLocalDateKey(ep.started_at)}${
        ep.closed_at ? ` → ${getLocalDateKey(ep.closed_at)}` : ''
      }`;
      card.appendChild(head);
      const makeBlock = (title, text) => {
        const block = document.createElement('div');
        block.className = 'epoch-archive-block';
        const label = document.createElement('div');
        label.className = 'epoch-archive-label';
        label.textContent = title;
        const pre = document.createElement('pre');
        pre.className = 'epoch-archive-pre';
        pre.textContent = text || '(empty)';
        block.append(label, pre);
        card.appendChild(block);
      };
      makeBlock('DAY 0 AT START', ep.day0_at_start);
      makeBlock('DAY 0 AT CLOSE', ep.day0_at_close);
      makeBlock('DAY -1 PINNED SNAPSHOT', ep.day_minus_1_snapshot?.pinned_text);
      makeBlock('DAY -1 GENERATED SNAPSHOT', ep.day_minus_1_snapshot?.generated_text);
      el.epochArchiveBody.appendChild(card);
    }
    if (el.epochsModal) el.epochsModal.hidden = false;
  } catch (err) {
    showToast(err.message || 'Could not load epochs');
  }
}

// ── Sidebar Pinned Epoch Cards ───────────────────────────────────────────────
function renderPinnedEpochCards() {
  const d0 = state.day0;
  if (!d0) return;
  const pinned = document.createElement('div');
  pinned.className = 'epoch-pinned';
  const draftActive = Boolean(d0.day0_draft?.active);
  const active = getActiveEpoch();
  const startKey = active?.started_at ? getLocalDateKey(active.started_at) : getJournalDate();
  const startFmt = formatEditorialDate(startKey);

  const makeCard = ({
    label,
    sub,
    activeView,
    modified = false,
    muted = false,
    tag = '',
    actionBtn = null,
    onClick,
  }) => {
    const card = document.createElement('div');
    card.className = `epoch-card${activeView ? ' is-active' : ''}${muted ? ' is-muted' : ''}`;
    card.setAttribute('role', 'listitem');
    const body = document.createElement('button');
    body.type = 'button';
    body.className = 'epoch-card-body';
    const top = document.createElement('div');
    top.className = 'epoch-card-top';
    const labelEl = document.createElement('span');
    labelEl.className = 'epoch-card-label';
    labelEl.textContent = label;
    top.appendChild(labelEl);
    if (modified) {
      const dot = document.createElement('span');
      dot.className = 'epoch-dot';
      dot.title = 'Modified since epoch start';
      top.appendChild(dot);
    }
    if (tag) {
      const tagEl = document.createElement('span');
      tagEl.className = 'epoch-tag';
      tagEl.textContent = tag;
      top.appendChild(tagEl);
    }
    const subEl = document.createElement('div');
    subEl.className = 'epoch-card-sub';
    subEl.textContent = sub;
    body.append(top, subEl);
    body.addEventListener('click', () => {
      if (onClick) onClick();
    });
    card.appendChild(body);
    if (actionBtn) card.appendChild(actionBtn);
    pinned.appendChild(card);
  };

  const makeDm1Card = () => {
    const dm1 = d0.day_minus_1_state || {};
    const status = dm1.status || 'synced';
    let action = null;
    if (status === 'synced') {
      action = document.createElement('button');
      action.type = 'button';
      action.className = 'epoch-status-btn epoch-regen-btn';
      action.textContent = '↻';
      action.title = d0.can_regenerate ? 'Regenerate Day -1' : 'Available after first rollover';
      action.setAttribute('aria-label', 'Regenerate Day -1');
      action.disabled = !d0.can_regenerate;
      action.addEventListener('click', (e) => {
        e.stopPropagation();
        openRegenerateModal();
      });
    } else if (status === 'pending') {
      action = document.createElement('span');
      action.className = 'epoch-spinner';
      action.title = 'Generating Day -1…';
      action.setAttribute('aria-label', 'Generating Day -1');
    } else if (status === 'failed') {
      action = document.createElement('button');
      action.type = 'button';
      action.className = 'epoch-retry-btn';
      action.textContent = 'Retry';
      action.title = dm1.last_error || 'Retry Day -1 generation';
      action.addEventListener('click', (e) => {
        e.stopPropagation();
        openRegenerateModal();
      });
    }
    makeCard({
      label: 'DAY -1',
      sub: `${status}${d0.generated_edited ? ' · edited' : ''}`,
      activeView: state.view === 'day_minus_1',
      tag: d0.generated_edited ? 'edited' : '',
      muted: draftActive,
      actionBtn: action,
      onClick: () => {
        switchView('day_minus_1');
        el.pageCanvas.scrollTop = 0;
      },
    });
  };

  if (draftActive) {
    const draftStart = d0.day0_draft.started_at || new Date().toISOString();
    const draftFmt = formatEditorialDate(getLocalDateKey(draftStart));
    makeCard({
      label: 'DAY 0 (DRAFT)',
      sub: `${draftFmt.dayMonth} · drafting`,
      activeView: state.view === 'day0_draft',
      onClick: () => switchView('day0_draft', { skipGuard: true }),
    });
    makeCard({
      label: 'PREV DAY 0',
      sub: `${startFmt.dayMonth} · outgoing`,
      activeView: state.view === 'prev_day0',
      muted: true,
      tag: 'read-only',
      onClick: () => switchView('prev_day0', { skipGuard: true }),
    });
    makeDm1Card();
  } else {
    const modified = Boolean(
      d0.day0_state?.current_hash &&
        d0.day0_state.current_hash !== d0.day0_state.committed_hash
    );
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'epoch-new-btn';
    newBtn.textContent = '+ New';
    newBtn.title = 'Start a blank Day 0 draft';
    newBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startNewDay0Draft();
    });
    makeCard({
      label: 'DAY 0',
      sub: active ? startFmt.dayMonth : 'set baseline',
      activeView: state.view === 'day0',
      modified,
      actionBtn: newBtn,
      onClick: () => {
        if (state.view === 'day0') {
          const ta = el.specialSurface?.querySelector('.day0-textarea');
          ta?.focus();
          return;
        }
        switchView('day0');
        el.pageCanvas.scrollTop = 0;
      },
    });
    makeDm1Card();
  }

  if ((d0.epochs || []).length > 0) {
    const archiveBtn = document.createElement('button');
    archiveBtn.type = 'button';
    archiveBtn.className = 'epoch-archive-btn';
    archiveBtn.textContent = `EPOCH ARCHIVE · ${d0.epochs.length}`;
    archiveBtn.addEventListener('click', () => openEpochsModal());
    pinned.appendChild(archiveBtn);
  }
  el.sidebarList.appendChild(pinned);
}

function renderDay0Surface() {
  const wrap = document.createElement('div');
  wrap.className = 'special-page epoch-page day0-page';
  const hint = document.createElement('div');
  hint.className = 'special-hint';
  const active = getActiveEpoch();
  hint.textContent = active
    ? 'Live Day 0 · current baseline, moods, goals, or orientation'
    : 'Set your initial Day 0 anchor. This mints ep_001 without generating Day -1.';
  const ta = document.createElement('textarea');
  ta.className = 'epoch-textarea day0-textarea';
  ta.value = state.day0?.day0_state?.text || '';
  ta.placeholder = 'Write your Day 0 anchor — current baseline, moods, goals, orientation…';
  ta.spellcheck = true;
  ta.addEventListener('input', () => {
    if (!state.day0) return;
    state.day0.day0_state.text = ta.value;
    autoGrow(ta);
    scheduleDay0Save();
  });
  wrap.append(hint, ta);
  el.specialSurface.appendChild(wrap);
  autoGrow(ta);
}

function updateDraftRefContent(container) {
  if (!container) return;
  container.innerHTML = '';
  const d0 = state.day0;
  if (!d0) return;
  if (state.day0RefTab === 'prev') {
    const pre = document.createElement('pre');
    pre.className = 'draft-ref-text';
    pre.textContent = d0.day0_state?.text || '(empty Day 0)';
    container.appendChild(pre);
  } else {
    const dm1 = d0.day_minus_1_state || {};
    const makeRefBlock = (title, text, placeholder) => {
      const block = document.createElement('div');
      block.className = 'draft-ref-block';
      const label = document.createElement('div');
      label.className = 'draft-ref-label';
      label.textContent = title;
      const pre = document.createElement('pre');
      pre.className = 'draft-ref-text';
      pre.textContent = text || placeholder;
      block.append(label, pre);
      container.appendChild(block);
    };
    makeRefBlock('PINNED · USER-AUTHORED', dm1.pinned_text, '(empty)');
    const sep = document.createElement('div');
    sep.className = 'protected-divider draft-ref-divider';
    sep.textContent = '─── PINNED ABOVE · AUTO-UPDATED BELOW ───';
    container.appendChild(sep);
    makeRefBlock(
      'GENERATED',
      dm1.generated_text,
      d0.is_bootstrap
        ? 'No Day -1 context yet. It will be written after the next Day 0 rollover.'
        : '(empty)'
    );
  }
}

function updateDraftRefVisibility() {
  const layout = el.specialSurface?.querySelector('.draft-layout');
  if (!layout) return;
  const pane = layout.querySelector('.draft-ref-pane');
  layout.classList.toggle('ref-open', Boolean(state.day0RefOpen));
  if (pane) pane.hidden = !state.day0RefOpen;
  if (el.btnDraftRef) el.btnDraftRef.classList.toggle('active', Boolean(state.day0RefOpen));
}

function renderDay0DraftSurface() {
  const d0 = state.day0;
  if (!d0) return;
  const layout = document.createElement('div');
  layout.className = `draft-layout${state.day0RefOpen ? ' ref-open' : ''}`;

  const pane = document.createElement('aside');
  pane.className = 'draft-ref-pane';
  pane.hidden = !state.day0RefOpen;
  const tabs = document.createElement('div');
  tabs.className = 'draft-ref-tabs';
  const tabPrev = document.createElement('button');
  tabPrev.type = 'button';
  tabPrev.className = `draft-ref-tab${state.day0RefTab === 'prev' ? ' active' : ''}`;
  tabPrev.textContent = 'Prev Day 0';
  const tabDm1 = document.createElement('button');
  tabDm1.type = 'button';
  tabDm1.className = `draft-ref-tab${state.day0RefTab === 'minus1' ? ' active' : ''}`;
  tabDm1.textContent = 'Day -1';
  const content = document.createElement('div');
  content.className = 'draft-ref-content';
  tabPrev.addEventListener('click', () => {
    state.day0RefTab = 'prev';
    tabPrev.classList.add('active');
    tabDm1.classList.remove('active');
    updateDraftRefContent(content);
  });
  tabDm1.addEventListener('click', () => {
    state.day0RefTab = 'minus1';
    tabDm1.classList.add('active');
    tabPrev.classList.remove('active');
    updateDraftRefContent(content);
  });
  tabs.append(tabPrev, tabDm1);
  pane.append(tabs, content);
  updateDraftRefContent(content);

  const col = document.createElement('div');
  col.className = 'draft-editor-col';
  const hint = document.createElement('div');
  hint.className = 'special-hint';
  hint.textContent = 'Blank Day 0 draft · live Day 0 stays untouched until you commit';
  const ta = document.createElement('textarea');
  ta.className = 'epoch-textarea draft-textarea';
  ta.value = d0.day0_draft?.text || '';
  ta.placeholder = 'Write the new Day 0 baseline from a blank canvas…';
  ta.spellcheck = true;
  ta.addEventListener('input', () => {
    if (!state.day0?.day0_draft) return;
    state.day0.day0_draft.text = ta.value;
    state.draftCaret = ta.selectionStart;
    autoGrow(ta);
    scheduleDraftSave();
  });
  ta.addEventListener('keyup', () => {
    state.draftCaret = ta.selectionStart;
  });
  ta.addEventListener('click', () => {
    state.draftCaret = ta.selectionStart;
  });
  col.append(hint, ta);
  layout.append(pane, col);
  el.specialSurface.appendChild(layout);
  autoGrow(ta);
  const restoreScroll = state.draftScrollTop || 0;
  const restoreCaret = state.draftCaret;
  requestAnimationFrame(() => {
    if (restoreScroll) el.pageCanvas.scrollTop = restoreScroll;
    if (restoreCaret !== null) {
      const caret = Math.min(restoreCaret, ta.value.length);
      ta.focus({ preventScroll: true });
      try {
        ta.setSelectionRange(caret, caret);
      } catch {
        // ignore
      }
    }
  });
  updateDraftFooterState();
}

function renderPrevDay0Surface() {
  const d0 = state.day0;
  const wrap = document.createElement('div');
  wrap.className = 'special-page prev-day0-page';
  const hint = document.createElement('div');
  hint.className = 'special-hint';
  hint.textContent = 'PREV DAY 0 · outgoing anchor · read-only preview';
  const pre = document.createElement('pre');
  pre.className = 'epoch-readonly';
  pre.textContent = d0?.day0_state?.text || '(empty Day 0)';
  wrap.append(hint, pre);
  el.specialSurface.appendChild(wrap);
}

function renderDayMinus1Surface() {
  const d0 = state.day0;
  if (!d0) return;
  const dm1 = d0.day_minus_1_state || {};
  const wrap = document.createElement('div');
  wrap.className = 'special-page epoch-page dm1-page';

  const pinnedSection = document.createElement('section');
  pinnedSection.className = 'epoch-section';
  const pinnedLabel = document.createElement('div');
  pinnedLabel.className = 'epoch-section-label';
  pinnedLabel.textContent = 'PINNED · USER-AUTHORED';
  const pinnedTa = document.createElement('textarea');
  pinnedTa.className = 'epoch-textarea dm1-pinned-textarea';
  pinnedTa.value = dm1.pinned_text || '';
  pinnedTa.placeholder = 'Persistent user rules / steering notes kept above the divider…';
  pinnedTa.spellcheck = true;
  pinnedTa.addEventListener('input', () => {
    state.day0.day_minus_1_state.pinned_text = pinnedTa.value;
    autoGrow(pinnedTa);
    scheduleDm1Save();
  });
  pinnedSection.append(pinnedLabel, pinnedTa);

  const divider = document.createElement('div');
  divider.className = 'protected-divider';
  divider.textContent = '─── PINNED ABOVE · AUTO-UPDATED BELOW ───';

  const genSection = document.createElement('section');
  genSection.className = 'epoch-section';
  const genHead = document.createElement('div');
  genHead.className = 'epoch-section-head';
  const genLabel = document.createElement('div');
  genLabel.className = 'epoch-section-label';
  genLabel.textContent = 'GENERATED · AUTO-UPDATED';
  const statusPill = document.createElement('span');
  statusPill.className = `dm1-status-pill is-${dm1.status || 'synced'}`;
  statusPill.dataset.dm1Status = '1';
  statusPill.textContent = dm1.status || 'synced';
  const editedTag = document.createElement('span');
  editedTag.className = 'dm1-edited-tag';
  editedTag.dataset.dm1Edited = '1';
  editedTag.textContent = 'edited';
  editedTag.hidden = !d0.generated_edited;
  genHead.append(genLabel, statusPill, editedTag);
  const genTa = document.createElement('textarea');
  genTa.className = 'epoch-textarea dm1-generated-textarea';
  genTa.value = dm1.generated_text || '';
  genTa.placeholder = d0.is_bootstrap
    ? 'No Day -1 context yet. It will be written after the next Day 0 rollover.'
    : 'Generated context appears here after rollover…';
  genTa.spellcheck = true;
  genTa.addEventListener('input', () => {
    state.day0.day_minus_1_state.generated_text = genTa.value;
    if (state.day0.generated_raw_hash) state.day0.generated_edited = true;
    autoGrow(genTa);
    scheduleDm1Save();
  });
  genSection.append(genHead);
  if (dm1.status === 'failed') {
    const errRow = document.createElement('div');
    errRow.className = 'dm1-inline-error';
    const errText = document.createElement('span');
    errText.textContent = dm1.last_error || 'Generation failed';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'modal-btn accent';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => openRegenerateModal());
    errRow.append(errText, retryBtn);
    genSection.appendChild(errRow);
  } else if (dm1.status === 'pending') {
    const pendingRow = document.createElement('div');
    pendingRow.className = 'dm1-inline-pending';
    pendingRow.textContent = 'Generating Day -1 context…';
    genSection.appendChild(pendingRow);
  }
  genSection.appendChild(genTa);

  wrap.append(pinnedSection, divider, genSection);
  el.specialSurface.appendChild(wrap);
  autoGrow(pinnedTa);
  autoGrow(genTa);
}

function renderCurrentView() {
  if (state.view === 'day') {
    if (el.specialSurface) el.specialSurface.hidden = true;
    if (el.sectionsContainer) el.sectionsContainer.hidden = false;
    updateFooterChrome();
    updateWordCount();
    return;
  }
  if (el.sectionsContainer) el.sectionsContainer.hidden = true;
  if (el.lazyPrompt) el.lazyPrompt.hidden = true;
  if (el.specialSurface) {
    el.specialSurface.hidden = false;
    el.specialSurface.innerHTML = '';
  }
  if (!state.day0) {
    const loading = document.createElement('div');
    loading.className = 'empty-day-note';
    loading.textContent = 'Loading Day 0…';
    el.specialSurface?.appendChild(loading);
    return;
  }
  if (state.view === 'day0') renderDay0Surface();
  else if (state.view === 'day0_draft') renderDay0DraftSurface();
  else if (state.view === 'prev_day0') renderPrevDay0Surface();
  else if (state.view === 'day_minus_1') renderDayMinus1Surface();
  updateFooterChrome();
  updateDayNavControls();
  updateWordCount();
}

async function refreshDay0FromServer() {
  try {
    const activeField = document.activeElement;
    const editingSpecial =
      activeField &&
      el.specialSurface?.contains(activeField) &&
      (activeField.tagName === 'TEXTAREA' || activeField.tagName === 'INPUT');
    const dirty = state.day0Dirty || state.draftDirty || state.dm1Dirty;
    const preserve = Boolean(editingSpecial || dirty);
    const data = await apiFetch('/api/day0');
    applyDay0Data(data, { preserveEditable: preserve });
    if (!preserve && state.view !== 'day') {
      state.view = state.day0.day0_draft?.active && state.view === 'day0' ? 'day0_draft' : state.view;
      updatePageHeader();
      renderCurrentView();
    } else {
      updatePageHeader();
      updateSpecialMeta();
    }
    renderSidebar();
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
  }
}

// ── Bookmarks, Left-Rail Colored Marks & Precision Jump ─────────────────────
async function loadBookmarks() {
  try {
    const data = await apiFetch('/api/bookmarks');
    state.bookmarks = data.bookmarks || [];
    updateBookmarkBadge();
    if (state.sidebarTab === 'bookmarks') renderSidebar();
    refreshBookmarkDecorations();
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
  }
}

function updateBookmarkBadge() {
  if (!el.bookmarkCount) return;
  el.bookmarkCount.textContent = state.bookmarks.length > 0 ? String(state.bookmarks.length) : '';
}

function setSidebarTab(tab) {
  state.sidebarTab = tab === 'bookmarks' ? 'bookmarks' : 'days';
  el.tabDays?.classList.toggle('active', state.sidebarTab === 'days');
  el.tabDays?.setAttribute('aria-selected', String(state.sidebarTab === 'days'));
  el.tabBookmarks?.classList.toggle('active', state.sidebarTab === 'bookmarks');
  el.tabBookmarks?.setAttribute('aria-selected', String(state.sidebarTab === 'bookmarks'));
  renderSidebar();
}

function getActiveDayBookmarks() {
  return state.bookmarks.filter((b) => b.date === state.activeDate);
}

/**
 * Find a bookmark's exact match location inside state.sections.
 * Returns { secIdx, blockIdx, startIdx, endIdx } or null if not found.
 */
function locateBookmarkInDay(bm) {
  const needle = String(bm.text || '').trim();
  if (!needle) return null;

  const tryMatchInSec = (secIdx) => {
    const sec = state.sections[secIdx];
    if (!sec) return null;
    for (let blockIdx = 0; blockIdx < sec.blocks.length; blockIdx++) {
      const b = sec.blocks[blockIdx];
      if (b.type === 'divider') continue;
      const hay = String(b.text || '');
      const idx = hay.indexOf(needle);
      if (idx !== -1) {
        return { secIdx, blockIdx, startIdx: idx, endIdx: idx + needle.length };
      }
      // Fallback: match first non-empty line of a multi-line bookmark if user slightly edited later lines
      const firstLine = needle.split('\n').map((l) => l.trim()).find(Boolean);
      if (firstLine && firstLine.length >= 8) {
        const lineIdx = hay.indexOf(firstLine);
        if (lineIdx !== -1) {
          return { secIdx, blockIdx, startIdx: lineIdx, endIdx: lineIdx + firstLine.length };
        }
      }
    }
    return null;
  };

  if (bm.period) {
    const prefSecIdx = state.sections.findIndex((s) => s.period === bm.period);
    if (prefSecIdx !== -1) {
      const hit = tryMatchInSec(prefSecIdx);
      if (hit) return hit;
    }
  }
  for (let i = 0; i < state.sections.length; i++) {
    const hit = tryMatchInSec(i);
    if (hit) return hit;
  }
  return null;
}

/**
 * Render colored left-rail segments and subtle line background washes for all bookmarks on the active day.
 * Returns a Map<bookmarkId, { canvasTop, height }> for precision scroll-to-bookmark.
 */
function refreshBookmarkDecorations({ pulseBookmarkId = null } = {}) {
  const positions = new Map();
  const dayBookmarks = getActiveDayBookmarks();

  // Clear previous rail segments and underlay bands
  el.sectionsContainer.querySelectorAll('.bookmark-rail-layer').forEach((n) => (n.innerHTML = ''));
  el.sectionsContainer.querySelectorAll('.bookmark-underlay').forEach((n) => (n.innerHTML = ''));
  el.sectionsContainer
    .querySelectorAll('.is-bookmarked-block, .is-bookmark-pulse')
    .forEach((n) => n.classList.remove('is-bookmarked-block', 'is-bookmark-pulse'));

  if (dayBookmarks.length === 0) return positions;

  const canvasRect = el.pageCanvas.getBoundingClientRect();
  const canvasScroll = el.pageCanvas.scrollTop;

  for (const bm of dayBookmarks) {
    const loc = locateBookmarkInDay(bm);
    if (!loc) continue;

    const tb = el.sectionsContainer.querySelector(`.time-block[data-sec-idx="${loc.secIdx}"]`);
    const railLayer = tb?.querySelector('.bookmark-rail-layer');
    if (!tb || !railLayer) continue;

    const tbRect = tb.getBoundingClientRect();
    const isPulse = Boolean(pulseBookmarkId && bm.id === pulseBookmarkId);

    if (state.previewMode) {
      const markEl = tb.querySelector(`.bookmark-inline[data-bookmark-id="${bm.id}"]`);
      const fallbackEl =
        markEl || tb.querySelector(`[data-block-idx="${loc.blockIdx}"]`);
      if (!fallbackEl) continue;

      const r = fallbackEl.getBoundingClientRect();
      const relTop = Math.max(0, r.top - tbRect.top);
      const height = Math.max(18, r.height);

      const seg = document.createElement('div');
      seg.className = `bookmark-rail-seg${isPulse ? ' is-pulsing' : ''}`;
      seg.style.top = `${relTop}px`;
      seg.style.height = `${height}px`;
      railLayer.appendChild(seg);

      if (isPulse && markEl) {
        markEl.classList.remove('is-pulsing');
        void markEl.offsetWidth;
        markEl.classList.add('is-pulsing');
      }

      positions.set(bm.id, {
        canvasTop: r.top - canvasRect.top + canvasScroll,
        height,
      });
      continue;
    }

    // Edit Mode
    const block = state.sections[loc.secIdx]?.blocks[loc.blockIdx];
    const field = getBlockFieldEl(loc.secIdx, loc.blockIdx);
    if (!block || !field) continue;

    if (block.type === 'prose') {
      const wrap = field.closest('.prose-wrap');
      const underlay = wrap?.querySelector('.bookmark-underlay');
      const measured = measureRangeInTextarea(field, loc.startIdx, loc.endIdx);
      if (!wrap || !underlay || !measured) continue;

      const band = document.createElement('div');
      band.className = `bookmark-bg-band${isPulse ? ' is-pulsing' : ''}`;
      band.style.top = `${measured.top}px`;
      band.style.height = `${measured.height}px`;
      underlay.appendChild(band);

      const fieldRect = field.getBoundingClientRect();
      const railTop = Math.max(0, fieldRect.top - tbRect.top + measured.top);

      const seg = document.createElement('div');
      seg.className = `bookmark-rail-seg${isPulse ? ' is-pulsing' : ''}`;
      seg.style.top = `${railTop}px`;
      seg.style.height = `${measured.height}px`;
      railLayer.appendChild(seg);

      positions.set(bm.id, {
        canvasTop: fieldRect.top - canvasRect.top + canvasScroll + measured.top,
        height: measured.height,
      });
    } else {
      const container = field.closest('.todo-row, .quote-card') || field;
      container.classList.add('is-bookmarked-block');
      if (isPulse) {
        container.classList.remove('is-bookmark-pulse');
        void container.offsetWidth;
        container.classList.add('is-bookmark-pulse');
      }
      const r = container.getBoundingClientRect();
      const railTop = Math.max(0, r.top - tbRect.top);
      const seg = document.createElement('div');
      seg.className = `bookmark-rail-seg${isPulse ? ' is-pulsing' : ''}`;
      seg.style.top = `${railTop}px`;
      seg.style.height = `${Math.max(18, r.height)}px`;
      railLayer.appendChild(seg);

      positions.set(bm.id, {
        canvasTop: r.top - canvasRect.top + canvasScroll,
        height: r.height,
      });
    }
  }

  return positions;
}

function openBookmarkFallbackModal(bm) {
  if (!el.bookmarkModal) return;
  const { dayMonth, dow } = formatEditorialDate(bm.date);
  el.bookmarkModalQuote.textContent = bm.text;
  el.bookmarkModalMeta.textContent = `${getDayLabel(bm.date)} · ${dayMonth} ${dow}${bm.period ? ` · ${bm.period}` : ''} (original text was edited or moved)`;
  el.bookmarkModal.hidden = false;
}

async function jumpToBookmark(bm) {
  const prevDate = state.activeDate;
  const dayChanged = bm.date !== prevDate;
  if (dayChanged) {
    const dir = bm.date > prevDate ? 1 : -1;
    await loadDay(bm.date, { selectPeriod: bm.period || null });
    animatePaperSwipe(dir);
  } else if (bm.period && state.sections.some((s) => s.period === bm.period)) {
    state.activePeriodHighlight = bm.period;
    highlightSelectedSectionHeading();
    renderSidebar();
  }

  autoGrowAllTextareas({ preserveScroll: true });
  const positions = refreshBookmarkDecorations({ pulseBookmarkId: bm.id });
  const pos = positions.get(bm.id);

  if (pos) {
    suppressScrollSpyUntil = Date.now() + 500;
    const targetTop = Math.max(
      0,
      pos.canvasTop - el.pageCanvas.clientHeight * 0.35 + pos.height / 2
    );
    el.pageCanvas.scrollTo({ top: targetTop, behavior: 'smooth' });
  } else {
    // Original passage was later edited/removed: scroll to section if present + show saved quote modal
    const secIdx = bm.period ? state.sections.findIndex((s) => s.period === bm.period) : -1;
    if (secIdx !== -1) scrollToSection(secIdx);
    openBookmarkFallbackModal(bm);
  }
}

function renderBookmarksList() {
  const q = state.searchQuery.trim().toLowerCase();
  const items = q
    ? state.bookmarks.filter(
        (b) =>
          b.text.toLowerCase().includes(q) ||
          b.date.includes(q) ||
          (b.period || '').toLowerCase().includes(q)
      )
    : state.bookmarks;

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty';
    empty.textContent = q
      ? 'No matching bookmarks'
      : 'Highlight any text in your journal to save a bookmark ★';
    el.sidebarList.appendChild(empty);
    return;
  }

  for (const bm of items) {
    const card = document.createElement('div');
    card.className = 'bookmark-card';
    card.setAttribute('role', 'listitem');

    const excerpt = document.createElement('div');
    excerpt.className = 'bookmark-excerpt';
    excerpt.textContent = bm.text;

    const { dayMonth, dow } = formatEditorialDate(bm.date);
    const meta = document.createElement('div');
    meta.className = 'bookmark-meta';
    meta.textContent = `${getDayLabel(bm.date)} · ${dayMonth} ${dow}${bm.period ? ` · ${bm.period}` : ''}`;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'bookmark-del';
    delBtn.title = 'Remove bookmark';
    delBtn.setAttribute('aria-label', 'Remove bookmark');
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await apiFetch(`/api/bookmarks/${encodeURIComponent(bm.id)}`, { method: 'DELETE' });
        state.bookmarks = state.bookmarks.filter((x) => x.id !== bm.id);
        updateBookmarkBadge();
        renderSidebar();
        refreshBookmarkDecorations();
      } catch (err) {
        console.error(err);
      }
    });

    card.append(excerpt, meta, delBtn);
    card.addEventListener('click', () => {
      jumpToBookmark(bm);
    });
    el.sidebarList.appendChild(card);
  }
}

// ── Side-by-Side Accommodating Sidebar (No Dimmed Overlay) ──────────────────
function setDrawerOpen(open, { persist = true } = {}) {
  state.drawerOpen = Boolean(open);
  el.frame.classList.toggle('drawer-open', state.drawerOpen);
  el.body.classList.toggle('drawer-open', state.drawerOpen);
  el.btnSidebar.classList.toggle('active', state.drawerOpen);
  el.btnSidebar.setAttribute('aria-expanded', String(state.drawerOpen));
  if (persist) {
    localStorage.setItem('journal_sidebar_open', String(state.drawerOpen));
  }
  state.sidebarFocused = state.drawerOpen;
  // Re-measure textareas & bookmark rail highlights after width transition settles
  setTimeout(() => {
    autoGrowAllTextareas({ preserveScroll: true });
    refreshBookmarkDecorations();
  }, 240);
}

function toggleSidebar() {
  setDrawerOpen(!state.drawerOpen);
}

function renderSidebar() {
  el.sidebarList.innerHTML = '';

  renderPinnedEpochCards();

  if (state.sidebarTab === 'bookmarks') {
    renderBookmarksList();
    return;
  }

  if (state.searchQuery.trim()) {
    if (state.searchResults.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'sidebar-empty';
      empty.textContent = 'No matches';
      el.sidebarList.appendChild(empty);
      return;
    }
    for (const hit of state.searchResults) {
      el.sidebarList.appendChild(
        createSidebarDayGroup(
          hit.date,
          hit.periods,
          hit.periodTimes || {},
          hit.matches?.[0]?.text || ''
        )
      );
    }
    return;
  }

  const today = getJournalDate();
  const days = [...state.days];
  if (!days.some((d) => d.date === today)) {
    days.unshift({ date: today, periods: [], periodTimes: {}, preview: '' });
  }

  let currentMonth = '';
  for (const d of days) {
    const { monthKey } = formatEditorialDate(d.date);
    if (monthKey !== currentMonth) {
      currentMonth = monthKey;
      const mh = document.createElement('div');
      mh.className = 'sidebar-month';
      mh.textContent = monthKey;
      el.sidebarList.appendChild(mh);
    }
    el.sidebarList.appendChild(createSidebarDayGroup(d.date, d.periods, d.periodTimes || {}));
  }
}

function createSidebarDayGroup(dateStr, periods = [], periodTimes = {}, snippet = '') {
  const { dayMonth, dow } = formatEditorialDate(dateStr);
  const group = document.createElement('div');
  group.className = `day-group${state.view === 'day' && dateStr === state.activeDate ? ' is-active-day' : ''}`;
  group.setAttribute('role', 'listitem');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'day-item';

  const top = document.createElement('div');
  top.className = 'day-item-top';

  const dateSpan = document.createElement('span');
  dateSpan.className = 'day-item-date';
  dateSpan.textContent = getDayLabel(dateStr);

  const dowSpan = document.createElement('span');
  dowSpan.className = 'day-item-dow';
  dowSpan.textContent = dow;

  top.append(dateSpan, dowSpan);
  btn.appendChild(top);

  const sub = document.createElement('div');
  sub.className = 'day-item-sub';
  sub.textContent = dayMonth;
  btn.appendChild(sub);

  if (snippet) {
    const snip = document.createElement('div');
    snip.className = 'search-snippet';
    snip.textContent = snippet;
    btn.appendChild(snip);
  }

  btn.addEventListener('click', async () => {
    state.sidebarFocused = true;
    const dir = dateStr < state.activeDate ? -1 : dateStr > state.activeDate ? 1 : 0;
    if (state.view !== 'day' || dateStr !== state.activeDate) {
      await loadDay(dateStr);
      el.pageCanvas.scrollTop = 0;
      if (dir) animatePaperSwipe(dir);
    } else {
      const firstPeriod = state.sections[0]?.period || null;
      if (firstPeriod) {
        await jumpToDayPeriod(dateStr, firstPeriod, { focusEditor: false });
      }
    }
  });

  group.appendChild(btn);

  const displayPeriods = [...periods];
  if (dateStr === getJournalDate()) {
    const cur = getPeriodForTime();
    if (!displayPeriods.includes(cur)) {
      displayPeriods.push(cur);
    }
  }

  if (displayPeriods.length > 0) {
    const list = document.createElement('div');
    list.className = 'wheel-periods';
    const order = new Map(PERIODS.map((p, i) => [p, i]));
    displayPeriods.sort((a, b) => (order.get(a) ?? 9) - (order.get(b) ?? 9));

    for (const p of displayPeriods) {
      const pBtn = document.createElement('button');
      pBtn.type = 'button';
      const isActivePeriod =
        dateStr === state.activeDate && state.activePeriodHighlight === p;
      pBtn.className = `wheel-period-item${isActivePeriod ? ' active' : ''}`;
      pBtn.dataset.wheelDate = dateStr;
      pBtn.dataset.wheelPeriod = p;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'wheel-period-name';
      nameSpan.textContent = p;

      const timeSpan = document.createElement('span');
      timeSpan.className = 'wheel-period-time';
      timeSpan.textContent = periodTimes[p] || (periods.includes(p) ? '' : '·');

      pBtn.append(nameSpan, timeSpan);
      pBtn.addEventListener('click', () => {
        state.sidebarFocused = true;
        state.activeDividerSelection = null;
        clearDividerHighlights();
        jumpToDayPeriod(dateStr, p, { focusEditor: false });
      });
      list.appendChild(pBtn);

      if (isActivePeriod) {
        const divList = createSidebarDividerList(p);
        if (divList) {
          pBtn.setAttribute('aria-expanded', 'true');
          list.appendChild(divList);
        }
      }
    }

    group.appendChild(list);
  }

  return group;
}

function getDividersForPeriod(period) {
  const secIdx = state.sections.findIndex((s) => s.period === period);
  if (secIdx === -1) return [];
  const blocks = state.sections[secIdx].blocks || [];
  const items = [];
  let order = 0;

  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].type !== 'divider') continue;
    order += 1;
    let snippet = '';
    for (let j = i + 1; j < blocks.length; j++) {
      if (blocks[j].type === 'divider') break;
      const raw = String(blocks[j].text || '');
      const firstLine = raw
        .split('\n')
        .map((l) => l.replace(/^>\s?/, '').replace(/\[\d{2}:\d{2}\]\s*/g, '').trim())
        .find(Boolean);
      if (firstLine) {
        snippet = firstLine.slice(0, 64);
        break;
      }
    }
    items.push({
      secIdx,
      blockIdx: i,
      order,
      time: blocks[i].time || '',
      snippet,
    });
  }
  return items;
}

function getDividerScrollTargetTop(dividerEl) {
  if (!dividerEl || !el.pageCanvas) return null;
  const divRect = dividerEl.getBoundingClientRect();
  const canvasRect = el.pageCanvas.getBoundingClientRect();
  return Math.max(
    0,
    el.pageCanvas.scrollTop + (divRect.top - canvasRect.top) - Math.min(96, canvasRect.height * 0.22)
  );
}

function getSectionScrollTargetTop(secIdx) {
  const tb = el.sectionsContainer.querySelector(`.time-block[data-sec-idx="${secIdx}"]`);
  if (!tb || !el.pageCanvas) return null;
  const tbRect = tb.getBoundingClientRect();
  const canvasRect = el.pageCanvas.getBoundingClientRect();
  return Math.max(0, el.pageCanvas.scrollTop + (tbRect.top - canvasRect.top) - 12);
}

function getClampedCanvasScrollTop(targetTop) {
  if (!el.pageCanvas || targetTop === null) return targetTop;
  const maxScroll = Math.max(0, el.pageCanvas.scrollHeight - el.pageCanvas.clientHeight);
  return Math.max(0, Math.min(targetTop, maxScroll));
}

function highlightDividerInCanvas(secIdx, blockIdx, { focusEl = false } = {}) {
  const dividerEl = getDividerEl(secIdx, blockIdx);
  if (!dividerEl) return false;
  clearDividerHighlights(dividerEl);
  dividerEl.classList.add('is-highlighted');
  if (focusEl) dividerEl.focus({ preventScroll: true });

  if (el.pageCanvas) {
    suppressScrollSpyUntil = Date.now() + 450;
    const targetTop = getDividerScrollTargetTop(dividerEl);
    if (targetTop !== null) {
      el.pageCanvas.scrollTo({
        top: targetTop,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    }
  }
  return true;
}

function focusEntryAfterDivider(secIdx, blockIdx) {
  if (state.previewMode) togglePreviewMode(false);
  state.sidebarFocused = false;
  state.activeDividerSelection = null;
  state.dividerScrolledToHeader = false;
  clearDividerHighlights();
  syncSidebarDividerSelectionUI();

  const sec = state.sections[secIdx];
  if (!sec) return;
  const nextBlock = sec.blocks[blockIdx + 1];
  if (nextBlock && nextBlock.type !== 'divider') {
    focusBlock(secIdx, blockIdx + 1, 0, { ensureVisible: true });
  } else {
    sec.blocks.splice(blockIdx + 1, 0, { type: 'prose', text: '' });
    renderSections({ secIdx, blockIdx: blockIdx + 1, caretPos: 0 });
    scheduleSave();
  }
}

function flashDividerBoundary(itemEl) {
  if (!itemEl || prefersReducedMotion()) return;
  itemEl.classList.add('is-boundary');
  setTimeout(() => itemEl.classList.remove('is-boundary'), 160);
}

function syncSidebarDividerSelectionUI() {
  const list = el.sidebarList.querySelector('.sidebar-divider-list');
  if (!list) return;
  const items = [...list.querySelectorAll('.sidebar-divider-item')];
  let matchedAny = false;
  items.forEach((btn) => {
    const isSel =
      state.activeDividerSelection &&
      Number(btn.dataset.secIdx) === state.activeDividerSelection.secIdx &&
      Number(btn.dataset.blockIdx) === state.activeDividerSelection.blockIdx;
    btn.classList.toggle('active', Boolean(isSel));
    btn.tabIndex = isSel ? 0 : -1;
    if (isSel) matchedAny = true;
  });
  if (!matchedAny && items[0]) {
    items[0].tabIndex = 0;
  }
}

function selectSidebarDividerItem(btn, { focusSidebarBtn = true } = {}) {
  if (!btn) return;
  const secIdx = Number(btn.dataset.secIdx);
  const blockIdx = Number(btn.dataset.blockIdx);
  state.sidebarFocused = true;
  state.activeDividerSelection = { secIdx, blockIdx };
  state.dividerScrolledToHeader = false;
  syncSidebarDividerSelectionUI();
  if (focusSidebarBtn) {
    btn.focus({ preventScroll: true });
    btn.scrollIntoView({
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }
  highlightDividerInCanvas(secIdx, blockIdx, { focusEl: false });
}

function createSidebarDividerList(period) {
  const dividers = getDividersForPeriod(period);
  if (dividers.length === 0) return null;

  const list = document.createElement('div');
  list.className = 'sidebar-divider-list';
  list.setAttribute('role', 'list');
  list.dataset.period = period.toLowerCase();

  dividers.forEach((d, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sidebar-divider-item';
    btn.setAttribute('role', 'listitem');
    btn.dataset.secIdx = String(d.secIdx);
    btn.dataset.blockIdx = String(d.blockIdx);

    const isSel =
      state.activeDividerSelection &&
      state.activeDividerSelection.secIdx === d.secIdx &&
      state.activeDividerSelection.blockIdx === d.blockIdx;
    btn.classList.toggle('active', Boolean(isSel));
    btn.tabIndex = isSel || (!state.activeDividerSelection && idx === 0) ? 0 : -1;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'sidebar-divider-time';
    timeSpan.textContent = d.time || `#${d.order}`;
    btn.appendChild(timeSpan);

    if (d.snippet) {
      const snipSpan = document.createElement('span');
      snipSpan.className = 'sidebar-divider-snippet';
      snipSpan.textContent = `· ${d.snippet}`;
      btn.appendChild(snipSpan);
    }

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      selectSidebarDividerItem(btn, { focusSidebarBtn: true });
    });

    btn.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      focusEntryAfterDivider(d.secIdx, d.blockIdx);
    });

    btn.addEventListener('keydown', (e) => {
      const siblings = [...list.querySelectorAll('.sidebar-divider-item')];
      const cur = siblings.indexOf(btn);
      if (cur === -1) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();

        // If we are above the active divider's scroll height (e.g. after pressing Up to the
        // period header, or after scrolling up manually), first scroll down to this divider's
        // scroll height before advancing to the next divider.
        const dividerEl = getDividerEl(d.secIdx, d.blockIdx);
        const rawDivTop = getDividerScrollTargetTop(dividerEl);
        const clampedDivTop = getClampedCanvasScrollTop(rawDivTop);
        const isAboveDivider =
          clampedDivTop !== null && el.pageCanvas && el.pageCanvas.scrollTop < clampedDivTop - 12;
        const shouldScrollToCurrentDividerFirst =
          state.dividerScrolledToHeader ||
          (Date.now() >= suppressScrollSpyUntil && isAboveDivider);

        if (shouldScrollToCurrentDividerFirst) {
          state.dividerScrolledToHeader = false;
          highlightDividerInCanvas(d.secIdx, d.blockIdx, { focusEl: false });
          return;
        }

        if (cur < siblings.length - 1) {
          selectSidebarDividerItem(siblings[cur + 1], { focusSidebarBtn: true });
        } else {
          flashDividerBoundary(btn);
        }
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (cur > 0) {
          selectSidebarDividerItem(siblings[cur - 1], { focusSidebarBtn: true });
        } else {
          // At Divider 1: scroll to top of current highlighted period while keeping Divider 1 active
          const rawSecTop = getSectionScrollTargetTop(d.secIdx);
          const clampedSecTop = getClampedCanvasScrollTop(rawSecTop);
          const canScrollToHeader =
            clampedSecTop !== null && el.pageCanvas && el.pageCanvas.scrollTop > clampedSecTop + 6;
          if (canScrollToHeader) {
            state.dividerScrolledToHeader = true;
            scrollToSection(d.secIdx);
          } else {
            flashDividerBoundary(btn);
          }
        }
        return;
      }

      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        selectSidebarDividerItem(siblings[0], { focusSidebarBtn: true });
        return;
      }

      if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        selectSidebarDividerItem(siblings[siblings.length - 1], { focusSidebarBtn: true });
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        focusEntryAfterDivider(d.secIdx, d.blockIdx);
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        e.stopPropagation();
        selectSidebarDividerItem(btn, { focusSidebarBtn: true });
        return;
      }

      if (e.key === 'ArrowLeft' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        state.activeDividerSelection = null;
        state.dividerScrolledToHeader = false;
        clearDividerHighlights();
        syncSidebarDividerSelectionUI();
        const parentPeriodBtn = list.previousElementSibling;
        if (parentPeriodBtn?.classList.contains('wheel-period-item')) {
          parentPeriodBtn.focus({ preventScroll: true });
        }
      }
    });

    list.appendChild(btn);
  });

  return list;
}

// ── Motion: Directional Paper Swipe (Day-to-Day Only) ───────────────────────
let activePageAnim = null;
const prefersReducedMotion = () =>
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function animatePaperSwipe(dir = 1) {
  if (activePageAnim) {
    activePageAnim.cancel();
    activePageAnim = null;
  }
  const target = el.sectionsContainer;
  if (!target || typeof target.animate !== 'function') return;

  if (prefersReducedMotion()) {
    activePageAnim = target.animate([{ opacity: 0.45 }, { opacity: 1 }], {
      duration: 150,
      easing: 'ease-out',
    });
    return;
  }

  const offset = dir >= 0 ? 24 : -24;
  activePageAnim = target.animate(
    [
      { opacity: 0, transform: `translate3d(${offset}px, 0, 0) scale(0.988)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ],
    {
      duration: 210,
      easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
    }
  );
  activePageAnim.onfinish = () => {
    activePageAnim = null;
  };
}

let suppressScrollSpyUntil = 0;

function syncSidebarActivePeriod() {
  // Collapse all previous divider sub-lists cleanly
  el.sidebarList.querySelectorAll('.sidebar-divider-list').forEach((node) => node.remove());

  let activePeriodBtn = null;
  el.sidebarList.querySelectorAll('.wheel-period-item').forEach((item) => {
    const isActive =
      item.dataset.wheelDate === state.activeDate &&
      item.dataset.wheelPeriod === state.activePeriodHighlight;
    item.classList.toggle('active', isActive);
    item.removeAttribute('aria-expanded');
    if (isActive) activePeriodBtn = item;
  });

  if (
    state.activeDividerSelection &&
    state.sections[state.activeDividerSelection.secIdx]?.period !== state.activePeriodHighlight
  ) {
    state.activeDividerSelection = null;
    state.dividerScrolledToHeader = false;
  }

  if (activePeriodBtn && state.activePeriodHighlight) {
    const divList = createSidebarDividerList(state.activePeriodHighlight);
    if (divList) {
      activePeriodBtn.setAttribute('aria-expanded', 'true');
      activePeriodBtn.insertAdjacentElement('afterend', divList);
    }
  }
}

function highlightSelectedSectionHeading() {
  const blocks = el.sectionsContainer.querySelectorAll('.time-block');
  blocks.forEach((tb) => {
    const idx = Number(tb.dataset.secIdx);
    const period = state.sections[idx]?.period;
    const isSel = Boolean(state.activePeriodHighlight && period === state.activePeriodHighlight);
    tb.classList.toggle('active', isSel);
    const header = tb.querySelector('.section-header-block');
    header?.classList.toggle('is-selected', isSel);
  });
  syncSidebarActivePeriod();
}

function scrollToSection(secIdx) {
  const targetTop = getSectionScrollTargetTop(secIdx);
  if (targetTop === null || !el.pageCanvas) return;
  suppressScrollSpyUntil = Date.now() + 450;
  el.pageCanvas.scrollTo({
    top: targetTop,
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
  });
}

async function jumpToDayPeriod(dateStr, period, { swipeDir = null, focusEditor = true } = {}) {
  const prevDate = state.activeDate;
  let dir = swipeDir;
  if (dir === null && dateStr !== prevDate) {
    dir = dateStr > prevDate ? 1 : -1;
  }

  const dayChanged = dateStr !== state.activeDate;
  if (dayChanged) {
    await loadDay(dateStr, { selectPeriod: period });
    el.pageCanvas.scrollTop = 0;
  }

  const secIdx = state.sections.findIndex((s) => s.period === period);
  if (secIdx !== -1) {
    state.activePeriodHighlight = period;
    scrollToSection(secIdx);
    if (focusEditor && !state.previewMode) {
      const lastBlockIdx = Math.max(0, state.sections[secIdx].blocks.length - 1);
      focusBlock(secIdx, lastBlockIdx, 'end');
    }
    if (dayChanged) renderSidebar();
  } else if (dateStr === getJournalDate() && period === getPeriodForTime()) {
    state.activePeriodHighlight = period;
    if (focusEditor && !state.previewMode) ensureCurrentPeriodSection();
    if (dayChanged) renderSidebar();
  }

  highlightSelectedSectionHeading();

  if (dayChanged && dir) {
    animatePaperSwipe(dir);
  }
}

// ── Divider Block DOM Builder (Highlightable Entity in Edit & Preview Modes) ─
function getDividerEl(secIdx, blockIdx) {
  return el.sectionsContainer.querySelector(
    `.divider-block[data-sec-idx="${secIdx}"][data-block-idx="${blockIdx}"]`
  );
}

function clearDividerHighlights(exceptEl = null) {
  el.sectionsContainer.querySelectorAll('.divider-block.is-highlighted').forEach((node) => {
    if (node !== exceptEl) node.classList.remove('is-highlighted');
  });
}

function focusDivider(secIdx, blockIdx, { ensureVisible = false } = {}) {
  const dividerEl = getDividerEl(secIdx, blockIdx);
  if (!dividerEl) return false;
  clearDividerHighlights(dividerEl);
  dividerEl.classList.add('is-highlighted');
  dividerEl.focus({ preventScroll: true });
  onBlockFocus(secIdx, blockIdx);
  if (ensureVisible) {
    dividerEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  return true;
}

function removeDividerBlock(secIdx, blockIdx) {
  const sec = state.sections[secIdx];
  if (!sec || sec.blocks[blockIdx]?.type !== 'divider') return;
  sec.blocks.splice(blockIdx, 1);
  normalizeSectionBlocks(sec);
  state.activeDividerSelection = null;
  const targetIdx = Math.min(Math.max(0, blockIdx - 1), sec.blocks.length - 1);
  renderSections({ secIdx, blockIdx: targetIdx, caretPos: 'end' });
  syncSidebarActivePeriod();
  scheduleSave();
}

function createDividerEl(secIdx, blockIdx, block, { editable = true } = {}) {
  const period = (state.sections[secIdx]?.period || 'afternoon').toLowerCase();
  const wrap = document.createElement('div');
  wrap.className = 'divider-block';
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'separator');
  wrap.setAttribute(
    'aria-label',
    block.time ? `Divider at ${block.time}` : 'Section divider'
  );
  wrap.dataset.secIdx = String(secIdx);
  wrap.dataset.blockIdx = String(blockIdx);
  wrap.dataset.period = period;

  const metaRow = document.createElement('div');
  metaRow.className = 'divider-meta-row';

  const timeEl = document.createElement('span');
  timeEl.className = 'divider-time';
  timeEl.textContent = block.time || '';
  metaRow.appendChild(timeEl);

  if (editable) {
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'divider-del-btn';
    delBtn.title = 'Remove divider';
    delBtn.setAttribute('aria-label', 'Remove divider');
    delBtn.textContent = '×';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeDividerBlock(secIdx, blockIdx);
    });
    metaRow.appendChild(delBtn);
  }

  const line = document.createElement('div');
  line.className = 'divider-line';

  wrap.addEventListener('click', (e) => {
    if (e.target.closest('.divider-del-btn')) return;
    focusDivider(secIdx, blockIdx);
  });

  wrap.addEventListener('focusin', () => {
    clearDividerHighlights(wrap);
    wrap.classList.add('is-highlighted');
    onBlockFocus(secIdx, blockIdx);
  });

  wrap.addEventListener('focusout', (e) => {
    if (!wrap.contains(e.relatedTarget)) {
      wrap.classList.remove('is-highlighted');
    }
  });

  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      wrap.classList.remove('is-highlighted');
      wrap.blur();
      return;
    }

    if (editable && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      e.stopPropagation();
      removeDividerBlock(secIdx, blockIdx);
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const prev = findAdjacentBlock(secIdx, blockIdx, -1, { includeDividers: true });
      if (prev) focusAnyBlock(prev.secIdx, prev.blockIdx, 'end', { ensureVisible: true });
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      const next = findAdjacentBlock(secIdx, blockIdx, 1, { includeDividers: true });
      if (next) focusAnyBlock(next.secIdx, next.blockIdx, 0, { ensureVisible: true });
      return;
    }

    if (editable && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const sec = state.sections[secIdx];
      if (!sec) return;
      const nextBlock = sec.blocks[blockIdx + 1];
      if (nextBlock && nextBlock.type !== 'divider') {
        focusBlock(secIdx, blockIdx + 1, 0, { ensureVisible: true });
      } else {
        sec.blocks.splice(blockIdx + 1, 0, { type: 'prose', text: '' });
        renderSections({ secIdx, blockIdx: blockIdx + 1, caretPos: 0 });
        scheduleSave();
      }
    }
  });

  wrap.append(metaRow, line);
  return wrap;
}

// ── Hybrid Block Rendering (Edit Mode & Serif Preview Mode) ─────────────────
function appendTextWithTimestamps(container, text) {
  const parts = String(text || '').split(/(\[\d{2}:\d{2}\])/g);
  for (const part of parts) {
    if (/^\[\d{2}:\d{2}\]$/.test(part)) {
      const pill = document.createElement('span');
      pill.className = 'preview-ts-pill';
      pill.textContent = part.slice(1, -1);
      container.appendChild(pill);
    } else if (part) {
      container.appendChild(document.createTextNode(part));
    }
  }
}

function appendPreviewProseWithBookmarks(container, text, dayBookmarks) {
  const str = String(text || '');
  // Find non-overlapping bookmark ranges inside this prose string
  const ranges = [];
  for (const bm of dayBookmarks) {
    const needle = String(bm.text || '').trim();
    if (!needle) continue;
    const idx = str.indexOf(needle);
    if (idx !== -1) {
      ranges.push({ start: idx, end: idx + needle.length, id: bm.id });
    }
  }
  ranges.sort((a, b) => a.start - b.start);

  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    if (r.start > cursor) {
      appendTextWithTimestamps(container, str.slice(cursor, r.start));
    }
    const mark = document.createElement('mark');
    mark.className = 'bookmark-inline';
    mark.dataset.bookmarkId = r.id;
    appendTextWithTimestamps(mark, str.slice(r.start, r.end));
    container.appendChild(mark);
    cursor = r.end;
  }
  if (cursor < str.length) {
    appendTextWithTimestamps(container, str.slice(cursor));
  }
}

function renderPreviewBlocks(sec, secIdx, stack) {
  const dayBookmarks = getActiveDayBookmarks();

  sec.blocks.forEach((block, blockIdx) => {
    if (block.type === 'divider') {
      stack.appendChild(createDividerEl(secIdx, blockIdx, block, { editable: false }));
      return;
    }

    if (block.type === 'todo') {
      const row = document.createElement('div');
      row.className = `todo-row${block.checked ? ' is-checked' : ''}`;
      row.dataset.secIdx = String(secIdx);
      row.dataset.blockIdx = String(blockIdx);

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'todo-checkbox';
      cb.checked = Boolean(block.checked);
      cb.setAttribute('aria-label', 'Toggle task completion');
      cb.addEventListener('change', () => {
        block.checked = cb.checked;
        row.classList.toggle('is-checked', block.checked);
        scheduleSave();
      });

      const span = document.createElement('span');
      span.className = 'preview-todo-text';
      appendPreviewProseWithBookmarks(span, block.text, dayBookmarks);

      row.append(cb, span);
      stack.appendChild(row);
      return;
    }

    if (block.type === 'quote') {
      const card = document.createElement('div');
      card.className = 'quote-card';
      card.dataset.secIdx = String(secIdx);
      card.dataset.blockIdx = String(blockIdx);
      const p = document.createElement('p');
      p.className = 'preview-quote-text';
      appendPreviewProseWithBookmarks(p, block.text, dayBookmarks);
      card.appendChild(p);
      stack.appendChild(card);
      return;
    }

    const trimmed = String(block.text || '');
    if (!trimmed.trim()) return;
    const p = document.createElement('div');
    p.className = 'preview-prose';
    p.dataset.secIdx = String(secIdx);
    p.dataset.blockIdx = String(blockIdx);
    appendPreviewProseWithBookmarks(p, trimmed, dayBookmarks);
    stack.appendChild(p);
  });
}

function renderSections(focusTarget = null) {
  const prevScroll = el.pageCanvas ? el.pageCanvas.scrollTop : 0;
  el.sectionsContainer.innerHTML = '';

  const isToday = state.activeDate === getJournalDate();
  if (state.sections.length === 0 && !isToday) {
    const note = document.createElement('div');
    note.className = 'empty-day-note';
    note.textContent = 'No entries recorded for this day.';
    el.sectionsContainer.appendChild(note);
  }

  state.sections.forEach((sec, secIdx) => {
    const timeBlock = document.createElement('article');
    const isActive = state.activePeriodHighlight === sec.period;
    timeBlock.className = `time-block${isActive ? ' active' : ''}`;
    timeBlock.dataset.secIdx = String(secIdx);

    // Bookmark left-rail highlight layer (sits directly on the 2px left rail)
    const railLayer = document.createElement('div');
    railLayer.className = 'bookmark-rail-layer';
    timeBlock.appendChild(railLayer);

    const header = document.createElement('div');
    header.className = `section-header-block${isActive ? ' is-selected' : ''}`;
    header.dataset.secIdx = String(secIdx);

    const label = document.createElement('span');
    label.className = 'section-label';
    label.textContent = sec.period;

    const stamp = document.createElement('span');
    stamp.className = 'section-started';
    stamp.textContent = sec.startedAt || '';

    header.append(label, stamp);
    header.addEventListener('click', () => {
      state.activePeriodHighlight = sec.period;
      highlightSelectedSectionHeading();
      renderSidebar();
      if (!state.previewMode) {
        const lastIdx = findLastEditableBlockIdx(sec);
        if (lastIdx !== -1) focusBlock(secIdx, lastIdx, 'end');
      }
    });
    timeBlock.appendChild(header);

    const stack = document.createElement('div');
    stack.className = 'block-stack';

    if (state.previewMode) {
      renderPreviewBlocks(sec, secIdx, stack);
    } else {
      sec.blocks.forEach((block, blockIdx) => {
        if (block.type === 'divider') {
          stack.appendChild(createDividerEl(secIdx, blockIdx, block, { editable: true }));
          return;
        }

        if (block.type === 'todo') {
          const row = document.createElement('div');
          row.className = `todo-row${block.checked ? ' is-checked' : ''}`;
          row.dataset.secIdx = String(secIdx);
          row.dataset.blockIdx = String(blockIdx);

          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.className = 'todo-checkbox';
          cb.checked = Boolean(block.checked);
          cb.setAttribute('aria-label', 'Toggle task completion');
          cb.addEventListener('change', () => {
            block.checked = cb.checked;
            row.classList.toggle('is-checked', block.checked);
            scheduleSave();
          });

          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'todo-input block-field';
          inp.value = block.text;
          inp.placeholder = 'Task item…';
          inp.dataset.secIdx = String(secIdx);
          inp.dataset.blockIdx = String(blockIdx);
          inp.addEventListener('focus', () => onBlockFocus(secIdx, blockIdx));
          inp.addEventListener('input', () => handleFieldInput(secIdx, blockIdx, inp));
          inp.addEventListener('keydown', (e) => handleFieldKeydown(e, secIdx, blockIdx, inp));

          row.append(cb, inp);
          stack.appendChild(row);
          return;
        }

        if (block.type === 'quote') {
          const card = document.createElement('div');
          card.className = 'quote-card';
          card.dataset.secIdx = String(secIdx);
          card.dataset.blockIdx = String(blockIdx);

          const ta = document.createElement('textarea');
          ta.className = 'quote-textarea block-field';
          ta.rows = 1;
          ta.value = block.text;
          ta.placeholder = 'Quote or reflection…';
          ta.dataset.secIdx = String(secIdx);
          ta.dataset.blockIdx = String(blockIdx);
          ta.addEventListener('focus', () => onBlockFocus(secIdx, blockIdx));
          ta.addEventListener('input', () => {
            autoGrow(ta);
            handleFieldInput(secIdx, blockIdx, ta);
          });
          ta.addEventListener('keydown', (e) => handleFieldKeydown(e, secIdx, blockIdx, ta));

          card.appendChild(ta);
          stack.appendChild(card);
          return;
        }

        // Prose block -> wrapper with subtle bookmark tint underlay + auto-growing <textarea>
        const wrap = document.createElement('div');
        wrap.className = 'prose-wrap';
        wrap.dataset.secIdx = String(secIdx);
        wrap.dataset.blockIdx = String(blockIdx);

        const underlay = document.createElement('div');
        underlay.className = 'bookmark-underlay';

        const ta = document.createElement('textarea');
        ta.className = 'prose-textarea block-field';
        ta.rows = 1;
        ta.value = block.text;
        ta.spellcheck = true;
        ta.dataset.secIdx = String(secIdx);
        ta.dataset.blockIdx = String(blockIdx);
        if (blockIdx === 0 && sec.blocks.length === 1) {
          ta.placeholder = `Write your ${sec.period.toLowerCase()} entry… (type / for commands)`;
        }
        ta.addEventListener('focus', () => onBlockFocus(secIdx, blockIdx));
        ta.addEventListener('input', () => {
          autoGrow(ta);
          handleFieldInput(secIdx, blockIdx, ta);
        });
        ta.addEventListener('keydown', (e) => handleFieldKeydown(e, secIdx, blockIdx, ta));

        wrap.append(underlay, ta);
        stack.appendChild(wrap);
      });
    }

    timeBlock.appendChild(stack);
    el.sectionsContainer.appendChild(timeBlock);
  });

  // Synchronously size all textareas and restore scroll so re-renders never jump to top!
  autoGrowAllTextareas({ preserveScroll: false });
  if (el.pageCanvas) el.pageCanvas.scrollTop = prevScroll;

  updateLazyPromptVisibility();
  updateDayNavControls();
  updateWordCount();
  refreshBookmarkDecorations();

  if (focusTarget && !state.previewMode) {
    focusBlock(focusTarget.secIdx, focusTarget.blockIdx, focusTarget.caretPos ?? 'end', {
      ensureVisible: true,
    });
  }
}

function findLastEditableBlockIdx(sec) {
  for (let i = sec.blocks.length - 1; i >= 0; i--) {
    if (sec.blocks[i].type !== 'divider') return i;
  }
  return -1;
}

function onBlockFocus(secIdx, blockIdx) {
  state.focused = { secIdx, blockIdx };
  const period = state.sections[secIdx]?.period;
  if (period && period !== state.activePeriodHighlight) {
    state.activePeriodHighlight = period;
    highlightSelectedSectionHeading();
    renderSidebar();
  }
}

function getBlockFieldEl(secIdx, blockIdx) {
  return el.sectionsContainer.querySelector(
    `.block-field[data-sec-idx="${secIdx}"][data-block-idx="${blockIdx}"]`
  );
}

function focusBlock(secIdx, blockIdx, caretPos = 'end', { ensureVisible = false } = {}) {
  const field = getBlockFieldEl(secIdx, blockIdx);
  if (!field) return;
  field.focus({ preventScroll: true });
  const len = field.value.length;
  const pos = caretPos === 'end' ? len : Math.max(0, Math.min(caretPos, len));
  field.setSelectionRange(pos, pos);
  if (field.tagName === 'TEXTAREA') autoGrow(field, { preserveScroll: true });
  state.focused = { secIdx, blockIdx };
  if (ensureVisible) ensureCaretVisible(field);
}

function ensureSectionTimestamp(secIdx) {
  const sec = state.sections[secIdx];
  if (!sec || sec.startedAt) return;
  sec.startedAt = formatTimeHHMM();
  const stampEl = el.sectionsContainer.querySelector(
    `.time-block[data-sec-idx="${secIdx}"] .section-started`
  );
  if (stampEl) stampEl.textContent = sec.startedAt;
}

// ── Lazy Section Start ──────────────────────────────────────────────────────
function ensureCurrentPeriodSection() {
  const period = getPeriodForTime();
  let secIdx = state.sections.findIndex((s) => s.period === period);
  if (secIdx === -1) {
    const order = new Map(PERIODS.map((p, i) => [p, i]));
    state.sections.push({
      period,
      startedAt: null,
      blocks: [{ type: 'prose', text: '' }],
    });
    state.sections.sort((a, b) => order.get(a.period) - order.get(b.period));
    secIdx = state.sections.findIndex((s) => s.period === period);
  }
  state.activePeriodHighlight = period;
  const blockIdx = Math.max(0, findLastEditableBlockIdx(state.sections[secIdx]));
  renderSections({ secIdx, blockIdx, caretPos: 'end' });
  return { secIdx, blockIdx };
}

function getOrCreateTargetBlock() {
  if (state.previewMode) togglePreviewMode(false);
  let target = state.focused;
  if (
    !target ||
    !state.sections[target.secIdx] ||
    !state.sections[target.secIdx].blocks[target.blockIdx] ||
    state.sections[target.secIdx].blocks[target.blockIdx].type === 'divider'
  ) {
    if (state.activeDate === getJournalDate()) {
      target = ensureCurrentPeriodSection();
    } else if (state.sections.length > 0) {
      const lastSec = state.sections.length - 1;
      const idx = findLastEditableBlockIdx(state.sections[lastSec]);
      if (idx === -1) return null;
      target = { secIdx: lastSec, blockIdx: idx };
    } else {
      return null;
    }
  }
  return target;
}

// ── Field Input & Keyboard Handling ─────────────────────────────────────────
let bookmarkDecorTimer = null;
function scheduleBookmarkDecorRefresh() {
  if (getActiveDayBookmarks().length === 0) return;
  if (bookmarkDecorTimer) clearTimeout(bookmarkDecorTimer);
  bookmarkDecorTimer = setTimeout(() => {
    refreshBookmarkDecorations();
  }, 90);
}

function handleFieldInput(secIdx, blockIdx, field) {
  const sec = state.sections[secIdx];
  const block = sec?.blocks[blockIdx];
  if (!sec || !block) return;

  let val = field.value;

  if (!sec.startedAt && val.trim().length > 0) {
    ensureSectionTimestamp(secIdx);
  }

  const caret = field.selectionStart ?? val.length;

  // Auto-convert "- [ ] ", "[] ", or "> " on the current line inside prose
  if (block.type === 'prose') {
    const lineStart = val.lastIndexOf('\n', caret - 1) + 1;
    const lineEndIdx = val.indexOf('\n', caret);
    const lineEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
    const curLine = val.slice(lineStart, lineEnd);

    const todoPrefix = curLine.match(/^(?:- \[\s?\]|\[\s?\])\s(.*)$/);
    if (todoPrefix) {
      splitProseAroundConvertedLine(secIdx, blockIdx, val, lineStart, lineEnd, {
        type: 'todo',
        checked: false,
        text: todoPrefix[1],
      });
      return;
    }

    const quotePrefix = curLine.match(/^>\s(.*)$/);
    if (quotePrefix) {
      splitProseAroundConvertedLine(secIdx, blockIdx, val, lineStart, lineEnd, {
        type: 'quote',
        text: quotePrefix[1],
      });
      return;
    }
  }

  // Instant :shortcode: expansion when closing colon is typed
  const beforeCaret = val.slice(0, caret);
  const closedShortcode = beforeCaret.match(/(^|\s):([a-z0-9_]+):$/i);
  if (closedShortcode) {
    const code = closedShortcode[2].toLowerCase();
    const glyph = EXACT_EMOJI_MAP.get(code);
    if (glyph) {
      const startIdx = caret - code.length - 2;
      val = val.slice(0, startIdx) + glyph + val.slice(caret);
      block.text = val;
      field.value = val;
      const nextPos = startIdx + glyph.length;
      field.setSelectionRange(nextPos, nextPos);
      if (field.tagName === 'TEXTAREA') autoGrow(field, { preserveScroll: true });
      closeEmojiPopover();
      scheduleSave();
      return;
    }
  }

  block.text = val;
  checkEmojiTrigger(secIdx, blockIdx, field);
  checkSlashTrigger(secIdx, blockIdx, field);
  ensureCaretVisible(field);
  scheduleBookmarkDecorRefresh();
  scheduleSave();
}

function splitProseAroundConvertedLine(secIdx, blockIdx, fullVal, lineStart, lineEnd, newBlock) {
  const sec = state.sections[secIdx];
  const before = lineStart > 0 ? fullVal.slice(0, lineStart - 1) : '';
  const after = lineEnd < fullVal.length ? fullVal.slice(lineEnd + 1) : '';

  const replacement = [];
  if (before !== '') replacement.push({ type: 'prose', text: before });
  const insertedOffset = replacement.length;
  replacement.push(newBlock);
  if (after !== '') replacement.push({ type: 'prose', text: after });

  sec.blocks.splice(blockIdx, 1, ...replacement);
  renderSections({ secIdx, blockIdx: blockIdx + insertedOffset, caretPos: 0 });
  scheduleSave();
}

function insertDividerAt(secIdx, blockIdx, caret) {
  const sec = state.sections[secIdx];
  const block = sec?.blocks[blockIdx];
  if (!sec || !block) return;

  ensureSectionTimestamp(secIdx);
  const stamp = formatTimeHHMM();
  const dividerBlock = { type: 'divider', time: stamp };

  if (block.type === 'prose') {
    const before = block.text.slice(0, caret).replace(/\n+$/, '');
    const after = block.text.slice(caret).replace(/^\n+/, '');
    const replacement = [];
    if (before) replacement.push({ type: 'prose', text: before });
    replacement.push(dividerBlock);
    const nextOffset = replacement.length;
    replacement.push({ type: 'prose', text: after });
    sec.blocks.splice(blockIdx, 1, ...replacement);
    renderSections({ secIdx, blockIdx: blockIdx + nextOffset, caretPos: 0 });
  } else {
    sec.blocks.splice(blockIdx + 1, 0, dividerBlock, { type: 'prose', text: '' });
    renderSections({ secIdx, blockIdx: blockIdx + 2, caretPos: 0 });
  }
  syncSidebarActivePeriod();
  scheduleSave();
}

function findAdjacentBlock(secIdx, blockIdx, dir, { includeDividers = true } = {}) {
  let s = secIdx;
  let b = blockIdx + dir;
  while (s >= 0 && s < state.sections.length) {
    const blocks = state.sections[s].blocks;
    while (b >= 0 && b < blocks.length) {
      if (includeDividers || blocks[b].type !== 'divider') {
        return { secIdx: s, blockIdx: b };
      }
      b += dir;
    }
    s += dir;
    if (s >= 0 && s < state.sections.length) {
      b = dir > 0 ? 0 : state.sections[s].blocks.length - 1;
    }
  }
  return null;
}

function findAdjacentEditableBlock(secIdx, blockIdx, dir) {
  return findAdjacentBlock(secIdx, blockIdx, dir, { includeDividers: false });
}

function focusAnyBlock(secIdx, blockIdx, caretPos = 'end', opts = {}) {
  const block = state.sections[secIdx]?.blocks?.[blockIdx];
  if (!block) return;
  if (block.type === 'divider') {
    focusDivider(secIdx, blockIdx, opts);
  } else {
    focusBlock(secIdx, blockIdx, caretPos, opts);
  }
}

function handleFieldKeydown(e, secIdx, blockIdx, field) {
  // Slash popover navigation
  if (state.slashMenu.open) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.slashMenu.selectedIdx = (state.slashMenu.selectedIdx + 1) % state.slashMenu.items.length;
      renderSlashPopover();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.slashMenu.selectedIdx =
        (state.slashMenu.selectedIdx - 1 + state.slashMenu.items.length) % state.slashMenu.items.length;
      renderSlashPopover();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applySelectedSlashCommand();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSlashPopover();
      return;
    }
  }

  // Emoji popover navigation
  if (state.emojiMenu.open) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.emojiMenu.selectedIdx = (state.emojiMenu.selectedIdx + 1) % state.emojiMenu.items.length;
      renderEmojiPopover();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.emojiMenu.selectedIdx =
        (state.emojiMenu.selectedIdx - 1 + state.emojiMenu.items.length) % state.emojiMenu.items.length;
      renderEmojiPopover();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applySelectedEmoji();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeEmojiPopover();
      return;
    }
  }

  const sec = state.sections[secIdx];
  const block = sec.blocks[blockIdx];
  const caret = field.selectionStart ?? 0;
  const selEnd = field.selectionEnd ?? caret;

  // Ctrl+Enter toggles todo state
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    if (block.type === 'todo') {
      block.checked = !block.checked;
      renderSections({ secIdx, blockIdx, caretPos: caret });
      scheduleSave();
    } else {
      toggleCheckboxOnFocusedLine();
    }
    return;
  }

  // Prose block: typing `---` + Enter converts to a timestamped divider; Backspace at 0 removes preceding divider
  if (block.type === 'prose') {
    if (e.key === 'Enter' && !e.shiftKey) {
      const val = field.value;
      const lineStart = val.lastIndexOf('\n', caret - 1) + 1;
      const lineEndIdx = val.indexOf('\n', caret);
      const lineEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const curLine = val.slice(lineStart, lineEnd).trim();
      if (/^---+$/.test(curLine)) {
        e.preventDefault();
        // Strip the `---` line and replace with a first-class timestamped divider
        const before = lineStart > 0 ? val.slice(0, lineStart - 1) : '';
        const after = lineEnd < val.length ? val.slice(lineEnd + 1) : '';
        const replacement = [];
        if (before) replacement.push({ type: 'prose', text: before });
        replacement.push({ type: 'divider', time: formatTimeHHMM() });
        const nextOffset = replacement.length;
        replacement.push({ type: 'prose', text: after });
        ensureSectionTimestamp(secIdx);
        sec.blocks.splice(blockIdx, 1, ...replacement);
        renderSections({ secIdx, blockIdx: blockIdx + nextOffset, caretPos: 0 });
        syncSidebarActivePeriod();
        scheduleSave();
        return;
      }
    }

    if (e.key === 'Backspace' && caret === 0 && selEnd === 0 && blockIdx > 0) {
      if (sec.blocks[blockIdx - 1]?.type === 'divider') {
        e.preventDefault();
        focusDivider(secIdx, blockIdx - 1, { ensureVisible: true });
        return;
      }
    }
  }

  // Todo block: Enter adds next todo or exits empty todo to prose; Backspace at 0 converts to prose
  if (block.type === 'todo') {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (block.text.trim() === '') {
        block.type = 'prose';
        delete block.checked;
        normalizeSectionBlocks(sec);
        const newIdx = Math.min(blockIdx, sec.blocks.length - 1);
        renderSections({ secIdx, blockIdx: newIdx, caretPos: 'end' });
        scheduleSave();
        return;
      }
      const before = block.text.slice(0, caret);
      const after = block.text.slice(selEnd);
      block.text = before;
      sec.blocks.splice(blockIdx + 1, 0, { type: 'todo', checked: false, text: after });
      renderSections({ secIdx, blockIdx: blockIdx + 1, caretPos: 0 });
      scheduleSave();
      return;
    }

    if (e.key === 'Backspace' && caret === 0 && selEnd === 0) {
      e.preventDefault();
      block.type = 'prose';
      delete block.checked;
      normalizeSectionBlocks(sec);
      const newIdx = Math.min(blockIdx, sec.blocks.length - 1);
      renderSections({ secIdx, blockIdx: newIdx, caretPos: 0 });
      scheduleSave();
      return;
    }
  }

  // Quote card: Enter on empty end exits card into prose below; Backspace at 0 on empty converts to prose
  if (block.type === 'quote') {
    if (e.key === 'Enter' && !e.shiftKey) {
      const atEnd = caret === block.text.length && selEnd === block.text.length;
      if (atEnd && (block.text.trim() === '' || block.text.endsWith('\n'))) {
        e.preventDefault();
        block.text = block.text.replace(/\n$/, '');
        if (block.text.trim() === '') {
          block.type = 'prose';
          normalizeSectionBlocks(sec);
          renderSections({ secIdx, blockIdx: Math.min(blockIdx, sec.blocks.length - 1), caretPos: 0 });
        } else {
          sec.blocks.splice(blockIdx + 1, 0, { type: 'prose', text: '' });
          normalizeSectionBlocks(sec);
          renderSections({ secIdx, blockIdx: blockIdx + 1, caretPos: 0 });
        }
        scheduleSave();
        return;
      }
    }

    if (e.key === 'Backspace' && caret === 0 && selEnd === 0 && block.text === '') {
      e.preventDefault();
      block.type = 'prose';
      normalizeSectionBlocks(sec);
      renderSections({ secIdx, blockIdx: Math.min(blockIdx, sec.blocks.length - 1), caretPos: 'end' });
      scheduleSave();
      return;
    }
  }

  // Seamless ArrowUp / ArrowDown across adjacent blocks (including highlightable dividers)
  if (e.key === 'ArrowUp' && !e.shiftKey) {
    const isFirstLine = !field.value.slice(0, caret).includes('\n');
    if (isFirstLine) {
      const prev = findAdjacentBlock(secIdx, blockIdx, -1, { includeDividers: true });
      if (prev) {
        e.preventDefault();
        focusAnyBlock(prev.secIdx, prev.blockIdx, 'end', { ensureVisible: true });
      }
    }
  } else if (e.key === 'ArrowDown' && !e.shiftKey) {
    const isLastLine = !field.value.slice(caret).includes('\n');
    if (isLastLine) {
      const next = findAdjacentBlock(secIdx, blockIdx, 1, { includeDividers: true });
      if (next) {
        e.preventDefault();
        focusAnyBlock(next.secIdx, next.blockIdx, 0, { ensureVisible: true });
      }
    }
  }
}

// ── Toolbar / Shortcut Actions ──────────────────────────────────────────────
function insertTimestampAtCaret() {
  const target = getOrCreateTargetBlock();
  if (!target) return;

  const { secIdx, blockIdx } = target;
  const sec = state.sections[secIdx];
  const block = sec.blocks[blockIdx];
  const field = getBlockFieldEl(secIdx, blockIdx);
  if (!field) return;

  ensureSectionTimestamp(secIdx);
  const caret = document.activeElement === field ? field.selectionStart : block.text.length;
  const selEnd = document.activeElement === field ? field.selectionEnd : caret;
  const before = block.text.slice(0, caret);
  const after = block.text.slice(selEnd);
  const needsSpace = before.length > 0 && !/[\s\n]$/.test(before);
  const stamp = `${needsSpace ? ' ' : ''}[${formatTimeHHMM()}]`;

  if (block.type === 'todo') {
    block.text = before + stamp;
    sec.blocks.splice(blockIdx + 1, 0, { type: 'prose', text: after });
    normalizeSectionBlocks(sec);
    renderSections({ secIdx, blockIdx: blockIdx + 1, caretPos: 0 });
  } else {
    const insertion = `${stamp}\n`;
    block.text = before + insertion + after;
    const nextPos = before.length + insertion.length;
    field.value = block.text;
    if (field.tagName === 'TEXTAREA') autoGrow(field, { preserveScroll: true });
    field.focus({ preventScroll: true });
    field.setSelectionRange(nextPos, nextPos);
    ensureCaretVisible(field);
  }
  scheduleSave();
}

function toggleCheckboxOnFocusedLine() {
  const target = getOrCreateTargetBlock();
  if (!target) return;
  const { secIdx, blockIdx } = target;
  const sec = state.sections[secIdx];
  const block = sec.blocks[blockIdx];
  const field = getBlockFieldEl(secIdx, blockIdx);

  if (block.type === 'todo') {
    block.type = 'prose';
    delete block.checked;
    normalizeSectionBlocks(sec);
    renderSections({ secIdx, blockIdx: Math.min(blockIdx, sec.blocks.length - 1), caretPos: 'end' });
    scheduleSave();
    return;
  }

  ensureSectionTimestamp(secIdx);
  const caret = field ? field.selectionStart : block.text.length;
  const lineStart = block.text.lastIndexOf('\n', caret - 1) + 1;
  const lineEndIdx = block.text.indexOf('\n', caret);
  const lineEnd = lineEndIdx === -1 ? block.text.length : lineEndIdx;
  const curLine = block.text.slice(lineStart, lineEnd);

  splitProseAroundConvertedLine(secIdx, blockIdx, block.text, lineStart, lineEnd, {
    type: 'todo',
    checked: false,
    text: curLine,
  });
}

// ── Popover Positioning Near Active Caret ───────────────────────────────────
function positionPopoverNearCaret(popoverEl, field, popWidth) {
  const caretRect = getCaretViewportRect(field);
  const frameRect = el.frame.getBoundingClientRect();
  const minLeft = frameRect.left + 8;
  const maxLeft = frameRect.right - popWidth - 8;
  const left = Math.min(maxLeft, Math.max(minLeft, caretRect.left));

  const spaceBelow = frameRect.bottom - 44 - caretRect.bottom;
  const top =
    spaceBelow >= 170
      ? caretRect.bottom + 6
      : Math.max(frameRect.top + 52, caretRect.top - 180);

  popoverEl.style.left = `${left}px`;
  popoverEl.style.top = `${top}px`;
}

// ── :emoji: Autocomplete Popover ────────────────────────────────────────────
function checkEmojiTrigger(secIdx, blockIdx, field) {
  const caret = field.selectionStart ?? 0;
  const before = field.value.slice(0, caret);
  const match = before.match(/(?:^|\s):([a-z0-9_]{1,20})$/i);

  if (!match) {
    closeEmojiPopover();
    return;
  }

  const query = match[1];
  const items = searchEmojis(query, 6);
  if (items.length === 0) {
    closeEmojiPopover();
    return;
  }

  const colonIndex = caret - query.length - 1;
  state.emojiMenu = {
    open: true,
    items,
    selectedIdx: 0,
    secIdx,
    blockIdx,
    colonIndex,
    query,
  };

  renderEmojiPopover();
  positionPopoverNearCaret(el.emojiPopover, field, 214);
}

function renderEmojiPopover() {
  const { items, selectedIdx } = state.emojiMenu;
  el.emojiPopover.innerHTML = '';
  items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `emoji-option${idx === selectedIdx ? ' selected' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === selectedIdx));

    const code = document.createElement('span');
    code.className = 'emoji-code';
    code.textContent = `:${item.code}:`;

    const glyph = document.createElement('span');
    glyph.className = 'emoji-glyph';
    glyph.textContent = item.glyph;

    btn.append(code, glyph);
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      state.emojiMenu.selectedIdx = idx;
      applySelectedEmoji();
    });
    el.emojiPopover.appendChild(btn);
  });
  el.emojiPopover.hidden = false;
}

function applySelectedEmoji() {
  const { items, selectedIdx, secIdx, blockIdx, colonIndex, query } = state.emojiMenu;
  const chosen = items[selectedIdx];
  if (!chosen) return closeEmojiPopover();

  const block = state.sections[secIdx]?.blocks[blockIdx];
  const field = getBlockFieldEl(secIdx, blockIdx);
  if (!block || !field) return closeEmojiPopover();

  // Always derive exact live `:query` bounds from field.value so `:y` is cleanly replaced (never duplicated)
  const val = field.value;
  const caret = field.selectionStart ?? val.length;
  const beforeCaret = val.slice(0, caret);
  const liveMatch = beforeCaret.match(/(?:^|\s)(:[a-z0-9_]*:?)$/i);

  let startIdx = colonIndex;
  let endIdx = colonIndex + 1 + query.length;
  if (liveMatch) {
    startIdx = caret - liveMatch[1].length;
    endIdx = caret;
  } else if (val.charAt(colonIndex) !== ':') {
    startIdx = caret;
    endIdx = caret;
  }

  // Also consume an immediately trailing colon if user typed one
  if (val.charAt(endIdx) === ':') endIdx += 1;

  const after = val.slice(endIdx);
  const trailingSpace = after.startsWith(' ') ? '' : ' ';
  const insertion = chosen.glyph + trailingSpace;
  const updated = val.slice(0, startIdx) + insertion + after;
  const nextCaret = startIdx + insertion.length;

  block.text = updated;
  field.value = updated;
  closeEmojiPopover();
  focusBlock(secIdx, blockIdx, nextCaret, { ensureVisible: true });
  scheduleBookmarkDecorRefresh();
  scheduleSave();
}

function closeEmojiPopover() {
  state.emojiMenu.open = false;
  el.emojiPopover.hidden = true;
}

// ── /prompt Picker (Static 60-prompt bank, Fisher-Yates shuffle) ────────────
function openPromptPicker({ secIdx, blockIdx, caret }) {
  const prompts = shufflePrompts();
  state.promptPicker = {
    open: true,
    prompts,
    index: 0,
    secIdx,
    blockIdx,
    caret,
  };
  renderPromptPicker();
  el.promptPicker.hidden = false;
  el.promptPickerBox.focus();
}

function renderPromptPicker() {
  const { prompts, index } = state.promptPicker;
  if (!prompts.length) return;
  const prompt = prompts[index];
  el.promptPickerText.textContent = prompt;
  el.promptPickerText.classList.toggle('is-quote', isQuotePrompt(prompt));
  el.promptPickerIndex.textContent = `${index + 1} / ${prompts.length}`;
}

function stepPromptPicker(delta) {
  const { prompts, index } = state.promptPicker;
  if (!prompts.length) return;
  const len = prompts.length;
  state.promptPicker.index = (index + delta + len) % len;
  renderPromptPicker();
}

function confirmPromptPicker() {
  const { prompts, index, secIdx, blockIdx, caret } = state.promptPicker;
  const chosen = prompts[index];
  closePromptPickerState();
  if (!chosen) return;

  const sec = state.sections[secIdx];
  const block = sec?.blocks[blockIdx];
  if (!sec || !block) return;

  ensureSectionTimestamp(secIdx);
  const before = block.text.slice(0, caret).trimEnd();
  const after = block.text.slice(caret).trimStart();

  const replacement = [];
  if (before) {
    replacement.push({
      type: block.type === 'todo' ? 'todo' : 'prose',
      checked: false,
      text: before,
    });
  }
  replacement.push({ type: 'quote', text: chosen });
  const writeIdxOffset = replacement.length;
  replacement.push({ type: 'prose', text: after });

  sec.blocks.splice(blockIdx, 1, ...replacement);
  renderSections({ secIdx, blockIdx: blockIdx + writeIdxOffset, caretPos: 0 });
  scheduleSave();
}

function cancelPromptPicker() {
  const { secIdx, blockIdx, caret } = state.promptPicker;
  closePromptPickerState();
  focusBlock(secIdx, blockIdx, caret);
}

function closePromptPickerState() {
  state.promptPicker.open = false;
  el.promptPicker.hidden = true;
}

// ── /carry Unfinished Todos from Previous Day ───────────────────────────────
async function runCarryCommand({ secIdx, blockIdx }) {
  try {
    const data = await apiFetch(
      `/api/journal/carry-candidates?before=${encodeURIComponent(state.activeDate)}`
    );
    const todos = data.todos || [];
    if (todos.length === 0) {
      showToast('No unfinished tasks to carry over');
      return;
    }

    const sec = state.sections[secIdx];
    if (!sec) return;
    ensureSectionTimestamp(secIdx);

    const existingTexts = new Set(
      sec.blocks.filter((b) => b.type === 'todo').map((b) => b.text.trim().toLowerCase())
    );
    const toInsert = todos
      .filter((t) => !existingTexts.has(t.text.trim().toLowerCase()))
      .map((t) => ({ type: 'todo', checked: false, text: t.text }));

    if (toInsert.length === 0) {
      showToast('All unfinished tasks already carried');
      return;
    }

    const insertAt = blockIdx + 1;
    sec.blocks.splice(insertAt, 0, ...toInsert);
    normalizeSectionBlocks(sec);
    renderSections({ secIdx, blockIdx: insertAt, caretPos: 'end' });
    scheduleSave();
    const dayLabel = data.sourceDayNumber ? `DAY ${data.sourceDayNumber}` : data.sourceDate;
    showToast(`Carried ${toInsert.length} task${toInsert.length > 1 ? 's' : ''} from ${dayLabel}`);
  } catch (err) {
    console.error(err);
    showToast('Could not carry tasks');
  }
}

// ── / Slash Command Registry ────────────────────────────────────────────────
const SLASH_COMMANDS = [
  {
    name: 'prompt',
    aliases: ['ask', 'question', 'reflect', 'idea'],
    desc: 'Shuffled journal prompt',
    run: ({ secIdx, blockIdx, caret }) => openPromptPicker({ secIdx, blockIdx, caret }),
  },
  {
    name: 'time',
    aliases: ['now', 'ts', 'timestamp'],
    desc: 'Insert [HH:MM] + newline',
    run: ({ secIdx, blockIdx, caret }) => {
      const sec = state.sections[secIdx];
      const block = sec.blocks[blockIdx];
      const field = getBlockFieldEl(secIdx, blockIdx);
      if (!block || !field) return;
      ensureSectionTimestamp(secIdx);
      const before = block.text.slice(0, caret);
      const after = block.text.slice(caret);
      const needsSpace = before.length > 0 && !/[\s\n]$/.test(before);
      const insertion = `${needsSpace ? ' ' : ''}[${formatTimeHHMM()}]\n`;
      if (block.type === 'todo') {
        block.text = before + insertion.trimEnd();
        sec.blocks.splice(blockIdx + 1, 0, { type: 'prose', text: after });
        renderSections({ secIdx, blockIdx: blockIdx + 1, caretPos: 0 });
      } else {
        block.text = before + insertion + after;
        const nextPos = before.length + insertion.length;
        field.value = block.text;
        if (field.tagName === 'TEXTAREA') autoGrow(field, { preserveScroll: true });
        field.focus({ preventScroll: true });
        field.setSelectionRange(nextPos, nextPos);
        ensureCaretVisible(field);
      }
      scheduleSave();
    },
  },
  {
    name: 'divider',
    aliases: ['hr', 'rule', 'line', 'split'],
    desc: 'Timestamped horizontal divider',
    run: ({ secIdx, blockIdx, caret }) => insertDividerAt(secIdx, blockIdx, caret),
  },
  {
    name: 'todo',
    aliases: ['check', 'task', 'box', 'list'],
    desc: 'Add / toggle checkbox',
    run: () => toggleCheckboxOnFocusedLine(),
  },
  {
    name: 'carry',
    aliases: ['rollover', 'unfinished', 'yesterday'],
    desc: 'Carry unfinished todos',
    run: ({ secIdx, blockIdx }) => runCarryCommand({ secIdx, blockIdx }),
  },
  {
    name: 'quote',
    aliases: ['blockquote', 'callout'],
    desc: 'Insert tinted quote card',
    run: ({ secIdx, blockIdx, caret }) => {
      const sec = state.sections[secIdx];
      const block = sec.blocks[blockIdx];
      ensureSectionTimestamp(secIdx);
      if (block.type === 'quote') {
        block.type = 'prose';
        normalizeSectionBlocks(sec);
        renderSections({ secIdx, blockIdx: Math.min(blockIdx, sec.blocks.length - 1), caretPos: caret });
      } else {
        const lineStart = block.text.lastIndexOf('\n', caret - 1) + 1;
        const lineEndIdx = block.text.indexOf('\n', caret);
        const lineEnd = lineEndIdx === -1 ? block.text.length : lineEndIdx;
        const curLine = block.text.slice(lineStart, lineEnd);
        splitProseAroundConvertedLine(secIdx, blockIdx, block.text, lineStart, lineEnd, {
          type: 'quote',
          text: curLine,
        });
      }
      scheduleSave();
    },
  },
  {
    name: 'done',
    aliases: ['complete', 'tick'],
    desc: 'Check / uncheck task',
    run: ({ secIdx, blockIdx, caret }) => {
      const sec = state.sections[secIdx];
      const block = sec.blocks[blockIdx];
      if (block.type === 'todo') {
        block.checked = !block.checked;
        renderSections({ secIdx, blockIdx, caretPos: caret });
        scheduleSave();
      } else {
        const lineStart = block.text.lastIndexOf('\n', caret - 1) + 1;
        const lineEndIdx = block.text.indexOf('\n', caret);
        const lineEnd = lineEndIdx === -1 ? block.text.length : lineEndIdx;
        const curLine = block.text.slice(lineStart, lineEnd);
        splitProseAroundConvertedLine(secIdx, blockIdx, block.text, lineStart, lineEnd, {
          type: 'todo',
          checked: true,
          text: curLine,
        });
      }
    },
  },
  {
    name: 'preview',
    aliases: ['read', 'serif'],
    desc: 'Toggle serif preview',
    run: () => togglePreviewMode(),
  },
  {
    name: 'ratio',
    aliases: ['aspect', 'size', '5:8', '3:4'],
    desc: 'Cycle 9:16 / 5:8 / 3:4',
    run: () => cycleAspectRatio(),
  },
  {
    name: 'font',
    aliases: ['type', 'serif', 'sans', 'mono'],
    desc: 'Cycle Serif / Sans / Mono',
    run: () => cycleFontMode(),
  },
  {
    name: 'emoji',
    aliases: ['shrug', 'sigh', 'yay'],
    desc: 'Search :emoji:',
    run: ({ secIdx, blockIdx, caret }) => {
      const block = state.sections[secIdx].blocks[blockIdx];
      const field = getBlockFieldEl(secIdx, blockIdx);
      if (!field) return;
      block.text = block.text.slice(0, caret) + ':' + block.text.slice(caret);
      field.value = block.text;
      focusBlock(secIdx, blockIdx, caret + 1);
      state.emojiMenu = {
        open: true,
        items: searchEmojis('', 6),
        selectedIdx: 0,
        secIdx,
        blockIdx,
        colonIndex: caret,
        query: '',
      };
      renderEmojiPopover();
      positionPopoverNearCaret(el.emojiPopover, field, 214);
    },
  },
  {
    name: 'jump',
    aliases: ['find', 'goto', 'search'],
    desc: 'Quick jump (Ctrl+K)',
    run: () => openJumpPalette(),
  },
  {
    name: 'next',
    aliases: ['nextday'],
    desc: 'Next day',
    run: () => navigateDay(1),
  },
  {
    name: 'prev',
    aliases: ['prevday', 'back'],
    desc: 'Previous day',
    run: () => navigateDay(-1),
  },
  {
    name: 'sidebar',
    aliases: ['drawer', 'archive', 'menu'],
    desc: 'Toggle sidebar',
    run: () => toggleSidebar(),
  },
  {
    name: 'today',
    aliases: ['home'],
    desc: 'Jump to today',
    run: () => loadDay(getJournalDate(), { scrollToBottom: true }),
  },
  {
    name: 'newday0',
    aliases: ['day0', 'newepoch'],
    desc: 'Start a new Day 0 draft',
    run: () => startNewDay0Draft(),
  },
  {
    name: 'theme',
    aliases: ['dark', 'light', 'paper'],
    desc: 'Toggle dark / light',
    run: () => toggleTheme(),
  },
  {
    name: 'help',
    aliases: ['shortcuts', 'commands'],
    desc: 'Show shortcuts',
    run: () => {
      el.helpModal.hidden = false;
    },
  },
];

function searchSlashCommands(query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return SLASH_COMMANDS.slice(0, 8);
  return SLASH_COMMANDS.filter(
    (c) =>
      c.name.startsWith(q) ||
      c.aliases.some((a) => a.startsWith(q)) ||
      c.desc.toLowerCase().includes(q)
  ).slice(0, 8);
}

function checkSlashTrigger(secIdx, blockIdx, field) {
  const caret = field.selectionStart ?? 0;
  const before = field.value.slice(0, caret);
  const match = before.match(/(?:^|\s)\/([a-z0-9]{0,16})$/i);

  if (!match) {
    closeSlashPopover();
    return;
  }

  const query = match[1];
  const items = searchSlashCommands(query);
  if (items.length === 0) {
    closeSlashPopover();
    return;
  }

  closeEmojiPopover();
  const slashIndex = caret - query.length - 1;
  state.slashMenu = {
    open: true,
    items,
    selectedIdx: 0,
    secIdx,
    blockIdx,
    slashIndex,
    query,
  };

  renderSlashPopover();
  positionPopoverNearCaret(el.slashPopover, field, 244);
}

function renderSlashPopover() {
  const { items, selectedIdx } = state.slashMenu;
  el.slashPopover.innerHTML = '';
  items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `slash-option${idx === selectedIdx ? ' selected' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === selectedIdx));

    const cmd = document.createElement('span');
    cmd.className = 'slash-cmd';
    cmd.textContent = `/${item.name}`;

    const desc = document.createElement('span');
    desc.className = 'slash-desc';
    desc.textContent = item.desc;

    btn.append(cmd, desc);
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      state.slashMenu.selectedIdx = idx;
      applySelectedSlashCommand();
    });
    el.slashPopover.appendChild(btn);
  });
  el.slashPopover.hidden = false;
}

function applySelectedSlashCommand() {
  const { items, selectedIdx, secIdx, blockIdx, slashIndex, query } = state.slashMenu;
  const chosen = items[selectedIdx];
  if (!chosen) return closeSlashPopover();

  const block = state.sections[secIdx]?.blocks[blockIdx];
  const field = getBlockFieldEl(secIdx, blockIdx);
  if (!block || !field) return closeSlashPopover();

  const val = field.value;
  const caret = field.selectionStart ?? val.length;
  const liveMatch = val.slice(0, caret).match(/(?:^|\s)(\/[a-z0-9]{0,16})$/i);

  let startIdx = slashIndex;
  let endIdx = slashIndex + 1 + query.length;
  if (liveMatch) {
    startIdx = caret - liveMatch[1].length;
    endIdx = caret;
  }

  block.text = val.slice(0, startIdx) + val.slice(endIdx);
  field.value = block.text;
  if (field.tagName === 'TEXTAREA') autoGrow(field, { preserveScroll: true });
  closeSlashPopover();
  focusBlock(secIdx, blockIdx, startIdx);

  chosen.run({ secIdx, blockIdx, caret: startIdx });
}

function closeSlashPopover() {
  state.slashMenu.open = false;
  el.slashPopover.hidden = true;
}

// ── Preview Mode Toggle (Alt+P) ─────────────────────────────────────────────
function togglePreviewMode(forceVal = null) {
  state.previewMode = forceVal !== null ? Boolean(forceVal) : !state.previewMode;
  el.btnPreview?.classList.toggle('active', state.previewMode);
  el.btnPreview?.setAttribute('aria-pressed', String(state.previewMode));
  if (el.btnPreview) el.btnPreview.textContent = state.previewMode ? 'editing' : 'preview';
  closeEmojiPopover();
  closeSlashPopover();
  renderSections();
}

// ── Ctrl+K Quick Jump Palette ───────────────────────────────────────────────
let jumpSearchTimer = null;

function openJumpPalette() {
  state.jumpPalette.open = true;
  state.jumpPalette.selectedIdx = 0;
  el.jumpModal.hidden = false;
  el.jumpInput.value = '';
  el.jumpInput.focus();
  refreshJumpResults('');
}

function closeJumpPalette() {
  state.jumpPalette.open = false;
  el.jumpModal.hidden = true;
}

async function refreshJumpResults(query) {
  const q = query.trim();
  const items = [];

  if (!q) {
    const today = getJournalDate();
    items.push({
      kind: 'day',
      date: today,
      title: `TODAY · ${getDayLabel(today)}`,
      sub: formatEditorialDate(today).dayMonth + ' ' + formatEditorialDate(today).dow,
      tag: 'day',
    });
    for (const d of state.days.slice(0, 6)) {
      if (d.date === today) continue;
      const fmt = formatEditorialDate(d.date);
      items.push({
        kind: 'day',
        date: d.date,
        title: `${getDayLabel(d.date)} · ${fmt.dayMonth} ${fmt.dow}`,
        sub: d.preview || d.periods.join(', '),
        tag: 'day',
      });
    }
    for (const bm of state.bookmarks.slice(0, 5)) {
      const fmt = formatEditorialDate(bm.date);
      items.push({
        kind: 'bookmark',
        bookmark: bm,
        date: bm.date,
        period: bm.period,
        title: `★ ${bm.text.slice(0, 56)}`,
        sub: `${getDayLabel(bm.date)} · ${fmt.dayMonth}${bm.period ? ` · ${bm.period}` : ''}`,
        tag: '★',
      });
    }
  } else {
    const ql = q.toLowerCase();
    for (const bm of state.bookmarks) {
      if (bm.text.toLowerCase().includes(ql) || bm.date.includes(ql)) {
        const fmt = formatEditorialDate(bm.date);
        items.push({
          kind: 'bookmark',
          bookmark: bm,
          date: bm.date,
          period: bm.period,
          title: `★ ${bm.text.slice(0, 56)}`,
          sub: `${getDayLabel(bm.date)} · ${fmt.dayMonth}${bm.period ? ` · ${bm.period}` : ''}`,
          tag: '★',
        });
      }
    }
    try {
      const data = await apiFetch(`/api/search?q=${encodeURIComponent(q)}`);
      for (const hit of data.results || []) {
        const fmt = formatEditorialDate(hit.date);
        items.push({
          kind: 'day',
          date: hit.date,
          period: hit.matches?.[0]?.period || hit.periods?.[0] || null,
          title: `${getDayLabel(hit.date)} · ${fmt.dayMonth} ${fmt.dow}`,
          sub: hit.matches?.[0]?.text || hit.periods.join(', '),
          tag: 'day',
        });
      }
    } catch {
      // ignore transient search errors
    }
  }

  state.jumpPalette.items = items.slice(0, 12);
  state.jumpPalette.selectedIdx = 0;
  renderJumpResults();
}

function renderJumpResults() {
  const { items, selectedIdx } = state.jumpPalette;
  el.jumpResults.innerHTML = '';

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty';
    empty.textContent = 'No matching days or bookmarks';
    el.jumpResults.appendChild(empty);
    return;
  }

  items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `jump-item${idx === selectedIdx ? ' selected' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === selectedIdx));

    const main = document.createElement('div');
    main.className = 'jump-item-main';

    const title = document.createElement('span');
    title.className = 'jump-item-title';
    title.textContent = item.title;

    const sub = document.createElement('span');
    sub.className = 'jump-item-sub';
    sub.textContent = item.sub || '';

    main.append(title, sub);

    const tag = document.createElement('span');
    tag.className = 'jump-item-tag';
    tag.textContent = item.tag;

    btn.append(main, tag);
    btn.addEventListener('click', () => executeJumpSelection(idx));
    el.jumpResults.appendChild(btn);
  });
}

function executeJumpSelection(idx = state.jumpPalette.selectedIdx) {
  const item = state.jumpPalette.items[idx];
  closeJumpPalette();
  if (!item) return;
  if (item.kind === 'bookmark' && item.bookmark) {
    jumpToBookmark(item.bookmark);
    return;
  }
  if (item.period) {
    jumpToDayPeriod(item.date, item.period, { focusEditor: false });
  } else {
    const dir = item.date > state.activeDate ? 1 : item.date < state.activeDate ? -1 : 0;
    loadDay(item.date).then(() => {
      el.pageCanvas.scrollTop = 0;
      if (dir) animatePaperSwipe(dir);
    });
  }
}

// ── Day-to-Day Navigation ───────────────────────────────────────────────────
async function navigateDay(delta) {
  const entries = getPagerEntries();
  const idx = currentPagerIndex(entries);
  if (idx === -1) return;
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= entries.length) return;
  const target = entries[targetIdx];
  const swipeDir = delta > 0 ? 1 : -1;
  if (target.kind === 'day') {
    await loadDay(target.date);
    if (state.view !== 'day' || state.activeDate !== target.date) return;
  } else {
    const wasView = state.view;
    await switchView(target.kind);
    if (state.view !== target.kind || state.view === wasView) return;
    el.pageCanvas.scrollTop = 0;
  }
  animatePaperSwipe(swipeDir);
  renderSidebar();
}

// ── Live SSE Updates (CLI / TUI -> Browser) ─────────────────────────────────
let lastServerBootId = null;
let pendingReload = false;

async function safeReloadPage() {
  if (pendingReload) return;
  pendingReload = true;
  try {
    if (state.dirty) await saveNow();
  } catch {
    // ignore save errors before reload
  }
  window.location.reload();
}

function connectSSE() {
  const qs = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  const es = new EventSource(`/api/events${qs}`);
  es.addEventListener('connected', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (!payload.bootId) return;
      if (lastServerBootId && lastServerBootId !== payload.bootId) {
        safeReloadPage();
        return;
      }
      lastServerBootId = payload.bootId;
    } catch {
      // ignore malformed SSE
    }
  });
  es.addEventListener('app-reload', () => {
    safeReloadPage();
  });
  es.addEventListener('journal-updated', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.clientId === CLIENT_ID) return;
      loadDays();
      if (state.view === 'day' && payload.date === state.activeDate) {
        loadDay(state.activeDate, { scrollToBottom: payload.date === getJournalDate() });
      }
    } catch {
      // ignore malformed SSE
    }
  });
  es.addEventListener('bookmarks-updated', () => {
    loadBookmarks();
    refreshDay0FromServer();
  });
  es.addEventListener('day0-updated', () => {
    refreshDay0FromServer();
  });
}

// ── Preferences (Warm Editorial Ink dark default, 5:8 default ratio) ────────
function applyAspectRatio(ratio) {
  const valid = ASPECT_RATIOS.includes(ratio) ? ratio : '5:8';
  el.frame.dataset.ratio = valid;
  if (el.btnRatio) el.btnRatio.textContent = valid;
  localStorage.setItem('journal_aspect_ratio', valid);
  setTimeout(() => {
    autoGrowAllTextareas({ preserveScroll: true });
    refreshBookmarkDecorations();
  }, 240);
}

function cycleAspectRatio() {
  const cur = el.frame.dataset.ratio || '5:8';
  const next = ASPECT_RATIOS[(ASPECT_RATIOS.indexOf(cur) + 1) % ASPECT_RATIOS.length];
  applyAspectRatio(next);
  showToast(`Paper ratio ${next}`);
}

const FONT_MODES = [
  { id: 'serif', label: 'Editorial Serif' },
  { id: 'sans', label: 'Airy Sans' },
  { id: 'mono', label: 'Typewriter Mono' },
];

function applyFontMode(mode) {
  const found = FONT_MODES.find((f) => f.id === mode) || FONT_MODES[0];
  document.documentElement.dataset.font = found.id;
  localStorage.setItem('journal_font_mode', found.id);
  requestAnimationFrame(() => {
    autoGrowAllTextareas({ preserveScroll: true });
    refreshBookmarkDecorations();
  });
}

function cycleFontMode() {
  const cur = document.documentElement.dataset.font || 'serif';
  const idx = FONT_MODES.findIndex((f) => f.id === cur);
  const next = FONT_MODES[(idx + 1) % FONT_MODES.length];
  applyFontMode(next.id);
  showToast(`Font: ${next.label}`);
}

function initPreferences() {
  const savedTheme = localStorage.getItem('journal_theme') || 'dark';
  document.documentElement.dataset.theme = savedTheme;

  const savedFont = localStorage.getItem('journal_font_mode') || 'serif';
  applyFontMode(savedFont);

  const savedRatio = localStorage.getItem('journal_aspect_ratio') || '5:8';
  applyAspectRatio(savedRatio);

  const savedSidebar = localStorage.getItem('journal_sidebar_open') === 'true';
  setDrawerOpen(savedSidebar, { persist: false });
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('journal_theme', next);
  showToast(next === 'dark' ? 'Warm Editorial Ink' : 'Warm Parchment');
}

// ── Selection-to-Bookmark Popover ───────────────────────────────────────────
function hideSelectionPopover() {
  state.pendingSelection = null;
  if (el.selectionPopover) el.selectionPopover.hidden = true;
}

function getSelectedTextAndRect() {
  const active = document.activeElement;
  if (
    active &&
    el.sectionsContainer.contains(active) &&
    (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')
  ) {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    if (end > start) {
      const text = active.value.slice(start, end).trim();
      if (text) {
        const secIdx = Number(active.dataset.secIdx || 0);
        const fieldRect = active.getBoundingClientRect();
        let rect = fieldRect;
        if (active.tagName === 'TEXTAREA') {
          const m = measureRangeInTextarea(active, start, end);
          if (m) {
            rect = {
              left: fieldRect.left + m.left,
              width: Math.min(fieldRect.width, 180),
              top: fieldRect.top + m.top - active.scrollTop,
            };
          }
        }
        return { text, secIdx, rect };
      }
    }
  }

  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const range = sel.getRangeAt(0);
  if (!el.sectionsContainer.contains(range.commonAncestorContainer)) return null;

  const anchorEl =
    sel.anchorNode?.nodeType === Node.ELEMENT_NODE
      ? sel.anchorNode
      : sel.anchorNode?.parentElement;
  const secBlock = anchorEl?.closest?.('[data-sec-idx]');
  const secIdx = secBlock ? Number(secBlock.dataset.secIdx) : 0;
  return { text, secIdx, rect: range.getBoundingClientRect() };
}

function updateSelectionPopover() {
  if (!el.selectionPopover || state.promptPicker.open || state.jumpPalette.open) return;
  const info = getSelectedTextAndRect();
  if (!info) {
    hideSelectionPopover();
    return;
  }

  const period = state.sections[info.secIdx]?.period || '';
  state.pendingSelection = { text: info.text, date: state.activeDate, period };

  const frameRect = el.frame.getBoundingClientRect();
  const popW = 114;
  const left = Math.min(
    frameRect.right - popW - 8,
    Math.max(frameRect.left + 8, info.rect.left + info.rect.width / 2 - popW / 2)
  );
  const top = Math.max(frameRect.top + 52, Math.min(frameRect.bottom - 80, info.rect.top - 36));
  el.selectionPopover.style.left = `${left}px`;
  el.selectionPopover.style.top = `${top}px`;
  if (el.btnSaveBookmark) el.btnSaveBookmark.textContent = '★ Bookmark';
  el.selectionPopover.hidden = false;
}

// ── Event Listeners ─────────────────────────────────────────────────────────
function bindEvents() {
  el.btnSidebar.addEventListener('click', toggleSidebar);
  el.btnTheme.addEventListener('click', toggleTheme);
  el.btnRatio?.addEventListener('click', cycleAspectRatio);
  el.btnFont?.addEventListener('click', cycleFontMode);
  el.btnTimestamp.addEventListener('click', insertTimestampAtCaret);
  el.btnCheckbox.addEventListener('click', toggleCheckboxOnFocusedLine);
  el.btnPreview?.addEventListener('click', () => togglePreviewMode());

  // Footer "type /" button opens slash command popover at active block
  el.btnSlashTrigger?.addEventListener('click', () => {
    const target = getOrCreateTargetBlock();
    if (!target) return;
    const { secIdx, blockIdx } = target;
    const block = state.sections[secIdx].blocks[blockIdx];
    const field = getBlockFieldEl(secIdx, blockIdx);
    if (!field) return;
    const pos = field.selectionStart ?? block.text.length;
    const lead = pos > 0 && !/[\s\n]$/.test(block.text.slice(0, pos)) ? ' ' : '';
    block.text = block.text.slice(0, pos) + lead + '/' + block.text.slice(pos);
    field.value = block.text;
    const nextPos = pos + lead.length + 1;
    focusBlock(secIdx, blockIdx, nextPos, { ensureVisible: true });
    checkSlashTrigger(secIdx, blockIdx, field);
  });

  el.btnHelp.addEventListener('click', () => {
    el.helpModal.hidden = false;
  });
  el.btnCloseHelp.addEventListener('click', () => {
    el.helpModal.hidden = true;
  });
  el.helpModal.addEventListener('click', (e) => {
    if (e.target === el.helpModal) el.helpModal.hidden = true;
  });

  el.btnCloseBookmarkModal?.addEventListener('click', () => {
    el.bookmarkModal.hidden = true;
  });
  el.bookmarkModal?.addEventListener('click', (e) => {
    if (e.target === el.bookmarkModal) el.bookmarkModal.hidden = true;
  });

  el.btnToday.addEventListener('click', () => {
    el.searchInput.value = '';
    state.searchQuery = '';
    state.searchResults = [];
    loadDay(getJournalDate(), { scrollToBottom: true });
  });

  el.lazyPromptBtn.addEventListener('click', () => {
    ensureCurrentPeriodSection();
  });

  el.btnPrevDay?.addEventListener('click', () => navigateDay(-1));
  el.btnNextDay?.addEventListener('click', () => navigateDay(1));

  // Day 0 / Day -1 footer actions
  el.btnDraftRef?.addEventListener('click', () => {
    const layout = el.specialSurface?.querySelector('.draft-layout');
    const ta = layout?.querySelector('.draft-textarea');
    const canvasScroll = el.pageCanvas?.scrollTop ?? 0;
    state.day0RefOpen = !state.day0RefOpen;
    const pane = layout?.querySelector('.draft-ref-pane');
    const content = pane?.querySelector('.draft-ref-content');
    if (state.day0RefOpen && content) updateDraftRefContent(content);
    updateDraftRefVisibility();
    if (layout) {
      layout.querySelectorAll('textarea').forEach((node) => autoGrow(node));
    }
    requestAnimationFrame(() => {
      if (el.pageCanvas) el.pageCanvas.scrollTop = canvasScroll;
      if (state.view === 'day0_draft' && ta && document.activeElement !== ta) {
        const caret = Math.min(state.draftCaret ?? ta.value.length, ta.value.length);
        ta.focus({ preventScroll: true });
        try {
          ta.setSelectionRange(caret, caret);
        } catch {
          // ignore
        }
      }
    });
  });
  el.btnDraftDiscard?.addEventListener('click', () => discardDraft());
  el.btnDraftCommit?.addEventListener('click', () => commitDraft());
  el.btnPrevBack?.addEventListener('click', () => switchView('day0_draft', { skipGuard: true }));

  // Rollover confirmation modal
  el.btnRolloverStart?.addEventListener('click', handleRolloverStart);
  el.btnRolloverKeep?.addEventListener('click', handleRolloverKeep);
  el.btnRolloverCancel?.addEventListener('click', () => closeRolloverModal());
  el.btnRolloverX?.addEventListener('click', () => closeRolloverModal());
  el.rolloverModal?.addEventListener('click', (e) => {
    if (e.target === el.rolloverModal) closeRolloverModal();
  });

  // Day -1 retry / regenerate modal
  el.btnDm1Cancel?.addEventListener('click', closeRegenerateModal);
  el.btnDm1X?.addEventListener('click', closeRegenerateModal);
  el.btnDm1Confirm?.addEventListener('click', confirmRegenerateModal);
  el.dm1Modal?.addEventListener('click', (e) => {
    if (e.target === el.dm1Modal) closeRegenerateModal();
  });
  el.dm1ExtraInput?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      confirmRegenerateModal();
    }
  });

  // Epoch archive modal
  el.btnCloseEpochs?.addEventListener('click', () => {
    if (el.epochsModal) el.epochsModal.hidden = true;
  });
  el.epochsModal?.addEventListener('click', (e) => {
    if (e.target === el.epochsModal) el.epochsModal.hidden = true;
  });

  // Drawer search with debounce
  let searchTimer = null;
  el.searchInput.addEventListener('input', () => {
    const q = el.searchInput.value;
    state.searchQuery = q;
    if (searchTimer) clearTimeout(searchTimer);
    if (!q.trim()) {
      state.searchResults = [];
      renderSidebar();
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const data = await apiFetch(`/api/search?q=${encodeURIComponent(q)}`);
        state.searchResults = data.results || [];
        renderSidebar();
      } catch (err) {
        console.error(err);
      }
    }, 180);
  });

  // Ctrl+K Quick Jump events
  el.jumpModal?.addEventListener('click', (e) => {
    if (e.target === el.jumpModal) closeJumpPalette();
  });
  el.jumpInput?.addEventListener('input', () => {
    const q = el.jumpInput.value;
    if (jumpSearchTimer) clearTimeout(jumpSearchTimer);
    jumpSearchTimer = setTimeout(() => refreshJumpResults(q), 120);
  });
  el.jumpInput?.addEventListener('keydown', (e) => {
    if (!state.jumpPalette.open) return;
    const len = state.jumpPalette.items.length;
    if (e.key === 'ArrowDown' && len > 0) {
      e.preventDefault();
      state.jumpPalette.selectedIdx = (state.jumpPalette.selectedIdx + 1) % len;
      renderJumpResults();
    } else if (e.key === 'ArrowUp' && len > 0) {
      e.preventDefault();
      state.jumpPalette.selectedIdx = (state.jumpPalette.selectedIdx - 1 + len) % len;
      renderJumpResults();
    } else if (e.key === 'Enter' && len > 0) {
      e.preventDefault();
      executeJumpSelection();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeJumpPalette();
    }
  });

  // Optional token auth form
  el.authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    state.token = el.authTokenInput.value.trim();
    localStorage.setItem('journal_token', state.token);
    el.authModal.hidden = true;
    await bootData();
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (state.promptPicker.open) return;

    if (e.key === 'Escape') {
      if (el.rolloverModal && !el.rolloverModal.hidden) {
        closeRolloverModal();
        return;
      }
      if (el.dm1Modal && !el.dm1Modal.hidden) {
        closeRegenerateModal();
        return;
      }
      if (el.epochsModal && !el.epochsModal.hidden) {
        el.epochsModal.hidden = true;
        return;
      }
      if (state.jumpPalette.open) {
        closeJumpPalette();
        return;
      }
      if (el.bookmarkModal && !el.bookmarkModal.hidden) {
        el.bookmarkModal.hidden = true;
        return;
      }
      if (!el.helpModal.hidden) {
        el.helpModal.hidden = true;
        return;
      }
      closeEmojiPopover();
      closeSlashPopover();
      return;
    }

    // Ctrl+K / Cmd+K: Quick Jump palette
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (state.jumpPalette.open) closeJumpPalette();
      else openJumpPalette();
      return;
    }

    // Alt+P: Toggle preview mode
    if (e.altKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      togglePreviewMode();
      return;
    }

    // Alt+R: Cycle paper ratio
    if (e.altKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      cycleAspectRatio();
      return;
    }

    // Alt+F: Cycle reading font (Serif / Sans / Mono)
    if (e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      cycleFontMode();
      return;
    }

    // Alt+S or Ctrl+B: Toggle side-by-side sidebar
    if (
      (e.altKey && e.key.toLowerCase() === 's') ||
      ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'b')
    ) {
      e.preventDefault();
      toggleSidebar();
      return;
    }

    // Alt+T or Ctrl+Shift+T: insert [HH:MM] + newline
    if (
      (e.altKey && e.key.toLowerCase() === 't') ||
      ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't')
    ) {
      e.preventDefault();
      insertTimestampAtCaret();
      return;
    }

    // Ctrl+Shift+L: toggle checkbox
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      toggleCheckboxOnFocusedLine();
      return;
    }

    // Ctrl+S: save immediately
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (state.view === 'day0') saveDay0Now().catch(() => {});
      else if (state.view === 'day0_draft') saveDraftNow().catch(() => {});
      else if (state.view === 'day_minus_1') saveDm1Now().catch(() => {});
      else saveNow();
      return;
    }

    // Sidebar focused shortcuts: Space -> latest entry, Shift+Space -> step days only
    const activeEl = document.activeElement;
    const isTyping =
      activeEl &&
      (activeEl.isContentEditable ||
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA');

    if (e.code === 'Space' && state.sidebarFocused && !isTyping) {
      e.preventDefault();
      if (e.shiftKey) {
        stepDayOnly(1);
      } else {
        jumpToLatestEntry();
      }
      return;
    }

    // Sidebar focused: Up/Down/Right enters the expanded divider list for the active period
    // (stops at ends; never persists across scroll-wheel period changes)
    const modalOpen =
      state.jumpPalette.open ||
      !el.helpModal.hidden ||
      (el.bookmarkModal && !el.bookmarkModal.hidden) ||
      (el.authModal && !el.authModal.hidden) ||
      (el.rolloverModal && !el.rolloverModal.hidden) ||
      (el.dm1Modal && !el.dm1Modal.hidden) ||
      (el.epochsModal && !el.epochsModal.hidden);

    if (
      state.sidebarFocused &&
      !isTyping &&
      !modalOpen &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowRight')
    ) {
      const divItems = [...el.sidebarList.querySelectorAll('.sidebar-divider-list .sidebar-divider-item')];
      if (divItems.length > 0) {
        e.preventDefault();
        const target = e.key === 'ArrowUp' ? divItems[divItems.length - 1] : divItems[0];
        selectSidebarDividerItem(target, { focusSidebarBtn: true });
        return;
      }
    }

    // Enter when a day is open (not typing, no modal open, not on a toolbar/modal button):
    // open a fresh caret line after the latest entry (`<ENTRY>\n\n[caret]`)
    const onInteractiveControl =
      activeEl &&
      (['A', 'SELECT'].includes(activeEl.tagName) ||
        (activeEl.tagName === 'BUTTON' && !activeEl.classList.contains('wheel-period-item')));

    if (
      e.key === 'Enter' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      !isTyping &&
      !modalOpen &&
      !onInteractiveControl &&
      state.view === 'day'
    ) {
      e.preventDefault();
      startEntryAfterLatest();
      return;
    }

    // Alt+[ / Alt+]: previous / next day
    if (e.altKey && e.key === '[') {
      e.preventDefault();
      navigateDay(-1);
      return;
    }
    if (e.altKey && e.key === ']') {
      e.preventDefault();
      navigateDay(1);
      return;
    }
  });

  function startEntryAfterLatest() {
    if (state.previewMode) togglePreviewMode(false);
    state.sidebarFocused = false;
    state.activeDividerSelection = null;
    clearDividerHighlights();
    syncSidebarDividerSelectionUI();

    const isToday = state.activeDate === getJournalDate();
    if (isToday) {
      const currentPeriod = getPeriodForTime();
      const hasCurrent = state.sections.some((s) => s.period === currentPeriod);
      if (!hasCurrent) {
        ensureCurrentPeriodSection();
        scrollCanvasToBottom();
        requestAnimationFrame(() => scrollCanvasToBottom());
        return;
      }
    }

    if (state.sections.length === 0) {
      ensureCurrentPeriodSection();
      scrollCanvasToBottom();
      requestAnimationFrame(() => scrollCanvasToBottom());
      return;
    }

    const secIdx = state.sections.length - 1;
    const sec = state.sections[secIdx];
    if (!sec.blocks || sec.blocks.length === 0) {
      sec.blocks = [{ type: 'prose', text: '' }];
    }

    let blockIdx = sec.blocks.length - 1;
    const lastBlock = sec.blocks[blockIdx];

    if (lastBlock.type === 'prose') {
      if (lastBlock.text.trim().length > 0) {
        if (!lastBlock.text.endsWith('\n\n')) {
          lastBlock.text += lastBlock.text.endsWith('\n') ? '\n' : '\n\n';
        }
      }
    } else {
      sec.blocks.push({ type: 'prose', text: '' });
      blockIdx = sec.blocks.length - 1;
    }

    state.activePeriodHighlight = sec.period;
    renderSections({ secIdx, blockIdx, caretPos: 'end' });
    highlightSelectedSectionHeading();
    renderSidebar();
    scrollCanvasToBottom();
    requestAnimationFrame(() => scrollCanvasToBottom());
  }

  async function jumpToLatestEntry() {
    const today = getJournalDate();
    const dates = [...new Set([today, ...state.days.map((d) => d.date)])].sort((a, b) =>
      b.localeCompare(a)
    );
    const latestDate = dates[0] || today;
    const dayChanged = latestDate !== state.activeDate;
    if (dayChanged) {
      await loadDay(latestDate, { scrollToBottom: true });
      animatePaperSwipe(1);
    } else {
      scrollCanvasToBottom();
      if (state.sections.length > 0) {
        state.activePeriodHighlight = state.sections[state.sections.length - 1].period;
        highlightSelectedSectionHeading();
        renderSidebar();
      }
    }
  }

  async function stepDayOnly(step = 1) {
    const dates = getChronologicalDates();
    if (dates.length <= 1) return;
    const curIdx = dates.indexOf(state.activeDate);
    const nextIdx = curIdx === -1 ? dates.length - 1 : (curIdx + step + dates.length) % dates.length;
    const targetDate = dates[nextIdx];
    const dir = targetDate > state.activeDate ? 1 : -1;
    await loadDay(targetDate);
    el.pageCanvas.scrollTop = 0;
    animatePaperSwipe(dir);
    const firstSlot = el.sidebarList.querySelector(
      `.wheel-period-item[data-wheel-date="${targetDate}"]`
    );
    firstSlot?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  el.sidebarList.addEventListener('pointerdown', () => {
    state.sidebarFocused = true;
  });
  el.pageCanvas.addEventListener('pointerdown', () => {
    state.sidebarFocused = false;
  });

  // Close popovers on outside click
  document.addEventListener('click', (e) => {
    if (state.emojiMenu.open && !el.emojiPopover.contains(e.target)) {
      closeEmojiPopover();
    }
    if (state.slashMenu.open && !el.slashPopover.contains(e.target) && e.target !== el.btnSlashTrigger) {
      closeSlashPopover();
    }
  });

  // Mouse-wheel stepping on sidebar (rolodex through days & periods only — never cycles dividers)
  let wheelAccum = 0;
  let wheelBusy = false;
  el.sidebarList.addEventListener(
    'wheel',
    async (e) => {
      state.sidebarFocused = true;
      const slots = [...el.sidebarList.querySelectorAll('.wheel-period-item')];
      if (slots.length <= 1) return;
      e.preventDefault();
      if (wheelBusy) return;

      // Reset accumulator immediately when reversing scroll direction
      if ((wheelAccum > 0 && e.deltaY < 0) || (wheelAccum < 0 && e.deltaY > 0)) {
        wheelAccum = 0;
      }
      wheelAccum += e.deltaY;
      if (Math.abs(wheelAccum) < 32) return;

      const step = wheelAccum > 0 ? 1 : -1;
      wheelAccum = 0;

      let curIdx = slots.findIndex(
        (s) =>
          s.dataset.wheelDate === state.activeDate &&
          s.dataset.wheelPeriod === state.activePeriodHighlight
      );
      if (curIdx === -1) curIdx = slots.findIndex((s) => s.classList.contains('active'));
      if (curIdx === -1) curIdx = slots.findIndex((s) => s.dataset.wheelDate === state.activeDate);
      if (curIdx === -1) curIdx = 0;

      const nextIdx = Math.max(0, Math.min(slots.length - 1, curIdx + step));
      if (nextIdx === curIdx) return;

      const target = slots[nextIdx];
      // Clear any divider highlight/selection so wheel never persists in divider sub-list
      state.activeDividerSelection = null;
      clearDividerHighlights();

      wheelBusy = true;
      try {
        await jumpToDayPeriod(target.dataset.wheelDate, target.dataset.wheelPeriod, {
          swipeDir: step,
          focusEditor: false,
        });
        const updated = el.sidebarList.querySelector(
          `.wheel-period-item[data-wheel-date="${target.dataset.wheelDate}"][data-wheel-period="${target.dataset.wheelPeriod}"]`
        );
        updated?.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
      } finally {
        setTimeout(() => {
          wheelBusy = false;
        }, 120);
      }
    },
    { passive: false }
  );

  // Scroll-spy on #page-canvas: highlight ONLY the single time-block currently in view
  let scrollSpyRaf = null;
  el.pageCanvas.addEventListener(
    'scroll',
    () => {
      if (Date.now() < suppressScrollSpyUntil) return;
      if (state.sections.length <= 1) return;
      if (scrollSpyRaf) return;
      scrollSpyRaf = requestAnimationFrame(() => {
        scrollSpyRaf = null;
        if (Date.now() < suppressScrollSpyUntil) return;

        const canvasRect = el.pageCanvas.getBoundingClientRect();
        const anchorY = canvasRect.top + Math.min(140, canvasRect.height * 0.28);
        const blocks = [...el.sectionsContainer.querySelectorAll('.time-block')];
        if (blocks.length === 0) return;

        // If scrolled all the way to the bottom, highlight the last section
        const atBottom =
          el.pageCanvas.scrollTop + el.pageCanvas.clientHeight >= el.pageCanvas.scrollHeight - 16;

        let activeBlock = blocks[0];
        if (atBottom) {
          activeBlock = blocks[blocks.length - 1];
        } else {
          for (const tb of blocks) {
            const r = tb.getBoundingClientRect();
            if (r.top <= anchorY) {
              activeBlock = tb;
            }
          }
        }

        const secIdx = Number(activeBlock.dataset.secIdx);
        const visiblePeriod = state.sections[secIdx]?.period;
        if (visiblePeriod && visiblePeriod !== state.activePeriodHighlight) {
          state.activePeriodHighlight = visiblePeriod;
          highlightSelectedSectionHeading();
        }
      });
    },
    { passive: true }
  );

  // Horizontal touch swipe on page canvas for Android (switch adjacent days)
  let touchStartX = 0;
  let touchStartY = 0;
  el.pageCanvas.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    },
    { passive: true }
  );
  el.pageCanvas.addEventListener(
    'touchend',
    (e) => {
      if (e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) < 52 || Math.abs(dx) < Math.abs(dy) * 1.45) return;
      if (dx < 0) navigateDay(1);
      else navigateDay(-1);
    },
    { passive: true }
  );

  // /prompt Picker keyboard, wheel, backdrop & touch buttons
  document.addEventListener(
    'keydown',
    (e) => {
      if (!state.promptPicker.open) return;
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        stepPromptPicker(1);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        stepPromptPicker(-1);
      } else if (e.key === 'Enter') {
        confirmPromptPicker();
      } else if (e.key === 'Escape') {
        cancelPromptPicker();
      }
    },
    true
  );

  let promptWheelAccum = 0;
  let promptWheelCooldown = false;
  el.promptPicker.addEventListener(
    'wheel',
    (e) => {
      if (!state.promptPicker.open) return;
      e.preventDefault();
      e.stopPropagation();
      if (promptWheelCooldown) return;

      promptWheelAccum += e.deltaY;
      if (Math.abs(promptWheelAccum) < 40) return;

      const delta = promptWheelAccum > 0 ? 1 : -1;
      promptWheelAccum = 0;
      promptWheelCooldown = true;
      stepPromptPicker(delta);
      setTimeout(() => {
        promptWheelCooldown = false;
      }, 120);
    },
    { passive: false }
  );

  el.promptPicker.addEventListener('pointerdown', (e) => {
    if (e.target === el.promptPicker) {
      e.preventDefault();
      cancelPromptPicker();
    }
  });
  el.btnPromptPrev?.addEventListener('click', () => stepPromptPicker(-1));
  el.btnPromptNext?.addEventListener('click', () => stepPromptPicker(1));
  el.btnPromptConfirm?.addEventListener('click', () => confirmPromptPicker());
  el.btnPromptCancel?.addEventListener('click', () => cancelPromptPicker());

  // Sidebar tabs (Days | ★ Bookmarks)
  el.tabDays?.addEventListener('click', () => setSidebarTab('days'));
  el.tabBookmarks?.addEventListener('click', () => setSidebarTab('bookmarks'));

  // Native text selection -> floating ★ Bookmark popover
  document.addEventListener('mouseup', () => {
    setTimeout(updateSelectionPopover, 15);
  });
  document.addEventListener('keyup', (e) => {
    if (e.shiftKey) setTimeout(updateSelectionPopover, 15);
  });
  document.addEventListener('selectionchange', () => {
    const info = getSelectedTextAndRect();
    if (!info) hideSelectionPopover();
  });

  el.btnSaveBookmark?.addEventListener('pointerdown', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const pending = state.pendingSelection;
    if (!pending) return;

    try {
      el.btnSaveBookmark.textContent = 'Saved ★';
      const { bookmark } = await apiFetch('/api/bookmarks', {
        method: 'POST',
        body: JSON.stringify(pending),
      });
      state.bookmarks.unshift(bookmark);
      updateBookmarkBadge();
      if (state.sidebarTab === 'bookmarks') renderSidebar();
      refreshBookmarkDecorations({ pulseBookmarkId: bookmark.id });
      showToast('Saved to ★ Bookmarks');
      setTimeout(() => {
        hideSelectionPopover();
        window.getSelection()?.removeAllRanges();
      }, 280);
    } catch (err) {
      console.error(err);
      hideSelectionPopover();
    }
  });

  // Keep textareas & bookmark rail highlights locked across width/sidebar/ratio changes
  if (typeof ResizeObserver !== 'undefined') {
    let resizeRaf = null;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        autoGrowAllTextareas({ preserveScroll: true });
        refreshBookmarkDecorations();
      });
    });
    ro.observe(el.sectionsContainer);
    if (el.specialSurface) ro.observe(el.specialSurface);
  }

  // Flush pending saves on close/refresh/background
  window.addEventListener('beforeunload', flushSaveOnExit);
  window.addEventListener('pagehide', flushSaveOnExit);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSaveOnExit();
  });
}

// ── Boot ────────────────────────────────────────────────────────────────────
async function bootData() {
  await Promise.all([
    loadDays(),
    loadDay0(),
    loadDay(state.activeDate, { scrollToBottom: true }),
    loadBookmarks(),
  ]);
  // Re-scroll to bottom once web fonts finish loading so final wrapped height is respected
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      scrollCanvasToBottom();
      refreshBookmarkDecorations();
    });
  }
  connectSSE();
}

initPreferences();
bindEvents();
updateClock();
setInterval(updateClock, 5000);
bootData();
