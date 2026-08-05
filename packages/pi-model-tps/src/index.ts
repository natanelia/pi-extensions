import { performance } from 'node:perf_hooks';

import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';

export const DEFAULT_TPS_WINDOW_SIZE = 5;
export const MIN_SAMPLE_DURATION_MS = 100;
export const MODEL_TPS_STATUS_KEY = 'model-tps';

export interface ModelTpsSample {
  outputTokens: number;
  durationMs: number;
}

export interface ModelTpsSnapshot {
  sampleCount: number;
  windowSize: number;
  tokensPerSecond: number | undefined;
  working: boolean;
}

export interface ModelTpsCompletion {
  provider: string;
  model: string;
  outputTokens: number | undefined;
  stopReason: string | undefined;
  endedAtMs: number | undefined;
  requestId?: number;
}

export interface ModelTpsTheme {
  fg(color: 'accent' | 'success' | 'warning' | 'muted', text: string): string;
}

interface ActiveAssistantRequest {
  modelKey: string;
  startedAtMs: number;
  requestId: number;
  overlapped: boolean;
}

export function getModelKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

function isValidWindowSize(windowSize: number): boolean {
  return Number.isSafeInteger(windowSize) && windowSize > 0;
}

function validateWindowSize(windowSize: number): number {
  if (!isValidWindowSize(windowSize)) {
    throw new Error('TPS window size must be a positive safe integer');
  }
  return windowSize;
}

export function parseModelTpsWindowSize(value: string | undefined): number {
  if (value === undefined) return DEFAULT_TPS_WINDOW_SIZE;

  const windowSize = Number(value);
  if (!isValidWindowSize(windowSize)) {
    throw new Error(
      'MODEL_TPS_WINDOW_SIZE must be a positive safe integer when set'
    );
  }
  return windowSize;
}

function calculateTokensPerSecond(
  samples: readonly ModelTpsSample[]
): number | undefined {
  let outputTokens = 0;
  let durationMs = 0;

  for (const sample of samples) {
    outputTokens += sample.outputTokens;
    durationMs += sample.durationMs;
  }

  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return undefined;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return undefined;

  const tokensPerSecond = outputTokens / (durationMs / 1000);
  return Number.isFinite(tokensPerSecond) ? tokensPerSecond : undefined;
}

export class ModelTpsTracker {
  readonly windowSize: number;
  private readonly samples = new Map<string, ModelTpsSample[]>();
  private activeRequest: ActiveAssistantRequest | undefined;
  private nextRequestId = 0;

  constructor(windowSize = DEFAULT_TPS_WINDOW_SIZE) {
    this.windowSize = validateWindowSize(windowSize);
  }

  reset(): void {
    this.samples.clear();
    this.activeRequest = undefined;
    this.nextRequestId = 0;
  }

  startRequest(provider: string, model: string, startedAtMs: number): number {
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    this.activeRequest = {
      modelKey: getModelKey(provider, model),
      startedAtMs,
      requestId,
      overlapped: this.activeRequest !== undefined,
    };
    return requestId;
  }

  completeRequest(completion: ModelTpsCompletion): boolean {
    const activeRequest = this.activeRequest;
    this.activeRequest = undefined;

    if (!activeRequest || activeRequest.overlapped) return false;
    if (completion.requestId !== undefined) {
      if (completion.requestId !== activeRequest.requestId) return false;
    }
    if (
      completion.stopReason !== 'stop' &&
      completion.stopReason !== 'length' &&
      completion.stopReason !== 'toolUse'
    )
      return false;
    if (
      typeof completion.provider !== 'string' ||
      typeof completion.model !== 'string'
    )
      return false;

    const completionModelKey = getModelKey(
      completion.provider,
      completion.model
    );
    if (activeRequest.modelKey !== completionModelKey) return false;
    if (
      typeof completion.outputTokens !== 'number' ||
      !Number.isFinite(completion.outputTokens) ||
      completion.outputTokens <= 0
    )
      return false;

    const outputTokens = completion.outputTokens;
    const durationMs =
      typeof completion.endedAtMs === 'number'
        ? completion.endedAtMs - activeRequest.startedAtMs
        : Number.NaN;
    if (!Number.isFinite(durationMs) || durationMs < MIN_SAMPLE_DURATION_MS)
      return false;

    const modelSamples = this.samples.get(completionModelKey) ?? [];
    modelSamples.push({ outputTokens, durationMs });
    if (modelSamples.length > this.windowSize) {
      modelSamples.splice(0, modelSamples.length - this.windowSize);
    }
    this.samples.set(completionModelKey, modelSamples);
    return true;
  }

  discardActiveRequestIfNot(modelKey: string): void {
    if (this.activeRequest?.modelKey !== modelKey) {
      this.activeRequest = undefined;
    }
  }

  snapshot(modelKey: string | undefined): ModelTpsSnapshot {
    const modelSamples =
      modelKey === undefined ? [] : (this.samples.get(modelKey) ?? []);
    return {
      sampleCount: Math.min(this.windowSize, modelSamples.length),
      windowSize: this.windowSize,
      tokensPerSecond: calculateTokensPerSecond(modelSamples),
      working:
        modelKey !== undefined && this.activeRequest?.modelKey === modelKey,
    };
  }
}

function clampSampleCount(sampleCount: number, windowSize: number): number {
  return Number.isFinite(sampleCount)
    ? Math.min(windowSize, Math.max(0, Math.floor(sampleCount)))
    : 0;
}

export function formatTpsStatus(snapshot: ModelTpsSnapshot): string {
  const sampleCount = clampSampleCount(
    snapshot.sampleCount,
    snapshot.windowSize
  );
  const rate = snapshot.tokensPerSecond;
  const value =
    rate !== undefined && Number.isFinite(rate) && rate > 0
      ? `${rate.toFixed(1)} tok/s`
      : 'TPS —';
  const status = `⚡ ${value} · ${sampleCount}/${snapshot.windowSize}`;
  return snapshot.working ? `${status} · working` : status;
}

export function formatThemedTpsStatus(
  snapshot: ModelTpsSnapshot,
  theme: ModelTpsTheme
): string {
  const status = formatTpsStatus(snapshot);
  if (snapshot.working) return theme.fg('warning', status);
  if (
    snapshot.tokensPerSecond === undefined ||
    !Number.isFinite(snapshot.tokensPerSecond) ||
    snapshot.tokensPerSecond <= 0
  )
    return theme.fg('muted', status);
  if (
    clampSampleCount(snapshot.sampleCount, snapshot.windowSize) >=
    snapshot.windowSize
  )
    return theme.fg('success', status);
  return theme.fg('accent', status);
}

export default function (pi: ExtensionAPI): void {
  const tracker = new ModelTpsTracker(
    parseModelTpsWindowSize(process.env.MODEL_TPS_WINDOW_SIZE)
  );
  let selectedModelKey: string | undefined;
  let requestIds = new WeakMap<object, number>();

  const updateStatus = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(
      MODEL_TPS_STATUS_KEY,
      formatThemedTpsStatus(tracker.snapshot(selectedModelKey), ctx.ui.theme),
      { placement: 'inline' }
    );
  };

  pi.on('session_start', (_event, ctx) => {
    tracker.reset();
    requestIds = new WeakMap<object, number>();
    selectedModelKey = ctx.model
      ? getModelKey(ctx.model.provider, ctx.model.id)
      : undefined;
    updateStatus(ctx);
  });

  pi.on('session_shutdown', (_event, ctx) => {
    tracker.reset();
    requestIds = new WeakMap<object, number>();
    selectedModelKey = undefined;
    if (ctx.hasUI) ctx.ui.setStatus(MODEL_TPS_STATUS_KEY, undefined);
  });

  pi.on('model_select', (event, ctx) => {
    selectedModelKey = getModelKey(event.model.provider, event.model.id);
    tracker.discardActiveRequestIfNot(selectedModelKey);
    updateStatus(ctx);
  });

  pi.on('message_start', (event, ctx) => {
    if (event.message.role !== 'assistant') return;

    const modelKey = getModelKey(event.message.provider, event.message.model);
    const requestId = tracker.startRequest(
      event.message.provider,
      event.message.model,
      performance.now()
    );
    requestIds.set(event.message, requestId);
    if (selectedModelKey === undefined) selectedModelKey = modelKey;
    if (selectedModelKey === modelKey) updateStatus(ctx);
  });

  pi.on('message_end', (event, ctx) => {
    if (event.message.role !== 'assistant') return;

    const modelKey = getModelKey(event.message.provider, event.message.model);
    tracker.completeRequest({
      provider: event.message.provider,
      model: event.message.model,
      outputTokens: event.message.usage?.output,
      stopReason: event.message.stopReason,
      endedAtMs: performance.now(),
      requestId: requestIds.get(event.message),
    });
    if (selectedModelKey === modelKey) updateStatus(ctx);
  });
}
