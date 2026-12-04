import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildCopilotJsonArgs,
  COPILOT_LEAN_NOTE,
  createCopilotAdapter,
  createCopilotEventParser,
} from '../src/adapters/harnesses/copilot.js';
import { buildDshArgs, createDshAdapter, createDshEventParser } from '../src/adapters/harnesses/dsh.js';
import {
  buildOpenCodeJsonArgs,
  createOpenCodeAdapter,
  createOpenCodeEventParser,
  readOpenCodeConfiguredModel,
} from '../src/adapters/harnesses/opencode.js';
import { killAllChildren } from '../src/adapters/utils/spawn.js';
import { classifyFailureKind, isTargetFailedError } from '../src/core/errors.js';
import { collect, createReplayBin, makeRequest, type ReplayBin, visibleText } from './helpers/replay-cli.js';

let bin: ReplayBin;
beforeAll(() => {
  bin = createReplayBin();
});
afterAll(() => {
  killAllChildren({ force: true });
  bin.remove();
});

describe('copilot json adapter', () => {
  it('streams deltas, resolves auto model, and collects usage from checkpoint + result', () => {
    const parse = createCopilotEventParser();
    const events = [
      { type: 'session.start', data: { sessionId: 's1' } },
      { type: 'session.model_change', data: { newModel: 'auto' } },
      { type: 'session.auto_mode_resolved', data: { chosenModel: 'mai-code-2-flash' } },
      { type: 'assistant.message_start', data: { messageId: 'm1' } },
      { type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: 'Hello ' } },
      { type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: 'world' } },
      {
        type: 'assistant.message',
        data: { messageId: 'm1', model: 'mai-code-2-flash', content: 'Hello world', outputTokens: 12 },
      },
      {
        type: 'session.usage_checkpoint',
        data: {
          lastActiveModel: 'mai-code-2-flash',
          promptCacheBreakState: [
            { models: { 'mai-code-2-flash': { model: 'mai-code-2-flash', prompt_tokens: 3460, cache_read: 512 } } },
          ],
        },
      },
      { type: 'result', exitCode: 0, usage: { totalApiDurationMs: 2873 } },
    ];

    const chunks = events.flatMap(parse);
    expect(chunks[0]).toEqual({ kind: 'init' });
    expect(visibleText(chunks)).toBe('Hello world');
    expect(chunks.at(-1)).toEqual({
      kind: 'terminal',
      model: 'mai-code-2-flash',
      inputTokens: 3460,
      cachedInputTokens: 512,
      outputTokens: 12,
      apiDurationMs: 2873,
    });
  });

  it('throws on non-zero result exitCode using stderr detail', () => {
    const parse = createCopilotEventParser({ stderrTail: () => 'Error: Authentication required' });
    let error: unknown;
    try {
      parse({ type: 'result', exitCode: 1 });
    } catch (e) {
      error = e;
    }
    expect(isTargetFailedError(error)).toBe(true);
    expect((error as any).kind).toBe('auth');
    expect((error as Error).message).toContain('Authentication required');
  });

  it('builds lean JSON flags and falls back to plain text when help lacks --output-format', async () => {
    const lean = buildCopilotJsonArgs(makeRequest({ prompt: 'hi' }));
    expect(lean).toEqual([
      '--output-format',
      'json',
      '--stream',
      'on',
      '--no-auto-update',
      '--disable-builtin-mcps',
      '--no-custom-instructions',
      '--available-tools',
      'view',
      '--prompt',
      'hi',
    ]);
    expect(buildCopilotJsonArgs(makeRequest({ prompt: 'hi', asConfigured: true, model: 'gpt-5' }))).toEqual([
      '--output-format',
      'json',
      '--stream',
      'on',
      '--model',
      'gpt-5',
      '--prompt',
      'hi',
    ]);

    const legacy = createCopilotAdapter('copilot', { helpText: '--prompt --silent --model' });
    expect(legacy.tier).toBe('experimental');

    const script = bin.script(
      'copilot-json',
      'echo \'{"type":"session.start"}\'\necho \'{"type":"session.auto_mode_resolved","data":{"chosenModel":"mai-code-2-flash"}}\'\necho \'{"type":"assistant.message_delta","data":{"deltaContent":"PONG"}}\'\necho \'{"type":"result","exitCode":0,"usage":{"totalApiDurationMs":100}}\'\nsleep 30'
    );
    const adapter = createCopilotAdapter(script, { helpText: '--prompt --output-format --stream' });
    expect(adapter.tier).toBe('verified');
    const chunks = await collect(adapter.stream(makeRequest()));
    expect(visibleText(chunks)).toBe('PONG');
    expect(chunks.some((c) => c.kind === 'note' && c.text === COPILOT_LEAN_NOTE)).toBe(true);
  });
});

describe('opencode json adapter', () => {
  it('parses step_start, text, and step_finish with token counts and cost', () => {
    const parse = createOpenCodeEventParser({ fallbackModel: 'opencode/big-pickle' });
    const chunks = [
      { type: 'step_start', sessionID: 's1' },
      { type: 'text', part: { text: 'PONG' } },
      {
        type: 'step_finish',
        part: { reason: 'stop', cost: 0.002, tokens: { input: 7180, output: 4, reasoning: 17, cache: { read: 3456 } } },
      },
    ].flatMap(parse);

    expect(chunks[0]).toEqual({ kind: 'init', model: 'opencode/big-pickle' });
    expect(visibleText(chunks)).toBe('PONG');
    expect(chunks.at(-1)).toEqual({
      kind: 'terminal',
      inputTokens: 7180,
      cachedInputTokens: 3456,
      outputTokens: 4,
      reasoningTokens: 17,
      costUsd: 0.002,
    });
  });

  it('classifies JSON error events accurately', () => {
    const parse = createOpenCodeEventParser();
    let error: unknown;
    try {
      parse({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: x/y' } });
    } catch (e) {
      error = e;
    }
    expect(isTargetFailedError(error)).toBe(true);
    expect((error as any).kind).toBe('model');
    expect((error as Error).message).toContain('Model unavailable');
  });

  it('reads configured model from opencode.json and adds --archived when supported', () => {
    const cfg = path.join(bin.dir, 'opencode.json');
    fs.writeFileSync(cfg, JSON.stringify({ model: 'anthropic/claude-sonnet' }));
    expect(readOpenCodeConfiguredModel(cfg)).toBe('anthropic/claude-sonnet');
    expect(readOpenCodeConfiguredModel(path.join(bin.dir, 'missing.json'))).toBeUndefined();

    expect(buildOpenCodeJsonArgs(makeRequest({ prompt: 'hi', model: 'a/b' }), '--format --archived --model')).toEqual([
      'run',
      '--format',
      'json',
      '--archived',
      '--model',
      'a/b',
      'hi',
    ]);
    expect(buildOpenCodeJsonArgs(makeRequest({ prompt: 'hi' }), '--format --model')).not.toContain('--archived');
  });
});

describe('dsh headless json adapter', () => {
  it('parses session, streamed deltas or final text, and classifies MISSING_CREDENTIAL as auth', async () => {
    expect(buildDshArgs(makeRequest({ prompt: 'hello' }))).toEqual(['--profile', 'headless', '--json', 'hello']);

    const okChunks = [
      { type: 'session', sessionId: 's1' },
      { type: 'status', phase: 'step_start' },
      { type: 'final', text: 'PONG' },
    ].flatMap(createDshEventParser());
    expect(visibleText(okChunks)).toBe('PONG');
    expect(okChunks.at(-1)?.kind).toBe('terminal');

    // dsh exits 0 even on MISSING_CREDENTIAL, so the adapter must still fail as [auth].
    const script = bin.script(
      'dsh-no-key',
      'echo \'{"type":"session","sessionId":"s1"}\'\necho \'{"type":"final","reason":{"kind":"error","error":{"message":"no API key for provider route","code":"MISSING_CREDENTIAL"}},"text":""}\'\nexit 0'
    );
    const error = await collect(createDshAdapter(script).stream(makeRequest())).catch((e) => e);
    expect(isTargetFailedError(error)).toBe(true);
    expect(error.kind).toBe('auth');
    expect(error.message).toContain('MISSING_CREDENTIAL');
  });
});

describe('expanded auth failure classification', () => {
  it('classifies auth errors from Qwen, Crush, Pi, Amp, and DeepSeek CLIs', () => {
    expect(classifyFailureKind('No auth type is selected. Please configure an auth type')).toBe('auth');
    expect(classifyFailureKind('ERROR | No providers configured - please run crush')).toBe('auth');
    expect(classifyFailureKind('Use /login to log into a provider via OAuth or API key.')).toBe('auth');
    expect(classifyFailureKind('No API key found. Starting login flow...')).toBe('auth');
    expect(classifyFailureKind('MISSING_CREDENTIAL: no API key for provider route')).toBe('auth');
    expect(classifyFailureKind('Model unavailable: fake/model')).toBe('model');
  });
});
