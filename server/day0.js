import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JournalStorage } from './storage.js';

export const DAY_MINUS_1_SYSTEM_PROMPT = `You are updating the "Day -1" context page of a personal journal after the user
has committed a new "Day 0" anchor document.

You will receive:
- PINNED_CONTEXT: User-authored notes kept above the divider. Treat as ground truth
  and steering lens. Never contradict, rewrite, or repeat it verbatim unless needed
  for flow.
- PREVIOUS_DAY_MINUS_1: Prior generated context (may contain manual user edits;
  respect the user's voice and any reframings they kept).
- OUTGOING_DAY_0: The retiring anchor document.
- EPOCH_ENTRIES: Journal entries from the closing stretch (passages marked ★ are
  bookmarked by the user and carry highest weight).
- NEW_DAY_0: The newly committed anchor document.
- CURRENT_DRAFT (optional): The current generated Day -1 text when the user is
  requesting a manual revision pass.
- EXTRA_INSTRUCTIONS (optional): One-off instructions from the user for this pass.

Guidelines:
1. Orient backward from NEW_DAY_0: capture the arc that led here, what shifted
   between OUTGOING_DAY_0 and NEW_DAY_0, and what prior context remains relevant.
2. Write in plain, grounded prose. Use light paragraph breaks or occasional minimal
   structure only when it improves readability—do not impose rigid headings, bullet
   templates, or recurring boilerplate sections.
3. Match the user's register: direct, understated, honest about friction, stalled
   ideas, or mood shifts. No therapy-speak, no cheerleading, no unsolicited advice.
4. Compress aggressively: favor durable patterns, turning points, retired loops,
   and open threads over chronological day-by-day recaps.
5. Evict noise: if an older goal or preoccupation no longer connects to
   PINNED_CONTEXT or NEW_DAY_0, reduce it to a brief trace or drop it.
6. Stay compact (~1–2 notebook screens / ~300–550 words) so Day -1 reads cleanly
   in a single sitting.
7. Output ONLY the text that goes below the divider in Day -1. Do not include
   preambles, markdown wrappers, or the Pinned section itself.
8. If EXTRA_INSTRUCTIONS is provided, apply it directly for this pass (tone,
   length, emphasis, additions, or omissions). If CURRENT_DRAFT is also provided,
   revise relative to it where requested while staying anchored to PINNED_CONTEXT
   and the epoch inputs. Never override PINNED_CONTEXT.`;

export function hashText(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDateKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function calendarDayNumber(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return NaN;
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
}

/**
 * Spec §1 virtual relative numbering for an entry timestamp against an epoch start.
 * Returns the signed DAY number (e.g. 1, 2, -2, -3). -1 is reserved for Day -1.
 */
export function getRelativeDayNumber(createdAt, epochStartedAt) {
  const created = createdAt instanceof Date ? createdAt : new Date(createdAt);
  const started = epochStartedAt instanceof Date ? epochStartedAt : new Date(epochStartedAt);
  if (Number.isNaN(created.getTime()) || Number.isNaN(started.getTime())) return null;
  const dayDiff = calendarDayNumber(created) - calendarDayNumber(started);
  if (created.getTime() >= started.getTime()) {
    return dayDiff + 1;
  }
  return dayDiff === 0 ? -2 : dayDiff - 1;
}

export function formatRelativeDayLabel(dayNumber) {
  if (dayNumber === null || dayNumber === undefined || Number.isNaN(dayNumber)) return 'DAY';
  if (dayNumber === -1) return 'DAY -1';
  if (dayNumber < 0) return `DAY ${dayNumber}`;
  return `DAY +${dayNumber}`;
}

function defaultState() {
  const emptyHash = hashText('');
  return {
    active_epoch_id: null,
    epochs: [],
    day0_state: {
      text: '',
      current_hash: emptyHash,
      committed_hash: emptyHash,
      acknowledged_hash: emptyHash,
      last_saved_before_dirty: '',
      last_edited_at: null,
    },
    day0_draft: {
      active: false,
      text: '',
      started_at: null,
      updated_at: null,
    },
    day_minus_1_state: {
      pinned_text: '',
      generated_text: '',
      generated_for_epoch_id: null,
      generated_raw_hash: null,
      status: 'synced',
      last_error: null,
      last_extra_instructions: null,
    },
    last_rollover: null,
  };
}

function mergeWithDefaults(loaded) {
  const base = defaultState();
  if (!loaded || typeof loaded !== 'object') return base;
  return {
    ...base,
    ...loaded,
    epochs: Array.isArray(loaded.epochs) ? loaded.epochs : [],
    day0_state: { ...base.day0_state, ...(loaded.day0_state || {}) },
    day0_draft: { ...base.day0_draft, ...(loaded.day0_draft || {}) },
    day_minus_1_state: {
      ...base.day_minus_1_state,
      ...(loaded.day_minus_1_state || {}),
    },
    last_rollover: loaded.last_rollover ?? null,
  };
}

function nextEpochId(epochs) {
  let max = 0;
  for (const ep of epochs || []) {
    const m = String(ep.id || '').match(/^ep_(\d+)$/);
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  return `ep_${String(max + 1).padStart(3, '0')}`;
}

function sectionTimestamp(dateStr, startedAt) {
  const [y, m, d] = String(dateStr || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  if (startedAt && /^\d{2}:\d{2}$/.test(startedAt)) {
    const [hh, mm] = startedAt.split(':').map(Number);
    return new Date(y, m - 1, d, hh, mm, 0, 0);
  }
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

function extractMessageText(payload) {
  if (!payload) return '';
  return String(payload);
}

export function defaultLlmGenerator() {
  return async ({ systemPrompt, userPrompt }) => {
    const apiKey =
      process.env.JOURNAL_LLM_API_KEY || process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || '';
    const rawBase =
      process.env.JOURNAL_LLM_API_URL ||
      process.env.OPENAI_BASE_URL ||
      'https://api.openai.com/v1';
    const model =
      process.env.JOURNAL_LLM_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';

    if (!apiKey && !process.env.JOURNAL_LLM_API_URL) {
      throw new Error(
        'LLM not configured: set JOURNAL_LLM_API_KEY (and optionally JOURNAL_LLM_API_URL / JOURNAL_LLM_MODEL)'
      );
    }

    const url = /\/chat\/completions\/?$/i.test(rawBase)
      ? rawBase
      : `${rawBase.replace(/\/+$/, '')}/chat/completions`;

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.4,
      }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `LLM request failed (${res.status}${res.statusText ? ` ${res.statusText}` : ''})${detail ? `: ${detail.slice(0, 300)}` : ''}`
      );
    }

    const data = await res.json();
    let content =
      data?.choices?.[0]?.message?.content ??
      data?.choices?.[0]?.text ??
      data?.content ??
      data?.response ??
      '';
    if (Array.isArray(content)) {
      content = content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
    }
    content = extractMessageText(content).trim();
    if (!content) throw new Error('LLM returned an empty response');

    const fenced = content.match(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i);
    if (fenced) content = fenced[1].trim();
    return content;
  };
}

export class Day0Manager {
  constructor({
    dataDir,
    storage = new JournalStorage(dataDir),
    generator = defaultLlmGenerator(),
    now = () => new Date(),
  }) {
    this.dataDir = path.resolve(dataDir);
    this.storage = storage;
    this.generator = generator;
    this.now = now;
    this.statePath = path.join(this.dataDir, 'day0-state.json');
    this.mutationQueue = Promise.resolve();
    this.loaded = false;
    this.loadPromise = null;
    this._state = null;
    this.generationSeq = 0;
    this.generationPromise = null;
    this.onUpdate = null;
  }

  emit(payload = {}) {
    try {
      this.onUpdate?.(payload);
    } catch {
      // listeners must never break persistence
    }
  }

  async ensureLoaded() {
    if (this.loaded) return this._state;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const raw = await fs.readFile(this.statePath, 'utf8');
          this._state = mergeWithDefaults(JSON.parse(raw));
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
          this._state = defaultState();
        }

        // A crash/restart during a one-shot generation must not leave a permanent spinner.
        if (this._state.day_minus_1_state.status === 'pending') {
          this._state.day_minus_1_state.status = 'failed';
          this._state.day_minus_1_state.last_error =
            this._state.day_minus_1_state.last_error || 'Generation was interrupted before completing.';
          await this.persistState(this._state);
        }
        this.loaded = true;
        return this._state;
      })().catch((err) => {
        this.loadPromise = null;
        throw err;
      });
    }
    return this.loadPromise;
  }

  cloneState() {
    return structuredClone(this._state);
  }

  async persistState(state) {
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.statePath}.tmp.${process.pid}.${Date.now().toString(36)}.${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await fs.rename(tmp, this.statePath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async mutate(fn) {
    const run = async () => {
      const state = await this.ensureLoaded();
      const result = await fn(state);
      await this.persistState(state);
      return result;
    };
    const current = this.mutationQueue.catch(() => {}).then(run);
    this.mutationQueue = current.catch(() => {});
    return current;
  }

  activeEpoch(state = this._state) {
    if (!state?.active_epoch_id) return null;
    return (state.epochs || []).find((ep) => ep.id === state.active_epoch_id) || null;
  }

  async getBookmarks() {
    try {
      return await this.storage.listBookmarks();
    } catch {
      return [];
    }
  }

  async extractEpochEntries(startISO, endISO, bookmarks = []) {
    const startMs = new Date(startISO).getTime();
    const endMs = endISO ? new Date(endISO).getTime() : Date.now();
    if (!Number.isFinite(startMs)) return { text: '(none)', days: 0, stars: 0 };

    const days = await this.storage.listDays();
    const matchedSections = [];
    const matchedDays = new Set();
    const matchedBookmarkIds = new Set();

    for (const day of days) {
      const full = await this.storage.readDay(day.date);
      for (const sec of full.sections || []) {
        const created = sectionTimestamp(day.date, sec.startedAt);
        if (!created) continue;
        const t = created.getTime();
        if (t < startMs || t >= endMs) continue;
        const dayBookmarks = bookmarks.filter(
          (bm) =>
            bm.date === day.date &&
            (!bm.period || bm.period === sec.period) &&
            String(bm.text || '').trim()
        );
        const rawLines = String(sec.content || '').split('\n');
        const lines = rawLines.map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          const hit = dayBookmarks.find((bm) => {
            const needle = String(bm.text || '').trim();
            const firstLine = needle.split('\n').map((l) => l.trim()).find(Boolean) || needle;
            return needle.includes(trimmed) || trimmed.includes(firstLine);
          });
          if (hit) {
            matchedBookmarkIds.add(hit.id);
            matchedDays.add(day.date);
            return `★ ${line}`;
          }
          return line;
        });
        matchedDays.add(day.date);
        matchedSections.push({
          date: day.date,
          period: sec.period,
          startedAt: sec.startedAt,
          created,
          content: lines.join('\n'),
        });
      }
    }

    if (matchedSections.length === 0) {
      return { text: '(none)', days: 0, stars: 0 };
    }

    matchedSections.sort((a, b) => a.created - b.created);
    const text = matchedSections
      .map((s) => {
        const stamp = s.startedAt ? ` · ${s.startedAt}` : '';
        return `[${s.date} · ${s.period}${stamp}]\n${s.content}`;
      })
      .join('\n\n');
    return { text, days: matchedDays.size, stars: matchedBookmarkIds.size };
  }

  async computeEpochStats(epoch, endISO = null, bookmarks = null) {
    if (!epoch) return { days: 0, stars: 0 };
    const bms = bookmarks || (await this.getBookmarks());
    const end = endISO || this.now().toISOString();
    const extracted = await this.extractEpochEntries(epoch.started_at, end, bms);
    return { days: extracted.days, stars: extracted.stars };
  }

  async getStatus() {
    await this.ensureLoaded();
    const state = this.cloneState();
    const active = this.activeEpoch(state);
    const bookmarks = await this.getBookmarks();
    const stats = active
      ? await this.computeEpochStats(active, this.now().toISOString(), bookmarks)
      : { days: 0, stars: 0 };
    const isBootstrap =
      !active || (state.epochs.length <= 1 && !state.last_rollover && !state.day_minus_1_state.generated_for_epoch_id);
    return {
      ...state,
      active_epoch: active,
      active_epoch_stats: stats,
      can_regenerate: Boolean(active && !isBootstrap),
      is_bootstrap: isBootstrap,
      generated_edited: Boolean(
        state.day_minus_1_state.generated_raw_hash &&
          hashText(state.day_minus_1_state.generated_text) !==
            state.day_minus_1_state.generated_raw_hash
      ),
    };
  }

  // ── Live Day 0 ────────────────────────────────────────────────────────────

  async saveDay0({ text }) {
    const nextText = String(text ?? '');
    const updated = await this.mutate(async (state) => {
      const nowISO = this.now().toISOString();
      const newHash = hashText(nextText);
      const d0 = state.day0_state;

      // Initial Day 0 (bootstrap): mint ep_001 without triggering generation.
      if (!state.active_epoch_id || state.epochs.length === 0) {
        const newEpoch = {
          id: nextEpochId(state.epochs),
          started_at: nowISO,
          closed_at: null,
          day0_at_start: nextText,
          day0_at_close: null,
          day_minus_1_snapshot: null,
        };
        state.epochs.push(newEpoch);
        state.active_epoch_id = newEpoch.id;
        d0.text = nextText;
        d0.current_hash = newHash;
        d0.committed_hash = newHash;
        d0.acknowledged_hash = newHash;
        d0.last_saved_before_dirty = nextText;
        d0.last_edited_at = nowISO;
        return;
      }

      const prevText = d0.text ?? '';
      if (nextText !== prevText) {
        if (d0.current_hash === d0.acknowledged_hash) {
          d0.last_saved_before_dirty = prevText;
        }
        d0.text = nextText;
        d0.current_hash = newHash;
        d0.last_edited_at = nowISO;
      }
    });
    this.emit({ reason: 'day0-saved' });
    return this.getStatus();
  }

  async acknowledgeDay0() {
    await this.mutate(async (state) => {
      state.day0_state.acknowledged_hash = state.day0_state.current_hash;
    });
    this.emit({ reason: 'day0-acknowledged' });
    return this.getStatus();
  }

  async rolloverLive() {
    const didRollover = await this.mutate(async (state) => {
      if (!state.active_epoch_id || state.epochs.length === 0) {
        throw new Error('No active epoch to roll over');
      }
      const active = this.activeEpoch(state);
      const outgoingText =
        state.day0_state.last_saved_before_dirty || active?.day0_at_start || state.day0_state.text;
      const newText = state.day0_state.text;
      return this.applyRollover(state, {
        outgoingDay0Text: outgoingText,
        newDay0Text: newText,
        clearDraft: false,
      });
    });
    this.emit({ reason: 'rollover' });
    if (didRollover) this.kickoffGeneration();
    return this.getStatus();
  }

  async startDraft() {
    await this.mutate(async (state) => {
      if (state.day0_draft.active) return;
      const nowISO = this.now().toISOString();
      state.day0_draft = {
        active: true,
        text: '',
        started_at: nowISO,
        updated_at: nowISO,
      };
    });
    this.emit({ reason: 'draft-started' });
    return this.getStatus();
  }

  async saveDraft({ text }) {
    await this.mutate(async (state) => {
      if (!state.day0_draft.active) throw new Error('No active Day 0 draft');
      state.day0_draft.text = String(text ?? '');
      state.day0_draft.updated_at = this.now().toISOString();
    });
    this.emit({ reason: 'draft-saved' });
    return this.getStatus();
  }

  async discardDraft() {
    await this.mutate(async (state) => {
      state.day0_draft = { active: false, text: '', started_at: null, updated_at: null };
    });
    this.emit({ reason: 'draft-discarded' });
    return this.getStatus();
  }

  async commitDraft() {
    const didRollover = await this.mutate(async (state) => {
      if (!state.day0_draft.active) throw new Error('No active Day 0 draft');
      const newText = String(state.day0_draft.text ?? '');
      if (!newText.trim()) throw new Error('Day 0 draft cannot be empty');
      const outgoingText = state.day0_state.text ?? '';
      return this.applyRollover(state, {
        outgoingDay0Text: outgoingText,
        newDay0Text: newText,
        clearDraft: true,
      });
    });
    this.emit({ reason: 'rollover' });
    if (didRollover) this.kickoffGeneration();
    return this.getStatus();
  }

  applyRollover(state, { outgoingDay0Text, newDay0Text, clearDraft }) {
    const nowDate = this.now();
    const nowISO = nowDate.toISOString();
    const d0 = state.day0_state;

    if (!state.active_epoch_id || state.epochs.length === 0) {
      const newEpoch = {
        id: nextEpochId(state.epochs),
        started_at: nowISO,
        closed_at: null,
        day0_at_start: newDay0Text,
        day0_at_close: null,
        day_minus_1_snapshot: null,
      };
      state.epochs.push(newEpoch);
      state.active_epoch_id = newEpoch.id;
      d0.text = newDay0Text;
      d0.current_hash = hashText(newDay0Text);
      d0.committed_hash = d0.current_hash;
      d0.acknowledged_hash = d0.current_hash;
      d0.last_saved_before_dirty = newDay0Text;
      d0.last_edited_at = nowISO;
      if (clearDraft) {
        state.day0_draft = { active: false, text: '', started_at: null, updated_at: null };
      }
      return false;
    }

    const outgoing = this.activeEpoch(state);
    outgoing.closed_at = nowISO;
    outgoing.day0_at_close = outgoingDay0Text;
    outgoing.day_minus_1_snapshot = {
      pinned_text: state.day_minus_1_state.pinned_text,
      generated_text: state.day_minus_1_state.generated_text,
    };

    const newEpoch = {
      id: nextEpochId(state.epochs),
      started_at: nowISO,
      closed_at: null,
      day0_at_start: newDay0Text,
      day0_at_close: null,
      day_minus_1_snapshot: null,
    };
    state.epochs.push(newEpoch);
    state.active_epoch_id = newEpoch.id;

    const newHash = hashText(newDay0Text);
    d0.text = newDay0Text;
    d0.current_hash = newHash;
    d0.committed_hash = newHash;
    d0.acknowledged_hash = newHash;
    d0.last_saved_before_dirty = newDay0Text;
    d0.last_edited_at = nowISO;

    if (clearDraft) {
      state.day0_draft = { active: false, text: '', started_at: null, updated_at: null };
    }

    const startedMs = new Date(outgoing.started_at).getTime();
    const nowMs = nowDate.getTime();
    const previousActiveDayOffset = Number.isFinite(startedMs)
      ? Math.max(0, calendarDayNumber(nowDate) - calendarDayNumber(new Date(outgoing.started_at)) + 1)
      : 0;
    state.last_rollover = {
      previous_epoch_id: outgoing.id,
      previous_active_day_offset: previousActiveDayOffset,
      completed_at: nowISO,
    };
    void nowMs;

    state.day_minus_1_state.status = 'pending';
    state.day_minus_1_state.last_error = null;
    state.day_minus_1_state.last_extra_instructions = null;
    return true;
  }

  // ── Day -1 generation ─────────────────────────────────────────────────────

  async buildGenerationInputs({ extraInstructions }) {
    const state = this.cloneState();
    const active = this.activeEpoch(state);
    if (!active) throw new Error('No active Day 0 epoch');

    const bookmarks = await this.getBookmarks();
    const previousEpochId = state.last_rollover?.previous_epoch_id || null;
    const previousEpoch = previousEpochId
      ? state.epochs.find((ep) => ep.id === previousEpochId) || null
      : null;
    const dm1 = state.day_minus_1_state;
    const isRevision = dm1.generated_for_epoch_id === active.id;

    let epochEntriesText = '(none)';
    let outgoingDay0 = previousEpoch?.day0_at_close ?? active.day0_at_start ?? '';
    let previousDayMinus1 = previousEpoch?.day_minus_1_snapshot?.generated_text ?? '';
    if (previousEpoch) {
      const extracted = await this.extractEpochEntries(
        previousEpoch.started_at,
        active.started_at,
        bookmarks
      );
      epochEntriesText = extracted.text;
    } else if (active) {
      const extracted = await this.extractEpochEntries(active.started_at, null, bookmarks);
      epochEntriesText = extracted.text;
      outgoingDay0 = active.day0_at_start || state.day0_state.text || '';
    }

    return {
      epochId: active.id,
      isRevision,
      inputs: {
        PINNED_CONTEXT: dm1.pinned_text || '',
        PREVIOUS_DAY_MINUS_1: previousDayMinus1 || '',
        OUTGOING_DAY_0: outgoingDay0 || '',
        EPOCH_ENTRIES: epochEntriesText,
        NEW_DAY_0: state.day0_state.text || active.day0_at_start || '',
        CURRENT_DRAFT: isRevision ? dm1.generated_text || '' : null,
        EXTRA_INSTRUCTIONS: extraInstructions || null,
      },
    };
  }

  buildUserPrompt(inputs) {
    const parts = [
      `PINNED_CONTEXT:\n${inputs.PINNED_CONTEXT || '(empty)'}`,
      `PREVIOUS_DAY_MINUS_1:\n${inputs.PREVIOUS_DAY_MINUS_1 || '(empty)'}`,
      `OUTGOING_DAY_0:\n${inputs.OUTGOING_DAY_0 || '(empty)'}`,
      `EPOCH_ENTRIES:\n${inputs.EPOCH_ENTRIES || '(none)'}`,
      `NEW_DAY_0:\n${inputs.NEW_DAY_0 || '(empty)'}`,
    ];
    if (inputs.CURRENT_DRAFT !== null && inputs.CURRENT_DRAFT !== undefined) {
      parts.push(`CURRENT_DRAFT:\n${inputs.CURRENT_DRAFT || '(empty)'}`);
    }
    if (inputs.EXTRA_INSTRUCTIONS) {
      parts.push(`EXTRA_INSTRUCTIONS:\n${inputs.EXTRA_INSTRUCTIONS}`);
    }
    return parts.join('\n\n');
  }

  kickoffGeneration({ extraInstructions = null, reason = 'rollover' } = {}) {
    const seq = ++this.generationSeq;
    const promise = this.runGeneration({ seq, extraInstructions, reason }).catch(() => {});
    this.generationPromise = promise;
    return promise;
  }

  async runGeneration({ seq, extraInstructions, reason }) {
    let targetEpochId = null;
    try {
      const prepared = await this.buildGenerationInputs({ extraInstructions });
      targetEpochId = prepared.epochId;
      const userPrompt = this.buildUserPrompt(prepared.inputs);
      const response = await this.generator({
        systemPrompt: DAY_MINUS_1_SYSTEM_PROMPT,
        userPrompt,
        inputs: prepared.inputs,
      });
      const cleaned = String(response ?? '').trim();
      if (!cleaned) throw new Error('LLM returned an empty response');

      await this.mutate(async (state) => {
        if (seq !== this.generationSeq) return;
        if (state.active_epoch_id !== targetEpochId) return;
        const dm1 = state.day_minus_1_state;
        dm1.generated_text = cleaned;
        dm1.generated_for_epoch_id = targetEpochId;
        dm1.generated_raw_hash = hashText(cleaned);
        dm1.status = 'synced';
        dm1.last_error = null;
        dm1.last_extra_instructions = null;
      });
      this.emit({ reason: `generated:${reason}` });
    } catch (err) {
      const message = err?.message ? String(err.message) : 'Generation failed';
      try {
        await this.mutate(async (state) => {
          if (seq !== this.generationSeq) return;
          if (targetEpochId && state.active_epoch_id !== targetEpochId) return;
          const dm1 = state.day_minus_1_state;
          dm1.status = 'failed';
          dm1.last_error = message;
          if (extraInstructions) dm1.last_extra_instructions = extraInstructions;
        });
      } catch {
        // ignore secondary persistence failure
      }
      this.emit({ reason: `generation-failed:${reason}` });
    }
    if (seq === this.generationSeq) {
      this.generationPromise = null;
    }
  }

  async waitForGeneration() {
    if (!this.generationPromise) return;
    await this.generationPromise;
    // allow the final mutation/persist to complete
    await this.mutationQueue.catch(() => {});
  }

  // ── Day -1 editing & manual regenerate ────────────────────────────────────

  async saveDayMinus1({ pinned_text, generated_text }) {
    const hasPinned = pinned_text !== undefined && pinned_text !== null;
    const hasGenerated = generated_text !== undefined && generated_text !== null;
    await this.mutate(async (state) => {
      const dm1 = state.day_minus_1_state;
      if (hasPinned) dm1.pinned_text = String(pinned_text);
      if (hasGenerated) dm1.generated_text = String(generated_text);
    });
    this.emit({ reason: 'day-minus-1-saved' });
    return this.getStatus();
  }

  async regenerateDayMinus1({ extra_instructions = '' } = {}) {
    const cleanedExtra = String(extra_instructions ?? '').trim();
    let allowed = false;
    await this.mutate(async (state) => {
      const active = this.activeEpoch(state);
      if (!active) throw new Error('No active Day 0 epoch');
      if (!state.last_rollover) {
        throw new Error('Day -1 cannot be generated before the first Day 0 rollover');
      }
      allowed = true;
      const dm1 = state.day_minus_1_state;
      dm1.status = 'pending';
      dm1.last_error = null;
      dm1.last_extra_instructions = cleanedExtra || null;
    });
    if (!allowed) throw new Error('Day -1 regeneration unavailable');
    this.emit({ reason: 'regenerate-started' });
    this.kickoffGeneration({
      extraInstructions: cleanedExtra || null,
      reason: 'manual',
    });
    return this.getStatus();
  }

  async listEpochs() {
    await this.ensureLoaded();
    return this.cloneState().epochs.slice().reverse();
  }
}
