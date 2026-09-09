import type { ContextEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

type AgentMessage = ContextEvent['messages'][number];
type AssistantMessage = Extract<AgentMessage, { role: 'assistant' }>;
type ToolArguments = Extract<
  AssistantMessage['content'][number],
  { type: 'toolCall' }
>['arguments'];
type StringMapper = (value: string, key: string) => string;

const TMPDIR_ALIAS = '$TMPDIR';

function isPathKey(key: string): boolean {
  return (
    key === 'path' ||
    key === 'paths' ||
    key === 'cwd' ||
    key.endsWith('Path') ||
    key.endsWith('Paths')
  );
}

function compactPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;

  const compact = relative(cwd, path);
  if (compact === '') return '.';
  if (
    compact === '..' ||
    compact.startsWith(`..${sep}`) ||
    isAbsolute(compact)
  ) {
    return path;
  }
  return compact;
}

function mapStrings(
  value: unknown,
  mapper: StringMapper,
  key = ''
): unknown {
  if (typeof value === 'string') return mapper(value, key);
  if (Array.isArray(value)) {
    return value.map((item) => mapStrings(item, mapper, key));
  }
  if (value === null || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      mapStrings(entryValue, mapper, entryKey),
    ])
  );
}

export function compactToolPaths(
  value: ToolArguments,
  cwd: string,
  key?: string
): ToolArguments;
export function compactToolPaths(
  value: unknown,
  cwd: string,
  key?: string
): unknown;
export function compactToolPaths(
  value: unknown,
  cwd: string,
  key = ''
): unknown {
  return mapStrings(value, (path, pathKey) =>
    isPathKey(pathKey || key) ? compactPath(path, cwd) : path
  );
}

function normalizeTempDir(tempDir: string): string {
  return tempDir.replace(/[\\/]+$/, '');
}

function compactTempPath(value: string, tempDir: string): string {
  const base = normalizeTempDir(tempDir);
  if (value === base) return TMPDIR_ALIAS;
  return value
    .replaceAll(`${base}/`, `${TMPDIR_ALIAS}/`)
    .replaceAll(`${base}\\`, `${TMPDIR_ALIAS}/`);
}

export function compactTempPaths(
  value: AgentMessage,
  tempDir: string
): AgentMessage;
export function compactTempPaths(value: string, tempDir: string): string;
export function compactTempPaths(value: unknown, tempDir: string): unknown;
export function compactTempPaths(value: unknown, tempDir: string): unknown {
  return mapStrings(value, (text) => compactTempPath(text, tempDir));
}

function expandTempPath(path: string, tempDir: string): string {
  if (path === TMPDIR_ALIAS) return normalizeTempDir(tempDir);
  if (!path.startsWith(`${TMPDIR_ALIAS}/`)) return path;
  return join(normalizeTempDir(tempDir), path.slice(TMPDIR_ALIAS.length + 1));
}

export function expandToolPaths(
  value: ToolArguments,
  tempDir: string,
  key?: string
): ToolArguments;
export function expandToolPaths(
  value: unknown,
  tempDir: string,
  key?: string
): unknown;
export function expandToolPaths(
  value: unknown,
  tempDir: string,
  key = ''
): unknown {
  return mapStrings(value, (path, pathKey) =>
    isPathKey(pathKey || key) ? expandTempPath(path, tempDir) : path
  );
}

function compactMessage(
  message: AgentMessage,
  cwd: string,
  tempDir: string
): AgentMessage {
  const compacted = compactTempPaths(message, tempDir);
  if (compacted.role !== 'assistant') return compacted;

  return {
    ...compacted,
    content: compacted.content.map((block) =>
      block.type === 'toolCall'
        ? { ...block, arguments: compactToolPaths(block.arguments, cwd) }
        : block
    ),
  };
}

export default function compactToolPathHistory(pi: ExtensionAPI): void {
  const tempDir = tmpdir();

  pi.on('before_agent_start', (event) => ({
    systemPrompt: `${event.systemPrompt}\n\nUse paths relative to the current working directory in tool calls. Use $TMPDIR/... for temporary files.`,
  }));

  pi.on('context', (event, ctx) => ({
    messages: event.messages.map((message) =>
      compactMessage(message, ctx.cwd, tempDir)
    ),
  }));

  pi.on('tool_call', (event) => {
    Object.assign(event.input, expandToolPaths(event.input, tempDir));
  });
}
