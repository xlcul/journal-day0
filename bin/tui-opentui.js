import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  LineNumberRenderable,
  RGBA,
  SelectRenderable,
  SelectRenderableEvents,
  SyntaxStyle,
  TextRenderable,
  TextareaRenderable,
  createCliRenderer,
} from '@opentui/core';
import { shufflePrompts } from '../public/journalPrompts.js';
import { getCurrentContext, PERIODS } from '../server/timeUtils.js';
import {
  THEME,
  apiRequest as defaultApiRequest,
  bufferTextToSections,
  countBufferWords,
  expandEmojis,
  findBookmarkLine,
  findPeriodAtLine,
  formatEditorialDate,
  mapBookmarkedLines,
  sectionsToBufferText,
} from './tui-shared.js';

const __filename = fileURLToPath(import.meta.url);
const CLIENT_ID = `tui-${Math.random().toString(36).slice(2, 10)}`;

function createJournalSyntaxStyle() {
  return SyntaxStyle.fromStyles({
    heading: { fg: RGBA.fromHex(THEME.ochre), bold: true },
    comment: { fg: RGBA.fromHex(THEME.faint), dim: true },
    todoOpen: { fg: RGBA.fromHex(THEME.ochre), bold: true },
    todoDoneBox: { fg: RGBA.fromHex(THEME.sage), bold: true },
    todoDoneText: { fg: RGBA.fromHex(THEME.faint), dim: true },
    quoteMarker: { fg: RGBA.fromHex(THEME.ochre), bold: true },
    quoteText: { fg: RGBA.fromHex(THEME.ink), italic: true },
    divider: { fg: RGBA.fromHex(THEME.faint), dim: true },
    timestamp: { fg: RGBA.fromHex(THEME.ochre), bold: true },
    bold: { fg: RGBA.fromHex(THEME.ink), bold: true },
    italic: { fg: RGBA.fromHex(THEME.body), italic: true },
    code: { fg: RGBA.fromHex(THEME.teal) },
    link: { fg: RGBA.fromHex(THEME.slate), underline: true },
    shortcode: { fg: RGBA.fromHex(THEME.gold) },
    default: { fg: RGBA.fromHex(THEME.body) },
  });
}

function addInlineMarkdownHighlights(editor, style, lineIdx, line, startOffset = 0) {
  const push = (start, end, name) => {
    const id = style.getStyleId(name);
    if (id !== null && end > start) {
      editor.addHighlight(lineIdx, { start, end, styleId: id });
    }
  };

  // [HH:MM] inline timestamps
  for (const m of line.matchAll(/\[\d{2}:\d{2}\]/g)) {
    if (m.index >= startOffset) push(m.index, m.index + m[0].length, 'timestamp');
  }
  // `inline code`
  for (const m of line.matchAll(/`[^`\n]+`/g)) {
    if (m.index >= startOffset) push(m.index, m.index + m[0].length, 'code');
  }
  // **bold**
  for (const m of line.matchAll(/\*\*[^*\n]+\*\*/g)) {
    if (m.index >= startOffset) push(m.index, m.index + m[0].length, 'bold');
  }
  // *italic*
  for (const m of line.matchAll(/(?<!\*)\*[^*\n]+\*(?!\*)/g)) {
    if (m.index >= startOffset) push(m.index, m.index + m[0].length, 'italic');
  }
  // URLs
  for (const m of line.matchAll(/https?:\/\/[^\s)]+/g)) {
    if (m.index >= startOffset) push(m.index, m.index + m[0].length, 'link');
  }
  // :emoji: shortcodes
  for (const m of line.matchAll(/:[a-z0-9_]+:/gi)) {
    if (m.index >= startOffset) push(m.index, m.index + m[0].length, 'shortcode');
  }
}

/**
 * Mount the full Neovim-inspired Warm Editorial Ink TUI onto an OpenTUI renderer.
 * Returns controller methods & cleanup promise (also testable via createTestRenderer).
 */
export async function mountJournalTui(renderer, { api = defaultApiRequest } = {}) {
  const safeApi = (endpoint, opts = {}) => api(endpoint, opts, { throwOnError: true });

  const syntaxStyle = createJournalSyntaxStyle();
  const state = {
    mode: 'NORMAL', // 'NORMAL' | 'INSERT' | 'TREE' | 'COMMAND' | 'PROMPT' | 'SEARCH' | 'HELP'
    treeTab: 'days', // 'days' | 'bookmarks'
    sidebarOpen: (renderer.width || 100) >= 72,
    zenMode: false,
    days: [],
    bookmarks: [],
    activeDate: getCurrentContext().date,
    lastSavedText: '',
    dirty: false,
    saving: false,
    statusMsg: '',
    statusTone: 'muted', // 'muted' | 'sage' | 'ochre' | 'red'
    pendingG: false,
    pendingCtrlW: false,
    saveTimer: null,
    promptDeck: [],
    promptIdx: 0,
    searchItems: [],
    searchTimer: null,
    suppressContentChange: false,
    closed: false,
  };

  // ── Root Layout (Framed Neovim Split: Status / Sidebar+Buffer / Footer) ───
  const rootBox = new BoxRenderable(renderer, {
    id: 'nvim-root',
    width: '100%',
    height: '100%',
    flexDirection: 'column',
    border: true,
    borderStyle: 'rounded',
    borderColor: THEME.border,
    backgroundColor: THEME.bgFloor,
  });

  // ── 1. Top Bufferline / Tabline (1 row) ───────────────────────────────────
  const tabline = new BoxRenderable(renderer, {
    id: 'tabline',
    width: '100%',
    height: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: THEME.bgFloor,
  });
  const tabLeft = new BoxRenderable(renderer, {
    id: 'tabline-left',
    flexDirection: 'row',
    height: 1,
  });
  const brandBadge = new TextRenderable(renderer, {
    id: 'brand-badge',
    content: ' JOURNAL ',
    fg: THEME.bgFloor,
    bg: THEME.ochre,
  });
  const activeTabText = new TextRenderable(renderer, {
    id: 'active-tab-text',
    content: ' DAY 1 ',
    fg: THEME.ink,
    bg: THEME.bgControl,
  });
  const filePathText = new TextRenderable(renderer, {
    id: 'file-path-text',
    content: '',
    fg: THEME.faint,
    bg: THEME.bgFloor,
  });
  tabLeft.add(brandBadge);
  tabLeft.add(activeTabText);
  tabLeft.add(filePathText);

  const tabRightText = new TextRenderable(renderer, {
    id: 'tabline-right',
    content: '',
    fg: THEME.muted,
    bg: THEME.bgFloor,
  });
  tabline.add(tabLeft);
  tabline.add(tabRightText);

  // Subtle divider under tabline
  const topHairline = new BoxRenderable(renderer, {
    id: 'top-hairline',
    width: '100%',
    height: 1,
    border: ['bottom'],
    borderColor: THEME.border,
    backgroundColor: THEME.bgFloor,
  });

  // ── 2. Middle Split: Neo-tree Sidebar + Main Buffer Window ────────────────
  const workspace = new BoxRenderable(renderer, {
    id: 'workspace',
    width: '100%',
    flexGrow: 1,
    flexDirection: 'row',
    backgroundColor: THEME.bgPaper,
  });

  // Left: Neo-tree Explorer
  const sidebarBox = new BoxRenderable(renderer, {
    id: 'neo-tree',
    width: 28,
    height: '100%',
    flexShrink: 0,
    flexDirection: 'column',
    border: ['right'],
    borderColor: THEME.border,
    backgroundColor: THEME.bgFloor,
    visible: state.sidebarOpen,
  });

  const treeHeader = new BoxRenderable(renderer, {
    id: 'tree-header',
    width: '100%',
    height: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingX: 1,
    backgroundColor: THEME.bgControl,
  });
  const treeTitle = new TextRenderable(renderer, {
    id: 'tree-title',
    content: 'EXPLORER',
    fg: THEME.ochre,
  });
  const treeTabsLabel = new TextRenderable(renderer, {
    id: 'tree-tabs-label',
    content: '[Days] ★',
    fg: THEME.muted,
  });
  treeHeader.add(treeTitle);
  treeHeader.add(treeTabsLabel);

  const treeSelect = new SelectRenderable(renderer, {
    id: 'tree-select',
    width: '100%',
    flexGrow: 1,
    options: [],
    backgroundColor: THEME.bgFloor,
    focusedBackgroundColor: THEME.bgFloor,
    textColor: THEME.muted,
    focusedTextColor: THEME.body,
    selectedBackgroundColor: THEME.bgControl,
    selectedTextColor: THEME.ochre,
    descriptionColor: THEME.faint,
    selectedDescriptionColor: THEME.muted,
    showDescription: true,
    showScrollIndicator: true,
    wrapSelection: true,
    itemSpacing: 0,
  });

  const treeFooter = new TextRenderable(renderer, {
    id: 'tree-footer',
    width: '100%',
    height: 1,
    content: ' Tab switch · Enter open',
    fg: THEME.faint,
    bg: THEME.bgFloor,
  });

  sidebarBox.add(treeHeader);
  sidebarBox.add(treeSelect);
  sidebarBox.add(treeFooter);

  // Right: Main Buffer Host (supports Zen centering or full-width Neovim split)
  const editorHost = new BoxRenderable(renderer, {
    id: 'editor-host',
    flexGrow: 1,
    height: '100%',
    flexDirection: 'column',
    alignItems: 'center',
    backgroundColor: THEME.bgPaper,
  });

  const editorInner = new BoxRenderable(renderer, {
    id: 'editor-inner',
    width: '100%',
    height: '100%',
    flexGrow: 1,
    flexDirection: 'column',
    backgroundColor: THEME.bgPaper,
  });

  const editor = new TextareaRenderable(renderer, {
    id: 'journal-buffer',
    width: '100%',
    height: '100%',
    flexGrow: 1,
    initialValue: '',
    syntaxStyle,
    textColor: THEME.body,
    focusedTextColor: THEME.ink,
    backgroundColor: THEME.bgPaper,
    focusedBackgroundColor: THEME.bgPaper,
    cursorColor: THEME.ochre,
    selectionBg: '#3a3026',
    selectionFg: THEME.ink,
    placeholder: 'Press i to write, p for /prompt, / to search, ? for keys…',
    placeholderColor: THEME.faint,
    wrapMode: 'word',
    scrollMargin: 3,
    onContentChange: () => {
      if (state.suppressContentChange) return;
      handleBufferEdit();
    },
    onCursorChange: () => {
      refreshBufferDecorations();
      updateStatusbar();
    },
  });

  const lineNumbers = new LineNumberRenderable(renderer, {
    id: 'journal-gutter',
    target: editor,
    fg: THEME.faint,
    bg: THEME.bgFloor,
    minWidth: 4,
    paddingRight: 1,
    width: '100%',
    height: '100%',
    flexGrow: 1,
    showLineNumbers: true,
  });

  editorInner.add(lineNumbers);
  editorHost.add(editorInner);

  workspace.add(sidebarBox);
  workspace.add(editorHost);

  // ── 3. Bottom Lualine Statusbar (1 row) ───────────────────────────────────
  const lualine = new BoxRenderable(renderer, {
    id: 'lualine',
    width: '100%',
    height: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: THEME.bgControl,
  });
  const luaLeft = new BoxRenderable(renderer, {
    id: 'lualine-left',
    flexDirection: 'row',
    height: 1,
  });
  const modePill = new TextRenderable(renderer, {
    id: 'mode-pill',
    content: ' NORMAL ',
    fg: THEME.bgFloor,
    bg: THEME.ochre,
  });
  const luaContext = new TextRenderable(renderer, {
    id: 'lualine-context',
    content: '',
    fg: THEME.ink,
    bg: THEME.bgControl,
  });
  luaLeft.add(modePill);
  luaLeft.add(luaContext);

  const luaRight = new TextRenderable(renderer, {
    id: 'lualine-right',
    content: '',
    fg: THEME.muted,
    bg: THEME.bgControl,
  });
  lualine.add(luaLeft);
  lualine.add(luaRight);

  // ── 4. Neovim Command / Message Line (1 row) ──────────────────────────────
  const cmdBar = new BoxRenderable(renderer, {
    id: 'cmd-bar',
    width: '100%',
    height: 1,
    flexDirection: 'row',
    backgroundColor: THEME.bgFloor,
  });
  const cmdMessage = new TextRenderable(renderer, {
    id: 'cmd-message',
    content: '',
    fg: THEME.faint,
    bg: THEME.bgFloor,
    flexGrow: 1,
  });
  const cmdPrefix = new TextRenderable(renderer, {
    id: 'cmd-prefix',
    content: ':',
    fg: THEME.ochre,
    bg: THEME.bgFloor,
    visible: false,
  });
  const cmdInput = new InputRenderable(renderer, {
    id: 'cmd-input',
    flexGrow: 1,
    value: '',
    placeholder: 'w | q | wq | prompt | carry | time | divider | today | tree | zen | help',
    placeholderColor: THEME.faint,
    textColor: THEME.ink,
    focusedTextColor: THEME.ink,
    backgroundColor: THEME.bgFloor,
    focusedBackgroundColor: THEME.bgFloor,
    cursorColor: THEME.ochre,
    visible: false,
  });
  cmdBar.add(cmdMessage);
  cmdBar.add(cmdPrefix);
  cmdBar.add(cmdInput);

  // Subtle divider above footer bar
  const footerHairline = new BoxRenderable(renderer, {
    id: 'footer-hairline',
    width: '100%',
    height: 1,
    border: ['top'],
    borderColor: THEME.border,
    backgroundColor: THEME.bgFloor,
  });

  rootBox.add(tabline);
  rootBox.add(topHairline);
  rootBox.add(workspace);
  rootBox.add(footerHairline);
  rootBox.add(lualine);
  rootBox.add(cmdBar);

  // ── 5. Floating Telescope Modal: /prompt Picker ───────────────────────────
  const promptOverlay = new BoxRenderable(renderer, {
    id: 'prompt-overlay',
    position: 'absolute',
    top: '18%',
    left: '14%',
    width: '72%',
    height: 13,
    zIndex: 50,
    visible: false,
    flexDirection: 'column',
    justifyContent: 'space-between',
    backgroundColor: THEME.bgControl,
    border: true,
    borderStyle: 'rounded',
    borderColor: THEME.ochre,
    title: ' /prompt · Reflection Picker ',
    titleColor: THEME.ochre,
    titleAlignment: 'center',
    paddingX: 2,
    paddingY: 1,
    onMouseScroll: (event) => {
      if (state.mode !== 'PROMPT' || !state.promptDeck.length) return;
      const dir = event?.scroll?.direction === 'up' ? -1 : 1;
      state.promptIdx = (state.promptIdx + dir + state.promptDeck.length) % state.promptDeck.length;
      renderPromptModal();
    },
  });
  const promptBodyText = new TextRenderable(renderer, {
    id: 'prompt-body-text',
    content: '',
    fg: THEME.ink,
    wrapMode: 'word',
    width: '100%',
    flexGrow: 1,
  });
  const promptFooterText = new TextRenderable(renderer, {
    id: 'prompt-footer-text',
    content: '1 / 60   j/k ↑↓ step · Enter insert · Esc cancel',
    fg: THEME.muted,
    width: '100%',
    height: 1,
  });
  promptOverlay.add(promptBodyText);
  promptOverlay.add(promptFooterText);

  // ── 6. Floating Telescope Modal: Quick Jump / Search (/ or Ctrl+K) ────────
  const searchOverlay = new BoxRenderable(renderer, {
    id: 'search-overlay',
    position: 'absolute',
    top: '10%',
    left: '12%',
    width: '76%',
    height: '74%',
    zIndex: 55,
    visible: false,
    flexDirection: 'column',
    backgroundColor: THEME.bgFloor,
    border: true,
    borderStyle: 'rounded',
    borderColor: THEME.ochre,
    title: ' Telescope · Days, Dates & ★ Bookmarks ',
    titleColor: THEME.ochre,
    titleAlignment: 'left',
    paddingX: 1,
  });
  const searchPromptRow = new BoxRenderable(renderer, {
    id: 'search-prompt-row',
    width: '100%',
    height: 2,
    flexDirection: 'row',
    border: ['bottom'],
    borderColor: THEME.border,
  });
  const searchGlyph = new TextRenderable(renderer, {
    id: 'search-glyph',
    content: ' ❯ ',
    fg: THEME.ochre,
  });
  const searchInput = new InputRenderable(renderer, {
    id: 'search-input',
    flexGrow: 1,
    value: '',
    placeholder: "Type text, 'yesterday', 'last wednesday', 'day 1', or ★ bookmark…",
    placeholderColor: THEME.faint,
    textColor: THEME.ink,
    focusedTextColor: THEME.ink,
    backgroundColor: THEME.bgFloor,
    focusedBackgroundColor: THEME.bgFloor,
    cursorColor: THEME.ochre,
  });
  searchPromptRow.add(searchGlyph);
  searchPromptRow.add(searchInput);

  const searchSelect = new SelectRenderable(renderer, {
    id: 'search-select',
    width: '100%',
    flexGrow: 1,
    options: [],
    backgroundColor: THEME.bgFloor,
    focusedBackgroundColor: THEME.bgFloor,
    textColor: THEME.body,
    focusedTextColor: THEME.ink,
    selectedBackgroundColor: THEME.bgControl,
    selectedTextColor: THEME.ochre,
    descriptionColor: THEME.faint,
    selectedDescriptionColor: THEME.muted,
    showDescription: true,
    showScrollIndicator: true,
    wrapSelection: true,
  });
  const searchHint = new TextRenderable(renderer, {
    id: 'search-hint',
    width: '100%',
    height: 1,
    content: ' ↑/↓ select · Enter jump · Esc close',
    fg: THEME.faint,
  });
  searchOverlay.add(searchPromptRow);
  searchOverlay.add(searchSelect);
  searchOverlay.add(searchHint);

  // ── 7. Floating Help Cheatsheet Modal (?) ─────────────────────────────────
  const helpOverlay = new BoxRenderable(renderer, {
    id: 'help-overlay',
    position: 'absolute',
    top: '8%',
    left: '14%',
    width: '72%',
    height: 20,
    zIndex: 60,
    visible: false,
    flexDirection: 'column',
    backgroundColor: THEME.bgControl,
    border: true,
    borderStyle: 'rounded',
    borderColor: THEME.ochre,
    title: ' Neovim Journal Keymaps ',
    titleColor: THEME.ochre,
    titleAlignment: 'center',
    paddingX: 2,
    paddingY: 1,
  });
  const helpContent = new TextRenderable(renderer, {
    id: 'help-content',
    width: '100%',
    flexGrow: 1,
    fg: THEME.body,
    wrapMode: 'word',
    content: [
      'NORMAL MODE                          EDITING & JOURNAL',
      '  j / k / ↑ / ↓   Move line            Enter / i / o   Write after latest / INSERT',
      '  Ctrl+d / Ctrl+u Half-page scroll     Space / x       Toggle [ ] / [x] todo',
      '  gg / G          Top / bottom         p               Shuffled /prompt picker',
      '  [ / ]           Prev / next day      t               Insert [HH:MM] + newline',
      '  e / Ctrl+b      Toggle Neo-tree      -               Insert timed divider',
      '  Tab             Switch Tree/Buffer   b               Bookmark current line ★',
      '  z               Toggle Zen column    c               /carry unfinished todos',
      '  / or Ctrl+k     Telescope search     u / Ctrl+r      Undo / Redo',
      '  :               Command line         Ctrl+s / :w     Save immediately',
      '  q / Ctrl+c      Save & quit          :emoji:         Auto-expands in INSERT',
      'Press Esc, ?, or q to close.',
    ].join('\n'),
  });
  helpOverlay.add(helpContent);

  renderer.root.add(rootBox);
  renderer.root.add(promptOverlay);
  renderer.root.add(searchOverlay);
  renderer.root.add(helpOverlay);

  // ── Helper Functions ──────────────────────────────────────────────────────
  function getDayNumber(dateStr) {
    const existing = state.days.find((d) => d.date === dateStr);
    if (existing && existing.dayNumber) return existing.dayNumber;
    const all = new Set(state.days.map((d) => d.date));
    all.add(dateStr);
    const sorted = [...all].sort((a, b) => a.localeCompare(b));
    return sorted.indexOf(dateStr) + 1;
  }

  function getChronologicalDates() {
    const today = getCurrentContext().date;
    return [...new Set([today, ...state.days.map((d) => d.date)])].sort((a, b) =>
      a.localeCompare(b)
    );
  }

  function setStatus(msg, tone = 'muted') {
    state.statusMsg = msg;
    state.statusTone = tone;
    updateCommandLine();
  }

  function applyZenLayout() {
    const w = Math.max(40, (renderer.width || 100) - 2);
    const avail = state.sidebarOpen ? Math.max(40, w - 28) : w;
    if (state.zenMode && avail > 76) {
      editorInner.width = Math.min(76, avail - 4);
    } else {
      editorInner.width = '100%';
    }
  }

  function setSidebarOpen(open) {
    state.sidebarOpen = Boolean(open);
    sidebarBox.visible = state.sidebarOpen;
    if (!state.sidebarOpen && state.mode === 'TREE') {
      setMode('NORMAL');
    }
    applyZenLayout();
    updateStatusbar();
  }

  function setMode(nextMode) {
    state.mode = nextMode;
    state.pendingG = false;
    state.pendingCtrlW = false;

    promptOverlay.visible = nextMode === 'PROMPT';
    searchOverlay.visible = nextMode === 'SEARCH';
    helpOverlay.visible = nextMode === 'HELP';

    const isCmd = nextMode === 'COMMAND';
    cmdMessage.visible = !isCmd;
    cmdPrefix.visible = isCmd;
    cmdInput.visible = isCmd;

    sidebarBox.borderColor = nextMode === 'TREE' ? THEME.slate : THEME.border;

    if (nextMode === 'INSERT') {
      treeSelect.blur();
      cmdInput.blur();
      searchInput.blur();
      editor.focus();
    } else if (nextMode === 'TREE') {
      editor.blur();
      cmdInput.blur();
      searchInput.blur();
      if (!state.sidebarOpen) setSidebarOpen(true);
      treeSelect.focus();
    } else if (nextMode === 'COMMAND') {
      editor.blur();
      treeSelect.blur();
      searchInput.blur();
      cmdInput.value = '';
      cmdInput.focus();
    } else if (nextMode === 'SEARCH') {
      editor.blur();
      treeSelect.blur();
      cmdInput.blur();
      searchInput.value = '';
      searchInput.focus();
    } else {
      editor.blur();
      treeSelect.blur();
      cmdInput.blur();
      searchInput.blur();
    }

    refreshBufferDecorations();
    updateStatusbar();
    updateCommandLine();
  }

  /**
   * Apply live Tree-sitter-inspired Markdown highlights, quote-card tints,
   * dusty wine-plum bookmark gutter signs, and cursorline highlight!
   */
  function refreshBufferDecorations() {
    const text = editor.plainText || '';
    const lines = text.split('\n');
    const cursorRow = editor.logicalCursor?.row ?? 0;
    const bookmarkedMap = mapBookmarkedLines(lines, state.bookmarks, state.activeDate);

    editor.clearAllHighlights();
    const signs = new Map();
    const colors = new Map();

    const headingId = syntaxStyle.getStyleId('heading');
    const commentId = syntaxStyle.getStyleId('comment');
    const todoOpenId = syntaxStyle.getStyleId('todoOpen');
    const todoDoneBoxId = syntaxStyle.getStyleId('todoDoneBox');
    const todoDoneTextId = syntaxStyle.getStyleId('todoDoneText');
    const quoteMarkerId = syntaxStyle.getStyleId('quoteMarker');
    const quoteTextId = syntaxStyle.getStyleId('quoteText');
    const dividerId = syntaxStyle.getStyleId('divider');
    const tsId = syntaxStyle.getStyleId('timestamp');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isBookmarked = bookmarkedMap.has(i);
      const isCursor = i === cursorRow && (state.mode === 'NORMAL' || state.mode === 'INSERT');

      // 1. Heading lines: ## Morning · 08:15 (or legacy <!-- started: 08:15 -->)
      const headMatch = line.match(/^(##\s+(?:Morning|Afternoon|Evening))(.*)$/);
      if (headMatch) {
        if (headingId !== null) {
          editor.addHighlight(i, { start: 0, end: headMatch[1].length, styleId: headingId });
        }
        if (headMatch[2] && commentId !== null) {
          editor.addHighlight(i, { start: headMatch[1].length, end: line.length, styleId: commentId });
        }
        signs.set(i, { after: '▌', afterColor: THEME.ochre });
        if (isCursor) colors.set(i, { gutter: THEME.bgControl, content: THEME.bgCursorLine });
        continue;
      }

      // 2. Divider lines: ─── 17:15 ─────────────────── (or --- <!-- at: 17:15 -->)
      const divMatch = line.match(/^(---+|\u2500{3,})(.*)$/);
      if (divMatch) {
        if (dividerId !== null) {
          editor.addHighlight(i, { start: 0, end: line.length, styleId: dividerId });
        }
        const timeM = line.match(/(\d{2}:\d{2})/);
        if (timeM && tsId !== null) {
          editor.addHighlight(i, {
            start: timeM.index,
            end: timeM.index + timeM[0].length,
            styleId: tsId,
          });
        }
        if (isCursor) colors.set(i, { gutter: THEME.bgControl, content: THEME.bgCursorLine });
        continue;
      }

      // 3. Todo lines: - [ ] / - [x]
      const todoMatch = line.match(/^(- \[([ xX])\])(\s*.*)$/);
      if (todoMatch) {
        const done = todoMatch[2].toLowerCase() === 'x';
        const boxId = done ? todoDoneBoxId : todoOpenId;
        if (boxId !== null) {
          editor.addHighlight(i, { start: 0, end: todoMatch[1].length, styleId: boxId });
        }
        if (done && todoDoneTextId !== null) {
          editor.addHighlight(i, {
            start: todoMatch[1].length,
            end: line.length,
            styleId: todoDoneTextId,
          });
        } else {
          addInlineMarkdownHighlights(editor, syntaxStyle, i, line, todoMatch[1].length);
        }
        if (isBookmarked) {
          signs.set(i, { after: '▎', afterColor: THEME.wine });
          colors.set(i, { gutter: THEME.bgBookmark, content: THEME.bgBookmark });
        } else if (isCursor) {
          colors.set(i, { gutter: THEME.bgControl, content: THEME.bgCursorLine });
        }
        continue;
      }

      // 4. Quote / Prompt card lines: > ...
      const quoteMatch = line.match(/^(>\s?)(.*)$/);
      if (quoteMatch) {
        if (quoteMarkerId !== null) {
          editor.addHighlight(i, { start: 0, end: quoteMatch[1].length, styleId: quoteMarkerId });
        }
        if (quoteTextId !== null && quoteMatch[2].length > 0) {
          editor.addHighlight(i, {
            start: quoteMatch[1].length,
            end: line.length,
            styleId: quoteTextId,
          });
        }
        signs.set(i, { after: '▎', afterColor: isBookmarked ? THEME.wine : THEME.ochre });
        colors.set(i, {
          gutter: isBookmarked ? THEME.bgBookmark : THEME.bgControl,
          content: isBookmarked ? THEME.bgBookmark : THEME.bgControl,
        });
        continue;
      }

      // 5. Regular prose lines
      addInlineMarkdownHighlights(editor, syntaxStyle, i, line, 0);
      if (isBookmarked) {
        signs.set(i, { after: '▎', afterColor: THEME.wine });
        colors.set(i, { gutter: THEME.bgBookmark, content: THEME.bgBookmark });
      } else if (isCursor) {
        colors.set(i, { gutter: THEME.bgControl, content: THEME.bgCursorLine });
      }
    }

    lineNumbers.setLineSigns(signs);
    lineNumbers.setLineColors(colors);
  }

  function updateStatusbar() {
    const ctx = getCurrentContext();
    const fmt = formatEditorialDate(state.activeDate);
    const dayNum = getDayNumber(state.activeDate);
    const text = editor.plainText || '';
    const lines = text.split('\n');
    const row = editor.logicalCursor?.row ?? 0;
    const col = editor.logicalCursor?.col ?? 0;
    const activePeriod = findPeriodAtLine(lines, row) || ctx.period;
    const words = countBufferWords(text);
    const pct = lines.length <= 1 ? 100 : Math.round(((row + 1) / lines.length) * 100);
    const dirtyFlag = state.dirty ? ' [+]' : '';
    const [yyyy, mm] = state.activeDate.split('-');

    // Bufferline
    activeTabText.content = ` DAY ${dayNum} · ${fmt.short}${dirtyFlag} `;
    filePathText.content = ` ${yyyy}/${mm}/${state.activeDate}.md`;
    tabRightText.content = `${ctx.period.toLowerCase()} ${ctx.time} ${state.zenMode ? '[ZEN]' : ''} `;

    // Lualine mode pill colors
    const modeStyles = {
      NORMAL: { bg: THEME.ochre, fg: THEME.bgFloor },
      INSERT: { bg: THEME.sage, fg: THEME.bgFloor },
      TREE: { bg: THEME.slate, fg: THEME.bgFloor },
      COMMAND: { bg: THEME.gold, fg: THEME.bgFloor },
      PROMPT: { bg: THEME.wine, fg: THEME.ink },
      SEARCH: { bg: THEME.teal, fg: THEME.bgFloor },
      HELP: { bg: THEME.muted, fg: THEME.bgFloor },
    };
    const ms = modeStyles[state.mode] || modeStyles.NORMAL;
    modePill.content = ` ${state.mode} `;
    modePill.bg = ms.bg;
    modePill.fg = ms.fg;

    const saveTag = state.saving ? 'saving…' : state.dirty ? 'unsaved' : 'saved';
    luaContext.content = ` DAY ${dayNum} · ${activePeriod} │ ${words}w │ ${saveTag}`;
    luaRight.content = `★ ${state.bookmarks.length} │ Ln ${row + 1}, Col ${col + 1} │ ${pct}% `;
  }

  function updateCommandLine() {
    if (state.mode === 'COMMAND') return;
    if (state.statusMsg) {
      const toneColor =
        state.statusTone === 'sage'
          ? THEME.sage
          : state.statusTone === 'ochre'
          ? THEME.ochre
          : state.statusTone === 'red'
          ? THEME.red
          : THEME.muted;
      cmdMessage.fg = toneColor;
      cmdMessage.content = ` ${state.statusMsg}`;
      return;
    }

    cmdMessage.fg = THEME.faint;
    if (state.mode === 'INSERT') {
      cmdMessage.content = ' -- INSERT --   Esc normal & save · Alt+T [HH:MM] · Ctrl+S save';
    } else if (state.mode === 'PROMPT') {
      cmdMessage.content = ' -- PROMPT --   j/k or ↑↓ / wheel step · Enter insert · Esc cancel';
    } else if (state.mode === 'SEARCH') {
      cmdMessage.content = ' -- TELESCOPE --   type query · ↑↓ select · Enter jump · Esc close';
    } else if (state.mode === 'TREE') {
      cmdMessage.content =
        state.treeTab === 'bookmarks'
          ? ' TREE (★)   j/k move · Enter jump · d delete · Tab Days · Esc buffer'
          : ' TREE (Days)   j/k move · Enter open · Tab ★ Bookmarks · Esc buffer';
    } else {
      cmdMessage.content =
        ' i edit · p /prompt · Space todo · b bookmark · / search · e tree · : cmd · ? help';
    }
  }

  function renderTreeOptions() {
    const bmLabel = state.bookmarks.length > 0 ? `★ ${state.bookmarks.length}` : '★';
    treeTabsLabel.content =
      state.treeTab === 'days' ? `[Days] ${bmLabel}` : `Days [${bmLabel}]`;
    treeFooter.content =
      state.treeTab === 'days' ? ' Tab ★ · Enter · e hide' : ' Tab Days · Enter · d del';

    const opts = [];
    if (state.treeTab === 'bookmarks') {
      if (state.bookmarks.length === 0) {
        opts.push({
          name: '(No bookmarks yet)',
          description: "Press 'b' on any line",
          value: null,
        });
      } else {
        for (const bm of state.bookmarks) {
          const fmt = formatEditorialDate(bm.date);
          const dayNum = getDayNumber(bm.date);
          const excerpt = bm.text.replace(/\s+/g, ' ').slice(0, 20);
          opts.push({
            name: `★ ${excerpt}`,
            description: `DAY ${dayNum} · ${fmt.dayMonth}${bm.period ? ` ${bm.period}` : ''}`,
            value: { kind: 'bookmark', bookmark: bm },
          });
        }
      }
    } else {
      const today = getCurrentContext().date;
      const days = [...state.days];
      if (!days.some((d) => d.date === today)) {
        days.unshift({ date: today, periods: [], periodTimes: {}, preview: '' });
      }
      for (const d of days) {
        const fmt = formatEditorialDate(d.date);
        const dayNum = d.dayNumber || getDayNumber(d.date);
        const isActive = d.date === state.activeDate;
        const marker = isActive ? '●' : '▸';
        const periodSummary = (d.periods || []).map((p) => p[0]).join('·') || 'empty';
        opts.push({
          name: `${marker} DAY ${dayNum} · ${fmt.dayMonth}`,
          description: `  ${fmt.dow}  [${periodSummary}]`,
          value: { kind: 'day', date: d.date },
        });
        if (isActive && d.periods && d.periods.length > 0) {
          d.periods.forEach((p, idx) => {
            const branch = idx === d.periods.length - 1 ? '└─' : '├─';
            const tm = d.periodTimes?.[p] || '';
            opts.push({
              name: `  ${branch} ${p}`,
              description: tm ? `     ${tm}` : '     section',
              value: { kind: 'period', date: d.date, period: p },
            });
          });
        }
      }
    }

    treeSelect.options = opts;
    if (state.treeTab === 'days') {
      const activeIdx = opts.findIndex(
        (o) => o.value?.kind === 'day' && o.value.date === state.activeDate
      );
      if (activeIdx >= 0) treeSelect.setSelectedIndex(activeIdx);
    }
  }

  // ── Data Loading & Saving ─────────────────────────────────────────────────
  async function loadDaysAndBookmarks() {
    const [daysData, bmData] = await Promise.all([
      safeApi('/api/days'),
      safeApi('/api/bookmarks'),
    ]);
    state.days = daysData.days || [];
    state.bookmarks = bmData.bookmarks || [];
    renderTreeOptions();
    refreshBufferDecorations();
    updateStatusbar();
  }

  async function loadDay(dateStr, { scrollToBottom = false, focusPeriod = null } = {}) {
    if (state.dirty) await saveNow();
    const day = await safeApi(`/api/journal/${dateStr}`);
    state.activeDate = day.date;
    const content = sectionsToBufferText(day.sections || []);

    state.lastSavedText = content;
    state.suppressContentChange = true;
    editor.setText(content);
    state.suppressContentChange = false;
    state.dirty = false;

    const lines = content.split('\n');
    if (focusPeriod) {
      const idx = lines.findIndex((l) => l.startsWith(`## ${focusPeriod}`));
      if (idx >= 0) editor.gotoLine(idx);
    } else if (scrollToBottom && lines.length > 0) {
      editor.gotoLine(lines.length - 1);
      editor.gotoLineEnd();
    } else {
      editor.gotoLine(0);
    }

    renderTreeOptions();
    refreshBufferDecorations();
    updateStatusbar();
  }

  function handleBufferEdit() {
    let text = editor.plainText || '';
    if (text === state.lastSavedText) {
      state.dirty = false;
      updateStatusbar();
      return;
    }

    // Auto-expand completed :shortcode: in INSERT mode
    const offset = editor.cursorOffset ?? 0;
    const before = text.slice(0, offset);
    const closed = before.match(/(^|\s):([a-z0-9_]+):$/i);
    if (closed) {
      const expanded = expandEmojis(`:${closed[2]}:`);
      if (expanded !== `:${closed[2]}:`) {
        const start = offset - closed[2].length - 2;
        const nextText = text.slice(0, start) + expanded + text.slice(offset);
        state.suppressContentChange = true;
        editor.replaceText(nextText);
        editor.cursorOffset = start + expanded.length;
        state.suppressContentChange = false;
        text = nextText;
      }
    }

    state.dirty = text !== state.lastSavedText;
    refreshBufferDecorations();
    updateStatusbar();
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      saveNow().catch(() => {});
    }, 600);
  }

  async function saveNow({ notify = false } = {}) {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    const text = editor.plainText || '';
    const sections = bufferTextToSections(text, state.activeDate);
    state.saving = true;
    updateStatusbar();
    try {
      await safeApi(`/api/journal/${state.activeDate}`, {
        method: 'POST',
        body: JSON.stringify({ sections, clientId: CLIENT_ID }),
      });
      state.lastSavedText = text;
      state.dirty = false;
      if (notify) {
        const w = countBufferWords(text);
        setStatus(`Wrote ${state.activeDate}.md (${w}w)`, 'sage');
      }
      const daysData = await safeApi('/api/days');
      state.days = daysData.days || [];
      renderTreeOptions();
    } catch (err) {
      setStatus(`Save failed: ${err.message}`, 'red');
    } finally {
      state.saving = false;
      updateStatusbar();
    }
  }

  function ensureLazySectionForToday() {
    const ctx = getCurrentContext();
    if (state.activeDate !== ctx.date) return false;
    const text = editor.plainText || '';
    const headingRe = new RegExp(`^##\\s+${ctx.period}\\b`, 'm');
    if (headingRe.test(text)) return false;

    const header = `## ${ctx.period} · ${ctx.time}\n`;
    const next = text.trim().length > 0 ? `${text.replace(/\n+$/, '')}\n\n${header}` : header;
    state.suppressContentChange = true;
    editor.replaceText(next);
    state.suppressContentChange = false;
    const lines = next.split('\n');
    editor.gotoLine(lines.length - 1);
    editor.gotoLineEnd();
    state.dirty = true;
    refreshBufferDecorations();
    return true;
  }

  // ── Editing Actions ───────────────────────────────────────────────────────
  function toggleTodoOnCurrentLine() {
    const text = editor.plainText || '';
    const lines = text.split('\n');
    const row = Math.min(editor.logicalCursor?.row ?? 0, lines.length - 1);
    const cur = lines[row] || '';

    if (/^- \[ \] /.test(cur)) {
      lines[row] = cur.replace(/^- \[ \] /, '- [x] ');
    } else if (/^- \[[xX]\] /.test(cur)) {
      lines[row] = cur.replace(/^- \[[xX]\] /, '- [ ] ');
    } else if (cur.trim() && !/^##\s/.test(cur)) {
      lines[row] = `- [ ] ${cur}`;
    } else {
      return;
    }

    const updated = lines.join('\n');
    state.suppressContentChange = true;
    editor.replaceText(updated);
    editor.gotoLine(row);
    state.suppressContentChange = false;
    state.dirty = true;
    refreshBufferDecorations();
    saveNow();
  }

  function insertTimestampAtCursor() {
    ensureLazySectionForToday();
    const stamp = `[${getCurrentContext().time}]\n`;
    editor.insertText(stamp);
    state.dirty = true;
    refreshBufferDecorations();
    setStatus(`Inserted ${stamp.trim()}`, 'ochre');
    saveNow();
  }

  function insertDividerAtCursor() {
    ensureLazySectionForToday();
    const ctx = getCurrentContext();
    const text = editor.plainText || '';
    const lines = text.split('\n');
    const row = Math.min(editor.logicalCursor?.row ?? 0, lines.length - 1);
    lines.splice(row + 1, 0, '', `─── ${ctx.time} ${'─'.repeat(28)}`, '');
    const updated = lines.join('\n');
    state.suppressContentChange = true;
    editor.replaceText(updated);
    editor.gotoLine(row + 3);
    state.suppressContentChange = false;
    state.dirty = true;
    refreshBufferDecorations();
    setStatus(`Inserted divider (${ctx.time})`, 'ochre');
    saveNow();
  }

  async function bookmarkCurrentLine() {
    const selected = editor.hasSelection() ? editor.getSelectedText().trim() : '';
    const lines = (editor.plainText || '').split('\n');
    const row = Math.min(editor.logicalCursor?.row ?? 0, lines.length - 1);
    const rawLine = (lines[row] || '').replace(/^>\s?/, '').replace(/^- \[[ xX]\]\s+/, '').trim();
    const text = selected || rawLine;
    if (!text || /^##\s+(Morning|Afternoon|Evening)\b/.test(lines[row] || '')) {
      setStatus('Move to a non-empty entry line to bookmark', 'muted');
      return;
    }

    const period = findPeriodAtLine(lines, row);
    try {
      const { bookmark } = await safeApi('/api/bookmarks', {
        method: 'POST',
        body: JSON.stringify({ text, date: state.activeDate, period }),
      });
      state.bookmarks.unshift(bookmark);
      renderTreeOptions();
      refreshBufferDecorations();
      updateStatusbar();
      setStatus('Saved ★ bookmark', 'sage');
    } catch (err) {
      setStatus(`Bookmark failed: ${err.message}`, 'red');
    }
  }

  async function carryUnfinishedTodos() {
    try {
      const data = await safeApi(
        `/api/journal/carry-candidates?before=${encodeURIComponent(state.activeDate)}`
      );
      const todos = data.todos || [];
      if (todos.length === 0) {
        setStatus('No unfinished tasks to carry over', 'muted');
        return;
      }

      ensureLazySectionForToday();
      const text = editor.plainText || '';
      const existingLower = text.toLowerCase();
      const fresh = todos.filter((t) => !existingLower.includes(t.text.toLowerCase()));
      if (fresh.length === 0) {
        setStatus('All unfinished tasks already present', 'muted');
        return;
      }

      const block = fresh.map((t) => `- [ ] ${t.text}`).join('\n');
      const next = text.trim() ? `${text.replace(/\n+$/, '')}\n${block}\n` : `${block}\n`;
      state.suppressContentChange = true;
      editor.replaceText(next);
      state.suppressContentChange = false;
      const lines = next.split('\n');
      editor.gotoLine(Math.max(0, lines.length - 2));
      state.dirty = true;
      refreshBufferDecorations();
      await saveNow();
      const srcLabel = data.sourceDayNumber ? `DAY ${data.sourceDayNumber}` : data.sourceDate;
      setStatus(`Carried ${fresh.length} task${fresh.length > 1 ? 's' : ''} from ${srcLabel}`, 'sage');
    } catch (err) {
      setStatus(`Carry failed: ${err.message}`, 'red');
    }
  }

  async function jumpToBookmark(bm) {
    if (bm.date !== state.activeDate) {
      await loadDay(bm.date);
    }
    const lines = (editor.plainText || '').split('\n');
    const lineIdx = findBookmarkLine(lines, bm);
    if (lineIdx >= 0) {
      editor.gotoLine(lineIdx);
      setStatus(`Jumped to ★ bookmark (Ln ${lineIdx + 1})`, 'sage');
    } else if (bm.period) {
      const pIdx = lines.findIndex((l) => l.startsWith(`## ${bm.period}`));
      if (pIdx >= 0) editor.gotoLine(pIdx);
      setStatus(`★ "${bm.text.slice(0, 48)}"`, 'ochre');
    }
    setMode('NORMAL');
  }

  async function navigateDay(delta) {
    const dates = getChronologicalDates();
    const idx = dates.indexOf(state.activeDate);
    const target = idx + delta;
    if (idx === -1 || target < 0 || target >= dates.length) return;
    await loadDay(dates[target]);
    setStatus(`Opened DAY ${getDayNumber(dates[target])}`, 'muted');
  }

  // ── /prompt Picker Modal ──────────────────────────────────────────────────
  function openPromptPicker() {
    state.promptDeck = shufflePrompts();
    state.promptIdx = 0;
    renderPromptModal();
    setMode('PROMPT');
  }

  function renderPromptModal() {
    const prompt = state.promptDeck[state.promptIdx] || '';
    promptBodyText.content = `\n${prompt}`;
    promptFooterText.content = `${state.promptIdx + 1} / ${state.promptDeck.length}   ↑↓ / j k step · Enter insert · Esc cancel`;
  }

  function confirmPrompt() {
    const chosen = state.promptDeck[state.promptIdx];
    if (!chosen) {
      setMode('NORMAL');
      return;
    }
    ensureLazySectionForToday();
    const text = editor.plainText || '';
    const lines = text.split('\n');
    const row = Math.min(editor.logicalCursor?.row ?? lines.length - 1, lines.length - 1);
    const insertLines = [`> ${chosen}`, '', ''];
    lines.splice(row + 1, 0, ...insertLines);
    const next = lines.join('\n');
    state.suppressContentChange = true;
    editor.replaceText(next);
    state.suppressContentChange = false;
    editor.gotoLine(row + 3);
    editor.gotoLineEnd();
    state.dirty = true;
    setMode('INSERT');
    setStatus('Prompt inserted — write below', 'sage');
    saveNow();
  }

  // ── Telescope Quick Jump / Search Modal ───────────────────────────────────
  async function updateSearchResults(query) {
    const q = String(query || '').trim();
    const opts = [];
    if (!q) {
      const today = getCurrentContext().date;
      const fmtToday = formatEditorialDate(today);
      opts.push({
        name: `● TODAY · DAY ${getDayNumber(today)}`,
        description: fmtToday.short,
        value: { kind: 'day', date: today },
      });
      for (const d of state.days.slice(0, 8)) {
        if (d.date === today) continue;
        const fmt = formatEditorialDate(d.date);
        opts.push({
          name: `▸ DAY ${d.dayNumber || getDayNumber(d.date)} · ${fmt.short}`,
          description: d.preview || (d.periods || []).join(', '),
          value: { kind: 'day', date: d.date },
        });
      }
      for (const bm of state.bookmarks.slice(0, 6)) {
        const fmt = formatEditorialDate(bm.date);
        opts.push({
          name: `★ ${bm.text.replace(/\s+/g, ' ').slice(0, 44)}`,
          description: `DAY ${getDayNumber(bm.date)} · ${fmt.dayMonth}`,
          value: { kind: 'bookmark', bookmark: bm },
        });
      }
    } else {
      const ql = q.toLowerCase();
      for (const bm of state.bookmarks) {
        if (bm.text.toLowerCase().includes(ql) || bm.date.includes(ql)) {
          const fmt = formatEditorialDate(bm.date);
          opts.push({
            name: `★ ${bm.text.replace(/\s+/g, ' ').slice(0, 44)}`,
            description: `DAY ${getDayNumber(bm.date)} · ${fmt.dayMonth}`,
            value: { kind: 'bookmark', bookmark: bm },
          });
        }
      }
      try {
        const data = await safeApi(`/api/search?q=${encodeURIComponent(q)}`);
        for (const hit of data.results || []) {
          const fmt = formatEditorialDate(hit.date);
          opts.push({
            name: `▸ DAY ${hit.dayNumber || getDayNumber(hit.date)} · ${fmt.short}`,
            description: hit.matches?.[0]?.text || (hit.periods || []).join(', '),
            value: {
              kind: 'day',
              date: hit.date,
              period: hit.matches?.[0]?.period || null,
            },
          });
        }
      } catch {
        // ignore transient errors
      }
    }

    if (opts.length === 0) {
      opts.push({ name: '(No matches)', description: 'Try yesterday, last wednesday, day 1…', value: null });
    }
    searchSelect.options = opts;
    searchSelect.setSelectedIndex(0);
  }

  async function executeSearchSelection() {
    const sel = searchSelect.getSelectedOption();
    const val = sel?.value;
    if (!val) {
      setMode('NORMAL');
      return;
    }
    if (val.kind === 'bookmark') {
      await jumpToBookmark(val.bookmark);
    } else {
      await loadDay(val.date, { focusPeriod: val.period || null });
      setMode('NORMAL');
    }
  }

  // ── Neovim :command Execution ─────────────────────────────────────────────
  let resolveExit;
  const donePromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  async function shutdown() {
    if (state.closed) return;
    state.closed = true;
    clearInterval(clockTimer);
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    if (state.searchTimer) {
      clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
    if (state.dirty) {
      await Promise.race([
        saveNow().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
    if (!renderer.isDestroyed) {
      renderer.destroy();
    }
    resolveExit();
  }

  async function executeCommand(raw) {
    const cmd = String(raw || '').trim().toLowerCase();
    setMode('NORMAL');
    if (!cmd) return;

    if (cmd === 'w' || cmd === 'write') {
      await saveNow({ notify: true });
    } else if (cmd === 'q' || cmd === 'quit' || cmd === 'q!') {
      await shutdown();
    } else if (cmd === 'wq' || cmd === 'x') {
      await saveNow();
      await shutdown();
    } else if (cmd === 'prompt' || cmd === 'p') {
      openPromptPicker();
    } else if (cmd === 'carry') {
      await carryUnfinishedTodos();
    } else if (cmd === 'time' || cmd === 'ts') {
      insertTimestampAtCursor();
    } else if (cmd === 'divider' || cmd === 'hr') {
      insertDividerAtCursor();
    } else if (cmd === 'todo') {
      toggleTodoOnCurrentLine();
    } else if (cmd === 'bookmark' || cmd === 'bm') {
      await bookmarkCurrentLine();
    } else if (cmd === 'bookmarks') {
      state.treeTab = 'bookmarks';
      renderTreeOptions();
      setMode('TREE');
    } else if (cmd === 'tree' || cmd === 'sidebar') {
      setSidebarOpen(!state.sidebarOpen);
    } else if (cmd === 'zen') {
      state.zenMode = !state.zenMode;
      applyZenLayout();
      setStatus(state.zenMode ? 'Zen reading column enabled' : 'Full split layout', 'muted');
    } else if (cmd === 'today') {
      await loadDay(getCurrentContext().date, { scrollToBottom: true });
    } else if (cmd === 'help' || cmd === 'h') {
      setMode('HELP');
    } else {
      setStatus(`Unknown command: :${cmd} (try :w, :q, :prompt, :carry, :help)`, 'red');
    }
  }

  // ── Component Events ──────────────────────────────────────────────────────
  treeSelect.on(SelectRenderableEvents.ITEM_SELECTED, async (_idx, opt) => {
    const val = opt?.value;
    if (!val) return;
    if (val.kind === 'bookmark') {
      await jumpToBookmark(val.bookmark);
    } else if (val.kind === 'period') {
      await loadDay(val.date, { focusPeriod: val.period });
      setMode('NORMAL');
    } else if (val.kind === 'day') {
      await loadDay(val.date);
      setMode('NORMAL');
    }
  });

  cmdInput.on(InputRenderableEvents.ENTER, (val) => {
    executeCommand(val);
  });

  searchInput.on(InputRenderableEvents.INPUT, (val) => {
    if (state.searchTimer) clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      updateSearchResults(val);
    }, 100);
  });

  searchInput.on(InputRenderableEvents.ENTER, () => {
    executeSearchSelection();
  });

  // Sync mouse click on editor into INSERT mode smoothly
  editor.on('focused', () => {
    if (state.mode === 'NORMAL' || state.mode === 'TREE') {
      state.mode = 'INSERT';
      sidebarBox.borderColor = THEME.border;
      refreshBufferDecorations();
      updateStatusbar();
      updateCommandLine();
    }
  });

  renderer.on('resize', () => {
    applyZenLayout();
  });

  renderer.on('destroy', () => {
    state.closed = true;
    clearInterval(clockTimer);
    if (state.saveTimer) clearTimeout(state.saveTimer);
    if (state.searchTimer) clearTimeout(state.searchTimer);
    resolveExit();
  });

  // ── Global Modal Keyboard Router ──────────────────────────────────────────
  renderer.keyInput.on('keypress', (key) => {
    if (state.closed) return;

    // Ctrl+C always saves & quits cleanly (legacy \x03, Kitty CSI u, modifyOtherKeys, Shift+Ctrl+C)
    const isCtrlC =
      key.raw === '\x03' ||
      key.sequence === '\x03' ||
      (key.ctrl && String(key.name || '').toLowerCase() === 'c');
    if (isCtrlC) {
      key.preventDefault();
      shutdown();
      return;
    }

    // Ctrl+S saves from any mode
    if (key.ctrl && String(key.name || '').toLowerCase() === 's') {
      key.preventDefault();
      saveNow({ notify: true });
      return;
    }

    // Clear transient message on next key press
    if (state.statusMsg) {
      state.statusMsg = '';
      updateCommandLine();
    }

    // 1. HELP Modal
    if (state.mode === 'HELP') {
      key.preventDefault();
      if (key.name === 'escape' || key.name === 'q' || key.sequence === '?') {
        setMode('NORMAL');
      }
      return;
    }

    // 2. PROMPT Picker Modal
    if (state.mode === 'PROMPT') {
      key.preventDefault();
      if (key.name === 'escape' || key.name === 'q') {
        setMode('NORMAL');
      } else if (key.name === 'down' || key.name === 'right' || key.name === 'j') {
        state.promptIdx = (state.promptIdx + 1) % state.promptDeck.length;
        renderPromptModal();
      } else if (key.name === 'up' || key.name === 'left' || key.name === 'k') {
        state.promptIdx = (state.promptIdx - 1 + state.promptDeck.length) % state.promptDeck.length;
        renderPromptModal();
      } else if (key.name === 'return' || key.name === 'enter') {
        confirmPrompt();
      }
      return;
    }

    // 3. SEARCH (Telescope) Modal
    if (state.mode === 'SEARCH') {
      if (key.name === 'escape') {
        key.preventDefault();
        setMode('NORMAL');
      } else if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        key.preventDefault();
        searchSelect.moveDown();
      } else if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        key.preventDefault();
        searchSelect.moveUp();
      }
      return;
    }

    // 4. COMMAND Line Mode
    if (state.mode === 'COMMAND') {
      if (key.name === 'escape') {
        key.preventDefault();
        setMode('NORMAL');
      }
      return;
    }

    // 5. INSERT Mode (let TextareaRenderable handle typing; intercept Esc & Alt+T)
    if (state.mode === 'INSERT') {
      if (key.name === 'escape') {
        key.preventDefault();
        setMode('NORMAL');
        if (state.dirty) saveNow();
        return;
      }
      if ((key.meta || key.option) && key.name === 't') {
        key.preventDefault();
        insertTimestampAtCursor();
        return;
      }
      return;
    }

    // 6. TREE Focus Mode (Neo-tree Explorer)
    if (state.mode === 'TREE') {
      if (key.name === 'escape' || key.name === 'l' || key.name === 'right') {
        key.preventDefault();
        setMode('NORMAL');
        return;
      }
      if (key.name === 'tab') {
        key.preventDefault();
        state.treeTab = state.treeTab === 'days' ? 'bookmarks' : 'days';
        renderTreeOptions();
        updateCommandLine();
        return;
      }
      if (key.name === 'e' || (key.ctrl && key.name === 'b')) {
        key.preventDefault();
        setSidebarOpen(false);
        return;
      }
      if (key.name === 'd' && state.treeTab === 'bookmarks') {
        key.preventDefault();
        const opt = treeSelect.getSelectedOption();
        const bm = opt?.value?.bookmark;
        if (bm) {
          safeApi(`/api/bookmarks/${encodeURIComponent(bm.id)}`, { method: 'DELETE' })
            .then(() => {
              state.bookmarks = state.bookmarks.filter((b) => b.id !== bm.id);
              renderTreeOptions();
              refreshBufferDecorations();
              updateStatusbar();
              setStatus('Removed bookmark', 'muted');
            })
            .catch(() => {});
        }
        return;
      }
      if (key.name === 'q') {
        key.preventDefault();
        shutdown();
        return;
      }
      if (key.sequence === '?') {
        key.preventDefault();
        setMode('HELP');
        return;
      }
      return;
    }

    // 7. NORMAL Mode (Neovim Motions & Journal Shortcuts)
    key.preventDefault();

    // Two-key sequences: gg and Ctrl+W h/l
    if (state.pendingCtrlW) {
      state.pendingCtrlW = false;
      if (key.name === 'h' || key.name === 'w') {
        setMode('TREE');
      } else if (key.name === 'l') {
        setMode('NORMAL');
      }
      return;
    }
    if (key.ctrl && key.name === 'w') {
      state.pendingCtrlW = true;
      return;
    }

    if (state.pendingG) {
      state.pendingG = false;
      if (key.name === 'g') {
        editor.gotoBufferHome();
        refreshBufferDecorations();
        updateStatusbar();
        return;
      }
    }
    if (key.name === 'g' && !key.shift) {
      state.pendingG = true;
      return;
    }
    if (key.name === 'g' && key.shift) {
      editor.gotoBufferEnd();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }

    // Navigation motions
    if (key.name === 'j' || key.name === 'down') {
      editor.moveCursorDown();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }
    if (key.name === 'k' || key.name === 'up') {
      editor.moveCursorUp();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }
    if (key.name === 'h' || key.name === 'left') {
      editor.moveCursorLeft();
      updateStatusbar();
      return;
    }
    if (key.name === 'l' || key.name === 'right') {
      editor.moveCursorRight();
      updateStatusbar();
      return;
    }
    if (key.name === 'w' && !key.ctrl) {
      editor.moveWordForward();
      updateStatusbar();
      return;
    }
    if (key.name === '0') {
      editor.gotoLineHome();
      updateStatusbar();
      return;
    }
    if (key.sequence === '$') {
      editor.gotoLineEnd();
      updateStatusbar();
      return;
    }
    if ((key.ctrl && key.name === 'd') || key.name === 'pagedown') {
      const step = Math.max(4, Math.floor((renderer.height || 24) / 2));
      for (let i = 0; i < step; i++) editor.moveCursorDown();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }
    if ((key.ctrl && key.name === 'u') || key.name === 'pageup') {
      const step = Math.max(4, Math.floor((renderer.height || 24) / 2));
      for (let i = 0; i < step; i++) editor.moveCursorUp();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }

    // Enter: jump after the latest entry with a blank line (`<ENTRY>\n\n[caret]`) and start writing
    if (key.name === 'return' || key.name === 'enter') {
      ensureLazySectionForToday();
      const text = editor.plainText || '';
      const trimmed = text.trimEnd();
      let next = text;

      if (trimmed.length === 0) {
        next = text;
      } else {
        const lastNonEmpty = trimmed.split('\n').pop() || '';
        const isBareHeading = /^##\s+(?:Morning|Afternoon|Evening)(?:\s*·\s*\d{2}:\d{2})?\s*$/.test(
          lastNonEmpty
        );
        if (isBareHeading) {
          next = `${trimmed}\n`;
        } else {
          next = `${trimmed}\n\n`;
        }
      }

      if (next !== text) {
        state.suppressContentChange = true;
        editor.replaceText(next);
        state.suppressContentChange = false;
      }
      editor.gotoBufferEnd();
      setMode('INSERT');
      return;
    }

    // Enter INSERT mode (i / a / o / O)
    if (key.name === 'i') {
      ensureLazySectionForToday();
      setMode('INSERT');
      return;
    }
    if (key.name === 'a') {
      ensureLazySectionForToday();
      editor.moveCursorRight();
      setMode('INSERT');
      return;
    }
    if (key.name === 'o' && !key.shift) {
      ensureLazySectionForToday();
      editor.gotoLineEnd();
      editor.newLine();
      setMode('INSERT');
      return;
    }
    if (key.name === 'o' && key.shift) {
      ensureLazySectionForToday();
      editor.gotoLineHome();
      editor.newLine();
      editor.moveCursorUp();
      setMode('INSERT');
      return;
    }

    // Undo / Redo
    if (key.name === 'u') {
      editor.undo();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }
    if (key.ctrl && key.name === 'r') {
      editor.redo();
      refreshBufferDecorations();
      updateStatusbar();
      return;
    }

    // Journal features
    if (key.name === 'space' || key.name === 'x') {
      toggleTodoOnCurrentLine();
      return;
    }
    if (key.name === 'p') {
      openPromptPicker();
      return;
    }
    if (key.name === 't') {
      insertTimestampAtCursor();
      return;
    }
    if (key.sequence === '-') {
      insertDividerAtCursor();
      return;
    }
    if (key.name === 'b' && !key.ctrl) {
      bookmarkCurrentLine();
      return;
    }
    if (key.name === 'c') {
      carryUnfinishedTodos();
      return;
    }
    if (key.sequence === '[') {
      navigateDay(-1);
      return;
    }
    if (key.sequence === ']') {
      navigateDay(1);
      return;
    }
    if (key.name === 'e' || (key.ctrl && key.name === 'b')) {
      setSidebarOpen(!state.sidebarOpen);
      return;
    }
    if (key.name === 'tab') {
      setMode('TREE');
      return;
    }
    if (key.name === 'z') {
      state.zenMode = !state.zenMode;
      applyZenLayout();
      setStatus(state.zenMode ? 'Zen column enabled' : 'Full Neovim split', 'muted');
      return;
    }
    if (key.sequence === '/' || (key.ctrl && key.name === 'k')) {
      setMode('SEARCH');
      updateSearchResults('');
      return;
    }
    if (key.sequence === ':') {
      setMode('COMMAND');
      return;
    }
    if (key.sequence === '?') {
      setMode('HELP');
      return;
    }
    if (key.name === 'r' && key.shift) {
      loadDaysAndBookmarks()
        .then(() => loadDay(state.activeDate))
        .then(() => setStatus('Reloaded from server', 'sage'))
        .catch(() => {});
      return;
    }
    if (key.name === 'q') {
      shutdown();
    }
  });

  // Live clock refresh every 15s
  const clockTimer = setInterval(() => {
    if (!state.closed) updateStatusbar();
  }, 15000);
  clockTimer.unref?.();

  // Initial Data Load
  await loadDaysAndBookmarks();
  await loadDay(state.activeDate, { scrollToBottom: true });
  applyZenLayout();
  setMode('NORMAL');

  return {
    state,
    editor,
    lineNumbers,
    setMode,
    openPromptPicker,
    executeCommand,
    shutdown,
    done: donePromise,
  };
}

// Run standalone when invoked via `bun bin/tui-opentui.js` or `node --experimental-ffi bin/tui-opentui.js`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const OPENTUI_UNAVAILABLE_EXIT = 78;
  let renderer;
  try {
    renderer = await createCliRenderer({
      exitOnCtrlC: false,
      exitSignals: ['SIGQUIT', 'SIGABRT', 'SIGHUP', 'SIGPIPE', 'SIGBUS'],
      backgroundColor: THEME.bgFloor,
      useMouse: true,
      screenMode: 'alternate-screen',
    });
  } catch (err) {
    console.error(err?.message || err);
    process.exit(OPENTUI_UNAVAILABLE_EXIT);
  }

  let activeApp = null;
  let signalTriggered = false;
  const onSignal = () => {
    if (signalTriggered) {
      if (!renderer.isDestroyed) renderer.destroy();
      process.exit(0);
    }
    signalTriggered = true;
    if (activeApp) {
      activeApp.shutdown().finally(() => process.exit(0));
    } else {
      if (!renderer.isDestroyed) renderer.destroy();
      process.exit(0);
    }
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (process.platform === 'win32') {
    process.on('SIGBREAK', onSignal);
  }

  try {
    activeApp = await mountJournalTui(renderer);
    await activeApp.done;
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (process.platform === 'win32') {
      process.removeListener('SIGBREAK', onSignal);
    }
    process.exit(0);
  } catch (err) {
    if (!renderer.isDestroyed) renderer.destroy();
    console.error(err?.message || err);
    process.exit(1);
  }
}
