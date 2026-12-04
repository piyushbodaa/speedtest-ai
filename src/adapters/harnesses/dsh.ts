import { TargetFailedError } from '../../core/errors.js';
import type { AdapterInvokeRequest, AdapterStreamChunk, SpeedtestAdapter } from '../../types.js';
import { runNdjsonHarness } from './run-ndjson-harness.js';
import { asCount, asRecord, asText, cliFailure } from './shared-json-parser.js';

function reasonErrorMessage(reason: Record<string, unknown> | undefined): string | undefined {
  if (!reason || reason.kind !== 'error') return undefined;
  const errObj = asRecord(reason.error);
  const message = asText(errObj?.message);
  const code = asText(errObj?.code);
  if (code && message && !message.includes(code)) return `${code}: ${message}`;
  return message ?? code ?? 'run failed';
}

/**
 * Parser for `dsh --profile headless --json <task>`.
 * Terminal event: `{"type":"final","text":"...","reason":...}`.
 * Note: `dsh` exits 0 even on credential/provider errors, reporting them inside `final.reason`.
 */
export function createDshEventParser(): (ev: unknown) => AdapterStreamChunk[] {
  let sawText = false;

  return (raw: unknown): AdapterStreamChunk[] => {
    const ev = asRecord(raw);
    const type = asText(ev?.type);
    if (!ev || !type) return [];

    if (type === 'session') {
      return [{ kind: 'init', model: asText(ev.model) }];
    }

    if (type === 'status') {
      const errMsg = reasonErrorMessage(asRecord(ev.reason));
      if (errMsg) throw cliFailure('dsh', errMsg, 'dsh run failed');
      if (ev.phase === 'step_start') return [{ kind: 'activity' }];
      return [];
    }

    if (type === 'delta' || type === 'text_delta' || type === 'content_delta' || type === 'assistant_delta') {
      const text = asText(ev.text) ?? asText(ev.delta);
      if (!text) return [];
      sawText = true;
      return [{ kind: 'text', text }];
    }

    if (type === 'thinking' || type === 'reasoning' || type === 'reasoning_delta' || type === 'thinking_delta') {
      const text = asText(ev.text) ?? asText(ev.delta);
      return text ? [{ kind: 'thinking', text }] : [];
    }

    if (type === 'final') {
      const errMsg = reasonErrorMessage(asRecord(ev.reason));
      if (errMsg) throw cliFailure('dsh', errMsg, 'dsh run failed');

      const chunks: AdapterStreamChunk[] = [];
      const finalText = asText(ev.text);
      if (!sawText && finalText) {
        sawText = true;
        chunks.push({ kind: 'text', text: finalText });
      }
      const usage = asRecord(ev.usage);
      chunks.push({
        kind: 'terminal',
        model: asText(ev.model),
        inputTokens: asCount(usage?.input_tokens ?? usage?.inputTokens),
        outputTokens: asCount(usage?.output_tokens ?? usage?.outputTokens),
        reasoningTokens: asCount(usage?.reasoning_tokens ?? usage?.reasoningTokens),
      });
      return chunks;
    }

    return [];
  };
}

export function buildDshArgs(req: AdapterInvokeRequest): string[] {
  return ['--profile', 'headless', '--json', req.prompt];
}

export function createDshAdapter(binaryPath = 'dsh'): SpeedtestAdapter {
  return {
    id: 'dsh',
    name: 'DeepSeek CLI',
    category: 'harness',
    tier: 'experimental',
    supportsToolLoop: false,
    notes: ["runs with the CLI's own configuration; only the working directory is isolated"],
    async *stream(req: AdapterInvokeRequest): AsyncGenerator<AdapterStreamChunk, void, unknown> {
      if (req.model && req.model !== 'default') {
        throw new TargetFailedError(
          'dsh: this CLI has no model flag speedtest-ai can use; run it without -m to test its configured model',
          { kind: 'model' }
        );
      }
      yield* runNdjsonHarness({
        binaryPath,
        label: 'dsh',
        req,
        createParser: createDshEventParser,
        buildArgs: () => buildDshArgs(req),
        firstByteTimeoutMs: false,
      });
    },
  };
}
