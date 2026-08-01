import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_TPS_WINDOW_SIZE,
  formatThemedTpsStatus,
  formatTpsStatus,
  getModelKey,
  ModelTpsTracker,
  parseModelTpsWindowSize,
  type ModelTpsCompletion,
} from '../src/index.ts';

function completeSample(
  tracker: ModelTpsTracker,
  provider: string,
  model: string,
  outputTokens: number,
  startedAtMs: number,
  durationMs: number,
  stopReason = 'stop'
): boolean {
  tracker.startRequest(provider, model, startedAtMs);
  return tracker.completeRequest({
    provider,
    model,
    outputTokens,
    stopReason,
    endedAtMs: startedAtMs + durationMs,
  });
}

function completion(
  overrides: Partial<ModelTpsCompletion> = {}
): ModelTpsCompletion {
  return {
    provider: 'openai',
    model: 'gpt-5',
    outputTokens: 10,
    stopReason: 'stop',
    endedAtMs: 1_000,
    ...overrides,
  };
}

test('defaults an unset window configuration to five samples', () => {
  assert.equal(parseModelTpsWindowSize(undefined), DEFAULT_TPS_WINDOW_SIZE);
  assert.equal(new ModelTpsTracker().windowSize, DEFAULT_TPS_WINDOW_SIZE);
});

test('accepts positive safe integer window configurations', () => {
  assert.equal(parseModelTpsWindowSize('1'), 1);
  assert.equal(parseModelTpsWindowSize('3'), 3);
  assert.equal(
    parseModelTpsWindowSize('9007199254740991'),
    Number.MAX_SAFE_INTEGER
  );
  assert.equal(new ModelTpsTracker(1).windowSize, 1);
});

test('rejects invalid window configurations', () => {
  for (const value of [
    '0',
    '-1',
    '1.5',
    'NaN',
    'Infinity',
    '9007199254740992',
    'not-a-number',
  ]) {
    assert.throws(
      () => parseModelTpsWindowSize(value),
      /MODEL_TPS_WINDOW_SIZE must be a positive safe integer/
    );
  }

  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => new ModelTpsTracker(value),
      /TPS window size must be a positive safe integer/
    );
  }
});

test('uses weighted output tokens over total duration', () => {
  const tracker = new ModelTpsTracker();
  completeSample(tracker, 'openai', 'gpt-5', 10, 0, 1_000);
  completeSample(tracker, 'openai', 'gpt-5', 1_000, 2_000, 10_000);

  const snapshot = tracker.snapshot(getModelKey('openai', 'gpt-5'));

  assert.equal(snapshot.sampleCount, 2);
  assert.ok(snapshot.tokensPerSecond !== undefined);
  assert.ok(
    Math.abs(snapshot.tokensPerSecond - 91.81818181818181) < 0.000000001
  );
  assert.notEqual(snapshot.tokensPerSecond, 55);
});

test('accepts a sample whose duration is exactly 100 milliseconds', () => {
  const tracker = new ModelTpsTracker();

  assert.equal(completeSample(tracker, 'openai', 'gpt-5', 10, 0, 100), true);
  assert.deepEqual(tracker.snapshot(getModelKey('openai', 'gpt-5')), {
    sampleCount: 1,
    windowSize: 5,
    tokensPerSecond: 100,
    working: false,
  });
});

test('retains only the newest samples for a custom weighted window', () => {
  const tracker = new ModelTpsTracker(3);
  completeSample(tracker, 'openai', 'gpt-5', 1, 0, 1_000);
  completeSample(tracker, 'openai', 'gpt-5', 20, 2_000, 10_000);
  completeSample(tracker, 'openai', 'gpt-5', 30, 4_000, 1_000);
  completeSample(tracker, 'openai', 'gpt-5', 40, 6_000, 1_000);

  const snapshot = tracker.snapshot(getModelKey('openai', 'gpt-5'));

  assert.equal(snapshot.sampleCount, 3);
  assert.equal(snapshot.windowSize, 3);
  assert.equal(snapshot.tokensPerSecond, 90 / 12);
});

test('keeps provider and model histories isolated', () => {
  const tracker = new ModelTpsTracker();
  completeSample(tracker, 'openai', 'gpt-5', 100, 0, 1_000);
  completeSample(tracker, 'anthropic', 'gpt-5', 50, 2_000, 1_000);
  completeSample(tracker, 'openai', 'gpt-4', 25, 4_000, 1_000);

  const openAiGpt5 = tracker.snapshot(getModelKey('openai', 'gpt-5'));
  const anthropicGpt5 = tracker.snapshot(getModelKey('anthropic', 'gpt-5'));
  const openAiGpt4 = tracker.snapshot(getModelKey('openai', 'gpt-4'));

  assert.equal(openAiGpt5.tokensPerSecond, 100);
  assert.equal(anthropicGpt5.tokensPerSecond, 50);
  assert.equal(openAiGpt4.tokensPerSecond, 25);
});

test('excludes incomplete, failed, mismatched, invalid, and too-short samples', () => {
  const tracker = new ModelTpsTracker();
  const modelKey = getModelKey('openai', 'gpt-5');

  assert.equal(tracker.completeRequest(completion()), false);
  assert.equal(
    completeSample(tracker, 'openai', 'gpt-5', 10, 0, 1_000, 'error'),
    false
  );
  assert.equal(
    completeSample(tracker, 'openai', 'gpt-5', 10, 2_000, 1_000, 'aborted'),
    false
  );
  assert.equal(
    completeSample(tracker, 'openai', 'gpt-5', 0, 4_000, 1_000),
    false
  );
  tracker.startRequest('openai', 'gpt-5', 5_000);
  assert.equal(
    tracker.completeRequest(completion({ outputTokens: undefined })),
    false
  );
  tracker.startRequest('openai', 'gpt-5', 6_000);
  assert.equal(
    tracker.completeRequest(
      completion({ stopReason: undefined, endedAtMs: 7_000 })
    ),
    false
  );
  tracker.startRequest('openai', 'gpt-5', 7_000);
  assert.equal(
    tracker.completeRequest(completion({ endedAtMs: undefined })),
    false
  );
  assert.equal(
    completeSample(tracker, 'openai', 'gpt-5', Number.NaN, 6_000, 1_000),
    false
  );
  assert.equal(
    completeSample(
      tracker,
      'openai',
      'gpt-5',
      Number.POSITIVE_INFINITY,
      8_000,
      1_000
    ),
    false
  );

  tracker.startRequest('openai', 'gpt-5', 10_000);
  assert.equal(
    tracker.completeRequest(
      completion({ provider: 'anthropic', endedAtMs: 11_000 })
    ),
    false
  );

  assert.equal(
    completeSample(tracker, 'openai', 'gpt-5', 10, 12_000, 99),
    false
  );
  assert.equal(
    completeSample(tracker, 'openai', 'gpt-5', 10, 14_000, Number.NaN),
    false
  );
  assert.equal(
    completeSample(
      tracker,
      'openai',
      'gpt-5',
      10,
      16_000,
      Number.POSITIVE_INFINITY
    ),
    false
  );
  assert.deepEqual(tracker.snapshot(modelKey), {
    sampleCount: 0,
    windowSize: 5,
    tokensPerSecond: undefined,
    working: false,
  });
});

test('overlapping requests are discarded instead of reusing the newer timer', () => {
  const tracker = new ModelTpsTracker();
  const modelKey = getModelKey('openai', 'gpt-5');

  tracker.startRequest('openai', 'gpt-5', 0);
  tracker.startRequest('openai', 'gpt-5', 1_000);

  assert.equal(
    tracker.completeRequest(completion({ endedAtMs: 2_000 })),
    false
  );
  assert.equal(
    tracker.completeRequest(completion({ endedAtMs: 3_000 })),
    false
  );
  assert.deepEqual(tracker.snapshot(modelKey), {
    sampleCount: 0,
    windowSize: 5,
    tokensPerSecond: undefined,
    working: false,
  });
});

test('switching models discards only the active timer and preserves histories', () => {
  const tracker = new ModelTpsTracker();
  const openAiModel = getModelKey('openai', 'gpt-5');
  const anthropicModel = getModelKey('anthropic', 'claude-sonnet');

  completeSample(tracker, 'openai', 'gpt-5', 20, 0, 1_000);
  tracker.startRequest('openai', 'gpt-5', 2_000);
  tracker.discardActiveRequestIfNot(anthropicModel);

  assert.equal(tracker.snapshot(openAiModel).working, false);
  assert.equal(
    tracker.completeRequest(completion({ endedAtMs: 3_000 })),
    false
  );
  assert.equal(tracker.snapshot(openAiModel).tokensPerSecond, 20);

  completeSample(tracker, 'anthropic', 'claude-sonnet', 40, 4_000, 1_000);
  assert.equal(tracker.snapshot(anthropicModel).tokensPerSecond, 40);
  assert.equal(tracker.snapshot(openAiModel).tokensPerSecond, 20);
});

test('reset clears samples and active timing', () => {
  const tracker = new ModelTpsTracker();
  const modelKey = getModelKey('openai', 'gpt-5');
  completeSample(tracker, 'openai', 'gpt-5', 42, 0, 1_000);
  tracker.startRequest('openai', 'gpt-5', 2_000);

  tracker.reset();

  assert.deepEqual(tracker.snapshot(modelKey), {
    sampleCount: 0,
    windowSize: 5,
    tokensPerSecond: undefined,
    working: false,
  });
});

test('applies state-aware theme styling for custom windows', () => {
  const colors: string[] = [];
  const theme = {
    fg(
      color: 'accent' | 'success' | 'warning' | 'muted',
      text: string
    ): string {
      colors.push(color);
      return `<${color}>${text}</${color}>`;
    },
  };

  assert.equal(
    formatThemedTpsStatus(
      {
        sampleCount: 0,
        windowSize: 5,
        tokensPerSecond: undefined,
        working: false,
      },
      theme
    ),
    '<muted>⚡ TPS — · 0/5</muted>'
  );
  assert.equal(
    formatThemedTpsStatus(
      { sampleCount: 1, windowSize: 5, tokensPerSecond: 42, working: false },
      theme
    ),
    '<accent>⚡ 42.0 tok/s · 1/5</accent>'
  );
  assert.equal(
    formatThemedTpsStatus(
      { sampleCount: 5, windowSize: 5, tokensPerSecond: 42, working: false },
      theme
    ),
    '<success>⚡ 42.0 tok/s · 5/5</success>'
  );
  assert.equal(
    formatThemedTpsStatus(
      { sampleCount: 5, windowSize: 5, tokensPerSecond: 42, working: true },
      theme
    ),
    '<warning>⚡ 42.0 tok/s · 5/5 · working</warning>'
  );
  assert.equal(
    formatThemedTpsStatus(
      { sampleCount: 2, windowSize: 3, tokensPerSecond: 42, working: false },
      theme
    ),
    '<accent>⚡ 42.0 tok/s · 2/3</accent>'
  );
  assert.equal(
    formatThemedTpsStatus(
      { sampleCount: 3, windowSize: 3, tokensPerSecond: 42, working: false },
      theme
    ),
    '<success>⚡ 42.0 tok/s · 3/3</success>'
  );
  assert.equal(
    formatThemedTpsStatus(
      { sampleCount: 99, windowSize: 3, tokensPerSecond: 42, working: false },
      theme
    ),
    '<success>⚡ 42.0 tok/s · 3/3</success>'
  );
  assert.deepEqual(colors, [
    'muted',
    'accent',
    'success',
    'warning',
    'accent',
    'success',
    'success',
  ]);
});

test('formats empty, partial, full-window, and working HUD states', () => {
  const tracker = new ModelTpsTracker();
  const modelKey = getModelKey('openai', 'gpt-5');

  assert.equal(formatTpsStatus(tracker.snapshot(modelKey)), '⚡ TPS — · 0/5');
  assert.equal(
    formatTpsStatus({
      sampleCount: 0,
      windowSize: 5,
      tokensPerSecond: Number.NaN,
      working: false,
    }),
    '⚡ TPS — · 0/5'
  );
  assert.equal(
    formatTpsStatus({
      sampleCount: 0,
      windowSize: 5,
      tokensPerSecond: Number.POSITIVE_INFINITY,
      working: false,
    }),
    '⚡ TPS — · 0/5'
  );

  completeSample(tracker, 'openai', 'gpt-5', 42, 0, 1_000);
  assert.equal(
    formatTpsStatus(tracker.snapshot(modelKey)),
    '⚡ 42.0 tok/s · 1/5'
  );

  for (let sample = 0; sample < 4; sample++) {
    completeSample(
      tracker,
      'openai',
      'gpt-5',
      423,
      (sample + 2) * 2_000,
      10_000
    );
  }
  assert.equal(
    formatTpsStatus(tracker.snapshot(modelKey)),
    '⚡ 42.3 tok/s · 5/5'
  );

  tracker.startRequest('openai', 'gpt-5', 20_000);
  assert.equal(
    formatTpsStatus(tracker.snapshot(modelKey)),
    '⚡ 42.3 tok/s · 5/5 · working'
  );
});
