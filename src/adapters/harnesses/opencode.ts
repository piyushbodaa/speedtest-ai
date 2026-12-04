import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdapterInvokeRequest, AdapterStreamChunk, SpeedtestAdapter } from '../../types.js';
import { runNdjsonHarness } from './run-ndjson-harness.js';
import { asCount, asRecord, asText, cliFailure } from './shared-json-parser.js';
import { createTextStreamAdapter } from './text-stream.js';

export function defaultOpenCodeConfigPath(): string {
  return path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
}

/** Reads the top-level `model` field from opencode.json, when the user explicitly configured one. */
export function readOpenCodeConfiguredModel(configPath = defaultOpenCodeConfigPath()): string | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return asText(asRecord(parsed)?.model);
  } catch {
    return undefined;
  }
}

/**
 * Parser for `opencode run --format json`.
 * Terminal event: `{"type":"step_finish","part":{"reason":"stop",...}}`.
 */
export function createOpenCodeEventParser(
  options: { fallbackModel?: string } = {}
): (ev: unknown) => AdapterStreamChunk[] {
  return (raw: unknown): AdapterStreamChunk[] => {
    const ev = asRecord(raw);
    const type = asText(ev?.type);
    if (!ev || !type) return [];

    if (type === 'error') {
      const errObj = asRecord(ev.error);
      const message = asText(errObj?.message) ?? asText(ev.message) ?? asText(errObj?.type);
      throw cliFailure('opencode', message, 'opencode run failed');
    }

    const part = asRecord(ev.part);

    if (type === 'step_start') {
      return [{ kind: 'init', model: options.fallbackModel }];
    }

    if (type === 'reasoning') {
      const text = asText(part?.text);
      return text ? [{ kind: 'thinking', text }] : [];
    }

    if (type === 'text') {
      const text = asText(part?.text);
      return text ? [{ kind: 'text', text }] : [];
    }

    if (type === 'step_finish') {
      const reason = asText(part?.reason);
      const tokens = asRecord(part?.tokens);
      const cache = asRecord(tokens?.cache);
      const usageChunk: Partial<AdapterStreamChunk> = {
        inputTokens: asCount(tokens?.input),
        cachedInputTokens: asCount(cache?.read),
        outputTokens: asCount(tokens?.output),
        reasoningTokens: asCount(tokens?.reasoning),
        costUsd: asCount(part?.cost),
      };
      if (reason === 'tool-calls') {
        return [{ kind: 'usage', ...usageChunk }];
      }
      const chunks: AdapterStreamChunk[] = [];
      if (reason === 'length') {
        chunks.push({ kind: 'note', text: 'the answer was cut off at the output token limit' });
      }
      chunks.push({ kind: 'terminal', ...usageChunk });
      return chunks;
    }

    return [];
  };
}

export function buildOpenCodeJsonArgs(req: AdapterInvokeRequest, helpText = ''): string[] {
  const has = (flag: string) => helpText === '' || helpText.includes(flag);
  const args = ['run', '--format', 'json'];
  if (has('--archived')) args.push('--archived');
  if (req.model && req.model !== 'default') {
    args.push('--model', req.model);
  }
  args.push(req.prompt);
  return args;
}

export function createOpenCodeAdapter(
  binaryPath = 'opencode',
  options: { helpText?: string; configPath?: string } = {}
): SpeedtestAdapter {
  const help = options.helpText ?? '';
  // Older OpenCode versions without `--format` fall back to plain-text mode.
  if (help !== '' && !help.includes('--format')) {
    return createTextStreamAdapter({
      id: 'opencode',
      name: 'OpenCode',
      binaryPath,
      helpText: help,
      modelFlag: '--model',
      buildArgs: (ctx) => ['run', ...(ctx.model ? ['--model', ctx.model] : []), ctx.prompt],
    });
  }

  return {
    id: 'opencode',
    name: 'OpenCode',
    category: 'harness',
    tier: 'experimental',
    supportsToolLoop: false,
    notes: ["runs with the CLI's own configuration; only the working directory is isolated"],
    async *stream(req: AdapterInvokeRequest): AsyncGenerator<AdapterStreamChunk, void, unknown> {
      const fallbackModel =
        req.model && req.model !== 'default' ? req.model : readOpenCodeConfiguredModel(options.configPath);
      yield* runNdjsonHarness({
        binaryPath,
        label: 'opencode',
        req,
        createParser: () => createOpenCodeEventParser({ fallbackModel }),
        buildArgs: () => buildOpenCodeJsonArgs(req, help),
        // opencode emits step_start and text once generation finishes, which can exceed 30s.
        firstByteTimeoutMs: false,
      });
    },
  };
}
