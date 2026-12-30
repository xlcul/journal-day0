import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JOURNAL_PROMPTS, shufflePrompts } from '../public/journalPrompts.js';

describe('journalPrompts', () => {
  it('exports exactly 60 immutable prompts', () => {
    assert.equal(JOURNAL_PROMPTS.length, 60);
    assert.equal(Object.isFrozen(JOURNAL_PROMPTS), true);
    assert.equal(new Set(JOURNAL_PROMPTS).size, 60);
  });

  it('Fisher-Yates shuffles without mutating the source array', () => {
    const before = [...JOURNAL_PROMPTS];
    const s1 = shufflePrompts();
    const s2 = shufflePrompts();

    assert.deepEqual([...JOURNAL_PROMPTS], before);
    assert.equal(s1.length, 60);
    assert.deepEqual([...s1].sort(), [...JOURNAL_PROMPTS].sort());
    assert.notDeepEqual(s1, s2);
  });
});
