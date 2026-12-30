import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JournalStorage } from '../server/storage.js';
import {
  Day0Manager,
  DAY_MINUS_1_SYSTEM_PROMPT,
  getRelativeDayNumber,
  hashText,
} from '../server/day0.js';
import { createApp } from '../server/index.js';

function makeClock(iso = '2026-12-30T12:00:00.000Z') {
  let current = new Date(iso);
  const now = () => new Date(current.getTime());
  now.set = (next) => {
    current = new Date(next);
  };
  return now;
}

describe('Day 0 / Day -1 relative numbering', () => {
  it('maps timestamps before and after epoch start with -1 reserved', () => {
    const started = new Date(2026, 11, 30, 23, 8); // local Dec 30 23:08
    assert.equal(getRelativeDayNumber(new Date(2026, 11, 30, 23, 8), started), 1);
    assert.equal(getRelativeDayNumber(new Date(2026, 11, 30, 23, 30), started), 1);
    assert.equal(getRelativeDayNumber(new Date(2026, 11, 31, 9, 0), started), 2);
    assert.equal(getRelativeDayNumber(new Date(2026, 11, 30, 10, 0), started), -2);
    assert.equal(getRelativeDayNumber(new Date(2026, 11, 29, 10, 0), started), -2);
    assert.equal(getRelativeDayNumber(new Date(2026, 11, 28, 10, 0), started), -3);
  });
});

describe('Day0Manager rollover lifecycle', () => {
  let tmpDir;
  let storage;
  let clock;
  let generatorCalls;
  let generatorImpl;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-day0-test-'));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function freshManager(startISO = '2026-12-30T12:00:00.000Z') {
    clock = makeClock(startISO);
    generatorCalls = [];
    generatorImpl = async ({ systemPrompt, userPrompt, inputs }) => {
      generatorCalls.push({ systemPrompt, userPrompt, inputs });
      return 'Generated context for the new epoch.';
    };
    storage = new JournalStorage(tmpDir);
    return new Day0Manager({
      dataDir: tmpDir,
      storage,
      generator: (args) => generatorImpl(args),
      now: clock,
    });
  }

  it('bootstraps ep_001 without generation and archives snapshots on rollover', async () => {
    await fs.rm(path.join(tmpDir, 'day0-state.json'), { force: true });
    const manager = await freshManager();

    // Initial Day 0 via draft commit: bootstrap, no generation.
    let state = await manager.getStatus();
    assert.equal(state.epochs.length, 0);
    assert.equal(state.is_bootstrap, true);
    assert.equal(state.can_regenerate, false);

    await manager.startDraft();
    await manager.saveDraft({ text: 'Baseline one' });
    state = await manager.commitDraft();
    assert.equal(state.epochs.length, 1);
    assert.equal(state.active_epoch_id, 'ep_001');
    assert.equal(state.epochs[0].day0_at_start, 'Baseline one');
    assert.equal(state.day0_state.text, 'Baseline one');
    assert.equal(state.day_minus_1_state.status, 'synced');
    assert.equal(state.last_rollover, null);
    assert.equal(state.can_regenerate, false);
    assert.equal(generatorCalls.length, 0);

    // Pinned + manually edited generated text on Day -1.
    await manager.saveDayMinus1({
      pinned_text: 'Keep it grounded.',
      generated_text: 'Manual generated notes',
    });

    // Write an entry + ★ bookmark during the outgoing epoch.
    const entryTime = new Date('2026-12-31T09:00:00.000Z');
    await storage.appendEntry({
      text: 'Worked on the journal app',
      withTimestamp: true,
      dateOverride: '2026-12-31',
      periodOverride: 'Morning',
      now: entryTime,
    });
    await storage.addBookmark({
      text: 'Worked on the journal app',
      date: '2026-12-31',
      period: 'Morning',
    });

    // Edit live Day 0 in place; first edit snapshots previous text.
    clock.set('2027-01-01T10:00:00.000Z');
    state = await manager.saveDay0({ text: 'Baseline two draft' });
    assert.equal(state.day0_state.last_saved_before_dirty, 'Baseline one');
    assert.notEqual(state.day0_state.current_hash, state.day0_state.committed_hash);
    assert.notEqual(state.day0_state.current_hash, state.day0_state.acknowledged_hash);

    state = await manager.saveDay0({ text: 'Baseline two' });
    assert.equal(state.day0_state.last_saved_before_dirty, 'Baseline one');

    // Keep Current Epoch acknowledges the hash, amber dot remains.
    state = await manager.acknowledgeDay0();
    assert.equal(state.day0_state.acknowledged_hash, state.day0_state.current_hash);
    assert.notEqual(state.day0_state.current_hash, state.day0_state.committed_hash);

    // Promote current live Day 0 to new epoch.
    state = await manager.rolloverLive();
    assert.equal(state.epochs.length, 2);
    assert.equal(state.active_epoch_id, 'ep_002');
    assert.equal(state.day_minus_1_state.status, 'pending');
    const ep1 = state.epochs.find((e) => e.id === 'ep_001');
    assert.equal(ep1.closed_at, '2027-01-01T10:00:00.000Z');
    assert.equal(ep1.day0_at_close, 'Baseline one');
    assert.deepEqual(ep1.day_minus_1_snapshot, {
      pinned_text: 'Keep it grounded.',
      generated_text: 'Manual generated notes',
    });
    const ep2 = state.epochs.find((e) => e.id === 'ep_002');
    assert.equal(ep2.day0_at_start, 'Baseline two');
    assert.equal(state.last_rollover.previous_epoch_id, 'ep_001');
    assert.equal(state.day0_state.current_hash, hashText('Baseline two'));
    assert.equal(state.day0_state.committed_hash, hashText('Baseline two'));

    await manager.waitForGeneration();
    state = await manager.getStatus();
    assert.equal(state.day_minus_1_state.status, 'synced');
    assert.equal(state.day_minus_1_state.generated_text, 'Generated context for the new epoch.');
    assert.equal(state.day_minus_1_state.generated_for_epoch_id, 'ep_002');
    assert.equal(
      state.day_minus_1_state.generated_raw_hash,
      hashText('Generated context for the new epoch.')
    );
    assert.equal(state.can_regenerate, true);
    assert.equal(generatorCalls.length, 1);

    const call = generatorCalls[0];
    assert.equal(call.systemPrompt, DAY_MINUS_1_SYSTEM_PROMPT);
    assert.equal(call.inputs.PINNED_CONTEXT, 'Keep it grounded.');
    assert.equal(call.inputs.PREVIOUS_DAY_MINUS_1, 'Manual generated notes');
    assert.equal(call.inputs.OUTGOING_DAY_0, 'Baseline one');
    assert.equal(call.inputs.NEW_DAY_0, 'Baseline two');
    assert.equal(call.inputs.CURRENT_DRAFT, null);
    assert.equal(call.inputs.EXTRA_INSTRUCTIONS, null);
    assert.match(call.inputs.EPOCH_ENTRIES, /★ .*Worked on the journal app/);
  });

  it('preserves extra instructions across failed retries and revises current draft', async () => {
    const manager = await freshManager('2027-01-02T10:00:00.000Z');
    // Use existing state file from previous test; add new draft + commit.
    await manager.startDraft();
    await manager.saveDraft({ text: 'Baseline three' });
    generatorImpl = async () => {
      throw new Error('network down');
    };
    let state = await manager.commitDraft();
    assert.equal(state.day0_draft.active, false);
    await manager.waitForGeneration();
    state = await manager.getStatus();
    assert.equal(state.day_minus_1_state.status, 'failed');
    assert.match(state.day_minus_1_state.last_error, /network down/);
    assert.equal(
      state.day_minus_1_state.generated_text,
      'Generated context for the new epoch.'
    );

    // Retry with extra instructions fails; instructions preserved for next retry.
    generatorImpl = async () => {
      throw new Error('still offline');
    };
    await manager.regenerateDayMinus1({ extra_instructions: 'Keep it shorter' });
    await manager.waitForGeneration();
    state = await manager.getStatus();
    assert.equal(state.day_minus_1_state.status, 'failed');
    assert.equal(state.day_minus_1_state.last_extra_instructions, 'Keep it shorter');

    // Successful regenerate receives current draft + extra instructions and clears flags.
    generatorCalls = [];
    generatorImpl = async (args) => {
      generatorCalls.push(args);
      return 'Tightened context.';
    };
    state = await manager.regenerateDayMinus1({ extra_instructions: 'Keep it shorter' });
    assert.equal(state.day_minus_1_state.status, 'pending');
    await manager.waitForGeneration();
    state = await manager.getStatus();
    assert.equal(state.day_minus_1_state.status, 'synced');
    assert.equal(state.day_minus_1_state.generated_text, 'Tightened context.');
    assert.equal(state.day_minus_1_state.last_error, null);
    assert.equal(state.day_minus_1_state.last_extra_instructions, null);

    const inputs = generatorCalls[0].inputs;
    assert.equal(inputs.EXTRA_INSTRUCTIONS, 'Keep it shorter');
    assert.equal(inputs.CURRENT_DRAFT, null);
    assert.equal(inputs.PREVIOUS_DAY_MINUS_1, 'Generated context for the new epoch.');
    assert.equal(inputs.OUTGOING_DAY_0, 'Baseline two');
    assert.equal(inputs.NEW_DAY_0, 'Baseline three');

    // Re-running an already-synced page now supplies CURRENT_DRAFT for targeted revision.
    generatorCalls = [];
    generatorImpl = async (args) => {
      generatorCalls.push(args);
      return 'Tightened context v2.';
    };
    await manager.regenerateDayMinus1({ extra_instructions: 'Tighten paragraph two' });
    await manager.waitForGeneration();
    state = await manager.getStatus();
    assert.equal(state.day_minus_1_state.generated_text, 'Tightened context v2.');
    const revisionInputs = generatorCalls[0].inputs;
    assert.equal(revisionInputs.CURRENT_DRAFT, 'Tightened context.');
    assert.equal(revisionInputs.EXTRA_INSTRUCTIONS, 'Tighten paragraph two');
  });

  it('detects user-edited generated prose and persists state atomically', async () => {
    const manager = await freshManager('2027-01-03T10:00:00.000Z');
    let state = await manager.saveDayMinus1({
      generated_text: 'Manually refined below divider',
    });
    assert.equal(state.generated_edited, true);
    const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'day0-state.json'), 'utf8'));
    assert.equal(raw.day_minus_1_state.generated_text, 'Manually refined below divider');
    const leftovers = (await fs.readdir(tmpDir)).filter((name) => name.includes('.tmp.'));
    assert.deepEqual(leftovers, []);
  });
});

describe('Day 0 REST API', () => {
  let tmpDir;
  let server;
  let baseUrl;
  let manager;
  let generatorCalls;
  let generatorImpl;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-day0-api-'));
    generatorCalls = [];
    generatorImpl = async () => 'API generated day -1';
    const appBundle = createApp({
      dataDir: tmpDir,
      day0Generator: async (args) => {
        generatorCalls.push(args);
        return generatorImpl(args);
      },
      now: makeClock('2026-12-30T12:00:00.000Z'),
    });
    manager = appBundle.day0;
    await new Promise((resolve) => {
      server = appBundle.app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves Day 0 endpoints and performs a draft rollover', async () => {
    let res = await fetch(`${baseUrl}/api/day0`);
    assert.equal(res.status, 200);
    let state = await res.json();
    assert.equal(state.epochs.length, 0);

    res = await fetch(`${baseUrl}/api/day0/draft`, { method: 'POST' });
    assert.equal(res.status, 200);
    state = await res.json();
    assert.equal(state.day0_draft.active, true);

    res = await fetch(`${baseUrl}/api/day0/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First anchor' }),
    });
    state = await res.json();
    assert.equal(state.day0_draft.text, 'First anchor');

    res = await fetch(`${baseUrl}/api/day0/draft/commit`, { method: 'POST' });
    assert.equal(res.status, 200);
    state = await res.json();
    assert.equal(state.active_epoch_id, 'ep_001');
    assert.equal(state.day0_draft.active, false);
    assert.equal(generatorCalls.length, 0);

    // Day -1 regeneration disabled before first rollover.
    res = await fetch(`${baseUrl}/api/day-minus-1/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);

    // Start second draft and commit -> triggers background generation.
    await fetch(`${baseUrl}/api/day0/draft`, { method: 'POST' });
    await fetch(`${baseUrl}/api/day0/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Second anchor' }),
    });
    res = await fetch(`${baseUrl}/api/day0/draft/commit`, { method: 'POST' });
    state = await res.json();
    assert.equal(state.active_epoch_id, 'ep_002');
    assert.equal(state.day_minus_1_state.status, 'pending');

    await manager.waitForGeneration();
    state = await (await fetch(`${baseUrl}/api/day0`)).json();
    assert.equal(state.day_minus_1_state.status, 'synced');
    assert.equal(state.day_minus_1_state.generated_text, 'API generated day -1');

    // Save Day -1 pinned/generated directly.
    res = await fetch(`${baseUrl}/api/day-minus-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned_text: 'Rules', generated_text: 'Edited generated' }),
    });
    state = await res.json();
    assert.equal(state.day_minus_1_state.pinned_text, 'Rules');
    assert.equal(state.generated_edited, true);

    const epochs = await (await fetch(`${baseUrl}/api/epochs`)).json();
    assert.equal(epochs.epochs.length, 2);
    assert.equal(epochs.epochs[0].id, 'ep_002');
    assert.equal(epochs.epochs[1].day0_at_close, 'First anchor');
  });
});
