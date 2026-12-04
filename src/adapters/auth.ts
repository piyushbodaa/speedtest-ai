import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuthState } from '../types.js';

export interface AuthProbeOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface LocalAuthContext {
  env: NodeJS.ProcessEnv;
  /** Empty string when an isolated test passed an env without HOME/USERPROFILE. */
  homeDir: string;
}

/** A free, token-less login check. Must return 'unknown' unless the signal is unambiguous. */
export type AuthProbe =
  | {
      args: string[];
      interpret: (out: AuthProbeOutput, env?: NodeJS.ProcessEnv) => AuthState;
      loginHint: string;
    }
  | {
      checkLocal: (ctx: LocalAuthContext) => Promise<AuthState> | AuthState;
      loginHint: string;
    };

function hasAnyEnv(env: NodeJS.ProcessEnv | undefined, keys: readonly string[]): boolean {
  if (!env) return false;
  return keys.some((key) => {
    const value = env[key];
    return typeof value === 'string' && value.trim() !== '';
  });
}

function nonEmptyObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0);
}

/** Strips `//` and `/* ... *\/` comments outside quoted JSON strings (for JSONC configs). */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function readJsonObject(filePath: string, allowComments = false): Promise<Record<string, unknown> | undefined> {
  const raw = await readTextFile(filePath);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(allowComments ? stripJsonComments(raw) : raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths.filter(Boolean))];
}

function configDirs(ctx: LocalAuthContext, appName: string): string[] {
  const dirs: string[] = [];
  if (ctx.env.XDG_CONFIG_HOME) dirs.push(path.join(ctx.env.XDG_CONFIG_HOME, appName));
  if (ctx.homeDir) {
    dirs.push(path.join(ctx.homeDir, '.config', appName));
    dirs.push(path.join(ctx.homeDir, 'Library', 'Application Support', appName));
  }
  if (ctx.env.APPDATA) dirs.push(path.join(ctx.env.APPDATA, appName));
  if (ctx.env.LOCALAPPDATA) dirs.push(path.join(ctx.env.LOCALAPPDATA, appName));
  return uniquePaths(dirs);
}

function dataDirs(ctx: LocalAuthContext, appName: string): string[] {
  const dirs: string[] = [];
  if (ctx.env.XDG_DATA_HOME) dirs.push(path.join(ctx.env.XDG_DATA_HOME, appName));
  if (ctx.homeDir) {
    dirs.push(path.join(ctx.homeDir, '.local', 'share', appName));
    dirs.push(path.join(ctx.homeDir, 'Library', 'Application Support', appName));
  }
  if (ctx.env.LOCALAPPDATA) dirs.push(path.join(ctx.env.LOCALAPPDATA, appName));
  return uniquePaths(dirs);
}

export function parseClaudeAuth(out: AuthProbeOutput): AuthState {
  try {
    const data = JSON.parse(out.stdout) as { loggedIn?: unknown };
    if (data.loggedIn === true) return 'ready';
    if (data.loggedIn === false) return 'logged_out';
  } catch {
    // Not JSON: an older or newer CLI. Say nothing rather than guess.
  }
  return 'unknown';
}

export function parseCodexAuth(out: AuthProbeOutput, env: NodeJS.ProcessEnv = process.env): AuthState {
  if (hasAnyEnv(env, ['CODEX_API_KEY'])) return 'unknown';
  const text = `${out.stdout}\n${out.stderr}`;
  if (/not logged in/i.test(text)) return 'logged_out';
  if (out.exitCode === 0 && /logged in/i.test(text)) return 'ready';
  return 'unknown';
}

export function parseGrokAuth(out: AuthProbeOutput, env: NodeJS.ProcessEnv = process.env): AuthState {
  if (hasAnyEnv(env, ['XAI_API_KEY', 'GROK_API_KEY'])) return 'unknown';
  const text = `${out.stdout}\n${out.stderr}`;
  if (/not logged in/i.test(text)) return 'logged_out';
  if (out.exitCode === 0 && /logged in/i.test(text)) return 'ready';
  return 'unknown';
}

export function parseCursorAuth(out: AuthProbeOutput, env: NodeJS.ProcessEnv = process.env): AuthState {
  // `cursor-agent status` does not inspect API key env vars; do not claim logged_out when one is set.
  if (hasAnyEnv(env, ['CURSOR_API_KEY', 'GROK_BUILD_API_KEY'])) return 'unknown';
  const text = `${out.stdout}\n${out.stderr}`;
  if (/not logged in/i.test(text)) return 'logged_out';
  if (out.exitCode === 0 && /logged in/i.test(text)) return 'ready';
  return 'unknown';
}

export function parseAmpAuth(out: AuthProbeOutput, env: NodeJS.ProcessEnv = process.env): AuthState {
  if (hasAnyEnv(env, ['AMP_API_KEY'])) return 'ready';
  const text = `${out.stdout}\n${out.stderr}`;
  // An active account or `* AMP_API_KEY (environment override)` is marked with a leading `* `.
  if (/^\*\s+\S/m.test(text)) return 'ready';
  if (/no saved accounts/i.test(text)) return 'logged_out';
  return 'unknown';
}

export function parsePiAuth(out: AuthProbeOutput): AuthState {
  const text = `${out.stdout}\n${out.stderr}`;
  if (/no models available/i.test(text)) return 'logged_out';
  if (out.exitCode === 0 && out.stdout.trim() !== '') return 'ready';
  return 'unknown';
}

export function parseKiroAuth(out: AuthProbeOutput): AuthState {
  const text = `${out.stdout}\n${out.stderr}`;
  if (/not logged in/i.test(text)) return 'logged_out';
  if (out.exitCode === 0 && /logged in/i.test(text)) return 'ready';
  return 'unknown';
}

function selectedAuthType(settings: Record<string, unknown>): string | undefined {
  const security = settings.security;
  if (security && typeof security === 'object') {
    const auth = (security as Record<string, unknown>).auth;
    if (auth && typeof auth === 'object') {
      const selected = (auth as Record<string, unknown>).selectedType;
      if (typeof selected === 'string' && selected.trim() !== '') return selected.trim();
    }
  }
  if (typeof settings.selectedAuthType === 'string' && settings.selectedAuthType.trim() !== '') {
    return settings.selectedAuthType.trim();
  }
  return undefined;
}

export async function checkMuseAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (hasAnyEnv(ctx.env, ['MUSE_API_KEY', 'META_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'])) {
    return 'unknown';
  }
  const dirs = uniquePaths([...(ctx.env.MUSE_CONFIG_DIR ? [ctx.env.MUSE_CONFIG_DIR] : []), ...configDirs(ctx, 'muse')]);
  for (const dir of dirs) {
    const data = await readJsonObject(path.join(dir, 'auth.json'));
    if (!data) continue;
    if (nonEmptyObject(data.providers)) {
      for (const entry of Object.values(data.providers)) {
        if (!nonEmptyObject(entry)) continue;
        if (
          (typeof entry.access_token === 'string' && entry.access_token.trim() !== '') ||
          (typeof entry.api_key === 'string' && entry.api_key.trim() !== '') ||
          (typeof entry.refresh_token === 'string' && entry.refresh_token.trim() !== '') ||
          (typeof entry.token === 'string' && entry.token.trim() !== '')
        ) {
          return 'ready';
        }
      }
    }
    if (
      (typeof data.access_token === 'string' && data.access_token.trim() !== '') ||
      (typeof data.api_key === 'string' && data.api_key.trim() !== '')
    ) {
      return 'ready';
    }
  }
  return 'logged_out';
}

export async function checkCopilotAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (hasAnyEnv(ctx.env, ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'])) {
    return 'unknown';
  }
  const configFiles = uniquePaths([
    ...(ctx.env.COPILOT_HOME ? [path.join(ctx.env.COPILOT_HOME, 'config.json')] : []),
    ...(ctx.homeDir ? [path.join(ctx.homeDir, '.copilot', 'config.json')] : []),
    ...configDirs(ctx, 'copilot').map((dir) => path.join(dir, 'config.json')),
  ]);
  for (const filePath of configFiles) {
    const data = await readJsonObject(filePath, true);
    if (!data) continue;
    if (Array.isArray(data.loggedInUsers) && data.loggedInUsers.length > 0) return 'ready';
    if (Array.isArray(data.logged_in_users) && data.logged_in_users.length > 0) return 'ready';
    if (nonEmptyObject(data.lastLoggedInUser) || typeof data.lastLoggedInUser === 'string') return 'ready';
    if (nonEmptyObject(data.last_logged_in_user) || typeof data.last_logged_in_user === 'string') return 'ready';
  }
  // GitHub Copilot CLI can fall back to an authenticated GitHub CLI (`gh`) session.
  const ghFiles = uniquePaths([
    ...(ctx.env.GH_CONFIG_DIR ? [path.join(ctx.env.GH_CONFIG_DIR, 'hosts.yml')] : []),
    ...configDirs(ctx, 'gh').map((dir) => path.join(dir, 'hosts.yml')),
  ]);
  for (const filePath of ghFiles) {
    const text = await readTextFile(filePath);
    if (text && /^\s+(?:user|oauth_token)\s*:\s*\S+/m.test(text)) return 'unknown';
  }
  return 'logged_out';
}

export async function checkGeminiAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (
    hasAnyEnv(ctx.env, [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_GENAI_USE_VERTEXAI',
    ])
  ) {
    return 'unknown';
  }
  const dir = ctx.env.GEMINI_CLI_HOME
    ? path.join(ctx.env.GEMINI_CLI_HOME, '.gemini')
    : ctx.homeDir
      ? path.join(ctx.homeDir, '.gemini')
      : '';
  if (dir) {
    for (const file of ['oauth_creds.json', 'google_accounts.json']) {
      const creds = await readJsonObject(path.join(dir, file));
      if (nonEmptyObject(creds)) return 'ready';
    }
    const settings = await readJsonObject(path.join(dir, 'settings.json'));
    if (settings && selectedAuthType(settings)) return 'ready';
  }
  return 'logged_out';
}

export async function checkQwenAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (
    hasAnyEnv(ctx.env, [
      'OPENAI_API_KEY',
      'DASHSCOPE_API_KEY',
      'QWEN_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'QWEN_OAUTH_TOKEN',
      'OPENROUTER_API_KEY',
      'BAILIAN_CODING_PLAN_API_KEY',
    ])
  ) {
    return 'unknown';
  }
  const dir = ctx.env.QWEN_CONFIG_DIR || (ctx.homeDir ? path.join(ctx.homeDir, '.qwen') : '');
  if (dir) {
    const oauth = await readJsonObject(path.join(dir, 'oauth_creds.json'));
    if (nonEmptyObject(oauth)) return 'ready';
    const settings = await readJsonObject(path.join(dir, 'settings.json'));
    if (settings) {
      const selected = selectedAuthType(settings);
      // Discontinued qwen-oauth without cached creds is not usable headless.
      if (selected && selected !== 'qwen-oauth') return 'ready';
      if (nonEmptyObject(settings.modelProviders)) return 'unknown';
    }
  }
  return 'logged_out';
}

const CRUSH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'MISTRAL_API_KEY',
  'CEREBRAS_API_KEY',
  'ZAI_API_KEY',
  'COPILOT_GITHUB_TOKEN',
  'GITHUB_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_PROFILE',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AZURE_OPENAI_API_KEY',
  'VERTEXAI_PROJECT',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CRUSH_API_KEY',
  'HYPER_API_KEY',
  'VENICE_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'SYNTHETIC_API_KEY',
  'OLLAMA_HOST',
  'LMSTUDIO_HOST',
] as const;

export async function checkCrushAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (hasAnyEnv(ctx.env, CRUSH_ENV_KEYS)) return 'unknown';
  const files = uniquePaths([
    ...configDirs(ctx, 'crush').map((dir) => path.join(dir, 'crush.json')),
    ...dataDirs(ctx, 'crush').map((dir) => path.join(dir, 'crush.json')),
    ...(ctx.homeDir && process.platform !== 'win32' ? ['/etc/crush/crush.json'] : []),
  ]);
  for (const filePath of files) {
    const data = await readJsonObject(filePath, true);
    if (!data) continue;
    if (nonEmptyObject(data.providers)) {
      const hasEnabled = Object.values(data.providers).some(
        (provider) => nonEmptyObject(provider) && provider.disabled !== true
      );
      if (hasEnabled) return 'ready';
    }
    if (nonEmptyObject(data.models)) return 'ready';
  }
  return 'logged_out';
}

export async function checkGooseAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (hasAnyEnv(ctx.env, ['GOOSE_PROVIDER'])) return 'unknown';
  const files = uniquePaths([
    ...configDirs(ctx, 'goose').map((dir) => path.join(dir, 'config.yaml')),
    ...(ctx.env.APPDATA ? [path.join(ctx.env.APPDATA, 'Block', 'goose', 'config', 'config.yaml')] : []),
  ]);
  for (const filePath of files) {
    const text = await readTextFile(filePath);
    if (!text) continue;
    if (/^\s*(?:GOOSE_PROVIDER|active_provider)\s*:\s*\S+/m.test(text) || /^\s*configured\s*:\s*true\b/m.test(text)) {
      return 'ready';
    }
  }
  return 'logged_out';
}

const DSH_ENV_KEYS = [
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
] as const;

const DOTENV_CREDENTIAL_RE = /^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|TOKEN)\s*=\s*(?!["']?\s*["']?$)\S+/m;

export async function checkDshAuth(ctx: LocalAuthContext): Promise<AuthState> {
  if (hasAnyEnv(ctx.env, DSH_ENV_KEYS)) return 'unknown';
  const dshHome = ctx.env.DSH_HOME || (ctx.homeDir ? path.join(ctx.homeDir, '.dsh') : '');
  if (dshHome) {
    const dotenv = await readTextFile(path.join(dshHome, '.env'));
    if (dotenv && DOTENV_CREDENTIAL_RE.test(dotenv)) return 'ready';
    // Stock `dsh --profile headless` disables `.credentials.yaml`, so only defer when the user
    // both has stored credentials and customized the headless profile to reference them.
    const creds = await readTextFile(path.join(dshHome, '.credentials.yaml'));
    if (creds && creds.trim() !== '') {
      const patch = await readTextFile(path.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'));
      if (patch && /credential/i.test(patch)) return 'unknown';
    }
  }
  return 'logged_out';
}
