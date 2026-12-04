import type { AdapterInvokeRequest, AdapterStreamChunk, SpeedtestAdapter } from '../../types.js';
import { type HarnessIo, runNdjsonHarness } from './run-ndjson-harness.js';
import { asCount, asRecord, asText, cliFailure, withNotes } from './shared-json-parser.js';
import { createTextStreamAdapter } from './text-stream.js';

export const COPILOT_LEAN_NOTE =
  'copilot: lean mode disables built-in MCPs, custom instructions and auto-update, with tools narrowed to view';

function concreteModel(value: unknown): string | undefined {
  const name = asText(value);
  return name && name.toLowerCase() !== 'auto' ? name : undefined;
}

/**
 * Parser for `copilot --output-format json --stream on -p <prompt>`.
 * Terminal event: `{"type":"result","exitCode":0,...}`.
 */
export function createCopilotEventParser(
  io?: Pick<HarnessIo, 'stderrTail'>
): (ev: unknown) => AdapterStreamChunk[] {
  let sawDeltaInMessage = false;
  let activeModel: string | undefined;
  let inputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let outputTokens: number | undefined;

  return (raw: unknown): AdapterStreamChunk[] => {
    const ev = asRecord(raw);
    const type = asText(ev?.type);
    if (!ev || !type) return [];
    const data = asRecord(ev.data);

    if (type === 'session.start') {
      return [{ kind: 'init' }];
    }

    if (type === 'session.model_change') {
      const model = concreteModel(data?.newModel);
      if (model) {
        activeModel = model;
        return [{ kind: 'meta', model }];
      }
      return [];
    }

    if (type === 'session.auto_mode_resolved') {
      const model = concreteModel(data?.chosenModel);
      if (model) {
        activeModel = model;
        return [{ kind: 'meta', model }];
      }
      return [];
    }

    if (type === 'session.tools_updated' || type === 'model.call_start') {
      const model = concreteModel(data?.model);
      if (model) {
        activeModel = model;
        return [{ kind: 'meta', model }];
      }
      return [];
    }

    if (type === 'assistant.message_start') {
      sawDeltaInMessage = false;
      return [{ kind: 'activity' }];
    }

    if (type === 'assistant.reasoning_delta') {
      const text = asText(data?.deltaContent) ?? asText(data?.delta);
      return text ? [{ kind: 'thinking', text }] : [];
    }

    if (type === 'assistant.message_delta') {
      const text = asText(data?.deltaContent);
      if (!text) return [];
      sawDeltaInMessage = true;
      return [{ kind: 'text', text }];
    }

    if (type === 'assistant.message') {
      const chunks: AdapterStreamChunk[] = [];
      const model = concreteModel(data?.model);
      if (model) activeModel = model;
      const outTok = asCount(data?.outputTokens);
      if (outTok !== undefined) outputTokens = (outputTokens ?? 0) + outTok;

      if (!sawDeltaInMessage) {
        const content = asText(data?.content);
        if (content) {
          chunks.push({ kind: 'text', text: content });
        }
      }
      sawDeltaInMessage = false;
      if (model) chunks.push({ kind: 'meta', model });
      return chunks;
    }

    if (type === 'session.usage_checkpoint') {
      const lastActive = concreteModel(data?.lastActiveModel);
      if (lastActive) activeModel = lastActive;
      const states = Array.isArray(data?.promptCacheBreakState) ? data.promptCacheBreakState : [];
      for (const entry of states) {
        const models = asRecord(asRecord(entry)?.models);
        if (!models) continue;
        const targetKey = (activeModel && models[activeModel] ? activeModel : Object.keys(models)[0]) ?? '';
        const stats = asRecord(models[targetKey]);
        if (!stats) continue;
        const promptTok = asCount(stats.prompt_tokens);
        const cacheRead = asCount(stats.cache_read);
        if (promptTok !== undefined) inputTokens = promptTok;
        if (cacheRead !== undefined) cachedInputTokens = cacheRead;
        const model = concreteModel(stats.model);
        if (model) activeModel = model;
      }
      return [];
    }

    if (type === 'session.error' || type === 'error') {
      const message = asText(data?.message) ?? asText(ev.message) ?? asText(data?.error);
      throw cliFailure('copilot', message, 'copilot reported an error');
    }

    if (type === 'result') {
      const exitCode = typeof ev.exitCode === 'number' ? ev.exitCode : 0;
      if (exitCode !== 0) {
        const detail = io?.stderrTail() || asText(ev.error) || asText(data?.message);
        throw cliFailure('copilot', detail, `run failed (exit code ${exitCode})`);
      }
      const usage = asRecord(ev.usage);
      return [
        {
          kind: 'terminal',
          model: activeModel,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          apiDurationMs: asCount(usage?.totalApiDurationMs),
        },
      ];
    }

    return [];
  };
}

export function buildCopilotJsonArgs(req: AdapterInvokeRequest, helpText = ''): string[] {
  const has = (flag: string) => helpText === '' || helpText.includes(flag);
  const args = ['--output-format', 'json'];
  if (has('--stream')) args.push('--stream', 'on');
  if (!req.asConfigured) {
    if (has('--no-auto-update')) args.push('--no-auto-update');
    if (has('--disable-builtin-mcps')) args.push('--disable-builtin-mcps');
    if (has('--no-custom-instructions')) args.push('--no-custom-instructions');
    if (has('--available-tools')) args.push('--available-tools', 'view');
  }
  if (req.model && req.model !== 'default') {
    args.push('--model', req.model);
  }
  args.push('--prompt', req.prompt);
  return args;
}

export function createCopilotAdapter(
  binaryPath = 'copilot',
  options: { helpText?: string } = {}
): SpeedtestAdapter {
  const help = options.helpText ?? '';
  // Older Copilot CLIs without `--output-format` fall back to plain-text mode.
  if (help !== '' && !help.includes('--output-format')) {
    return createTextStreamAdapter({
      id: 'copilot',
      name: 'GitHub Copilot CLI',
      binaryPath,
      helpText: help,
      modelFlag: '--model',
      buildArgs: (ctx) => [
        ...(ctx.has('--silent') ? ['--silent'] : []),
        ...(ctx.model ? ['--model', ctx.model] : []),
        '--prompt',
        ctx.prompt,
      ],
    });
  }

  return {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    category: 'harness',
    tier: 'verified',
    supportsToolLoop: false,
    async *stream(req: AdapterInvokeRequest): AsyncGenerator<AdapterStreamChunk, void, unknown> {
      yield* withNotes(
        runNdjsonHarness({
          binaryPath,
          label: 'copilot',
          req,
          createParser: (io) => createCopilotEventParser(io),
          buildArgs: () => buildCopilotJsonArgs(req, help),
        }),
        req.asConfigured ? [] : [COPILOT_LEAN_NOTE]
      );
    },
  };
}
