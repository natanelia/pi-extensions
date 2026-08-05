export const kStreamingPartialJson = Symbol("provider.block.partialJson");
export const kStreamingBlockIndex = Symbol("provider.block.index");
export const kStreamingLastParseLen = Symbol("provider.block.lastParseLen");
export const kStreamingEnvelopeId = Symbol("provider.block.envelopeId");
export const kStreamingBlockKind = Symbol("provider.block.kind");
export const kCursorExecResolved = Symbol("provider.block.cursorExecResolved");

export type StreamingPartialJsonCarrier = object & { [kStreamingPartialJson]?: string };
export type CursorExecResolvedCarrier = object & { [kCursorExecResolved]?: true };

export function clearStreamingPartialJson(block: StreamingPartialJsonCarrier): void {
	if (Object.hasOwn(block, kStreamingPartialJson)) block[kStreamingPartialJson] = undefined;
}
