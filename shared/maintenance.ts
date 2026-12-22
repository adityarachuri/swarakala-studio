/**
 * Maintenance mode — one shared behavior contract for BOTH runtimes
 * (the Express dev/Node server in server.ts and the Cloudflare Worker in
 * worker/index.ts), so dev and production behave identically.
 *
 * Contract (see docs/ARCHITECTURE.md §7.5):
 * - When maintenance mode is ON, every request except the exempt list returns
 *   HTTP 503: a self-contained maintenance HTML page (inline CSS, no external
 *   assets), or JSON {"error":"maintenance",...} when the request accepts JSON
 *   (content negotiation on the Accept header).
 * - Always reachable, even when ON:
 *     GET  /__maintenance        → status JSON {enabled, since, message}
 *     POST /__maintenance/on|off → admin toggle, requires
 *                                  "Authorization: Bearer <MAINTENANCE_ADMIN_TOKEN>"
 *                                  (constant-time compare, never logged)
 *     GET  /healthz, /api/health, /health, /api/studio/health → health payloads
 *                                  include "maintenance": true|false
 * - When OFF there is zero behavior change: this module returns null and the
 *   runtime proceeds exactly as before.
 * - Boot override: env MAINTENANCE_MODE=true forces ON at process start;
 *   MAINTENANCE_MESSAGE sets the displayed message. Precedence: a stored runtime
 *   flag (state file / Durable Object, when reachable) wins over the env var.
 *
 * This module is runtime-agnostic: it only uses Web-standard APIs
 * (TextEncoder, Response) so it bundles into the Worker as-is. Platform
 * storage is injected as a MaintenanceStore (file store for Node, Durable
 * Object for the Worker).
 */

import {sanitizeText} from './aiStudio.ts';

export const MAINTENANCE_STATUS_PATH = '/__maintenance';
export const MAINTENANCE_ON_PATH = '/__maintenance/on';
export const MAINTENANCE_OFF_PATH = '/__maintenance/off';

export const DEFAULT_MAINTENANCE_MESSAGE =
  'SwaraKala Studio is temporarily down for maintenance. Please check back soon.';

/** Cap for the optional JSON body accepted on the admin toggle routes. */
export const MAX_ADMIN_BODY_BYTES = 16_384;
/** Max length of a custom maintenance message. */
export const MAX_MESSAGE_LENGTH = 300;

/** Health endpoints that must keep responding while maintenance mode is ON. */
export const HEALTH_PATHS: ReadonlySet<string> = new Set([
  '/healthz',
  '/api/health',
  '/health',
  '/api/studio/health',
]);

/**
 * The env keys maintenance mode reads (structural, so both Node's process.env
 * and the Worker's Env binding satisfy it without an index signature).
 */
export interface MaintenanceEnvLike {
  MAINTENANCE_MODE?: string;
  MAINTENANCE_MESSAGE?: string;
  MAINTENANCE_ADMIN_TOKEN?: string;
}

export interface MaintenanceState {
  enabled: boolean;
  /** ISO-8601 timestamp of when maintenance was enabled, null when disabled. */
  since: string | null;
  message: string | null;
}

/** Platform-specific persistence for the runtime flag (file, Durable Object, memory). */
export interface MaintenanceStore {
  read(): Promise<MaintenanceState | null>;
  write(state: MaintenanceState): Promise<void>;
}

/** Framework-agnostic reply: both runtimes convert this into their own response type. */
export interface MaintenanceReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface MaintenanceRequestInfo {
  pathname: string;
  method: string;
  authorization?: string | null;
  accept?: string | null;
  contentLength?: number | null;
  /** Reads the raw request body (only called for the admin toggle routes). */
  readBody?: () => Promise<string>;
}

export interface MaintenanceController {
  getState(): Promise<MaintenanceState>;
  setEnabled(enabled: boolean, message?: string | null): Promise<MaintenanceState>;
  /** Constant-time bearer-token check; false when no admin token is configured. */
  authorize(authHeader: string | null | undefined): boolean;
}

export interface MaintenanceControllerOptions {
  env?: MaintenanceEnvLike;
  store?: MaintenanceStore | null;
  now?: () => Date;
}

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

/** Env flag values that count as "true" for MAINTENANCE_MODE. */
export function isTruthyFlag(value: string | null | undefined): boolean {
  if (value == null) return false;
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Normalizes an optional custom message (trim, strip control chars, cap length). */
export function cleanMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = sanitizeText(value, MAX_MESSAGE_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

export function isMaintenanceState(value: unknown): value is MaintenanceState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o.enabled === 'boolean' &&
    (o.since == null || typeof o.since === 'string') &&
    (o.message == null || typeof o.message === 'string')
  );
}

/** Validates unknown data (e.g. read from a store) and coerces missing fields to null. */
export function normalizeMaintenanceState(value: unknown): MaintenanceState | null {
  if (!isMaintenanceState(value)) return null;
  return {
    enabled: value.enabled,
    since: typeof value.since === 'string' ? value.since : null,
    message: typeof value.message === 'string' ? value.message : null,
  };
}

/** Boot state derived from env vars alone (MAINTENANCE_MODE / MAINTENANCE_MESSAGE). */
function envBootState(env: MaintenanceEnvLike, now: () => Date): MaintenanceState {
  const message = cleanMessage(env.MAINTENANCE_MESSAGE);
  if (isTruthyFlag(env.MAINTENANCE_MODE)) {
    return {enabled: true, since: now().toISOString(), message: message ?? DEFAULT_MAINTENANCE_MESSAGE};
  }
  return {enabled: false, since: null, message};
}

/** Simple in-memory store (fallback when no persistent store is bound). */
export interface MemoryStore extends MaintenanceStore {
  /** Clears the stored state (read() returns null again). */
  reset(): void;
}

export function createMemoryStore(initial: MaintenanceState | null = null): MemoryStore {
  let current = initial;
  return {
    async read(): Promise<MaintenanceState | null> {
      return current;
    },
    async write(state: MaintenanceState): Promise<void> {
      current = {...state};
    },
    reset(): void {
      current = null;
    },
  };
}

export function createMaintenanceController(options: MaintenanceControllerOptions = {}): MaintenanceController {
  const env = options.env ?? {};
  const store = options.store ?? null;
  const now = options.now ?? (() => new Date());

  async function getState(): Promise<MaintenanceState> {
    if (store) {
      try {
        // Precedence: a stored runtime flag (when the store is reachable) wins over the env var.
        const stored = normalizeMaintenanceState(await store.read());
        if (stored) return stored;
      } catch {
        // Store unreachable (e.g. Durable Object unavailable): fall back to the env boot flag.
      }
    }
    return envBootState(env, now);
  }

  async function setEnabled(enabled: boolean, message?: string | null): Promise<MaintenanceState> {
    let since: string | null = null;
    if (enabled) {
      const prev = await getState();
      // Keep the original "since" when re-enabling an already-enabled mode.
      since = prev.enabled && prev.since ? prev.since : now().toISOString();
    }
    const next: MaintenanceState = {
      enabled,
      since,
      message: enabled
        ? (cleanMessage(message) ?? cleanMessage(env.MAINTENANCE_MESSAGE) ?? DEFAULT_MAINTENANCE_MESSAGE)
        : null,
    };
    if (store) await store.write(next);
    return next;
  }

  function authorize(authHeader: string | null | undefined): boolean {
    return isAuthorized(authHeader, env.MAINTENANCE_ADMIN_TOKEN);
  }

  return {getState, setEnabled, authorize};
}

/**
 * Constant-time string comparison (the loop bound depends only on the input
 * lengths, never on the content), so the admin token check does not leak
 * through timing.
 */
export function safeTokenEquals(provided: string, expected: string): boolean {
  if (expected.length === 0) return false;
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < maxLen; i++) {
    const x = i < a.length ? a[i] : 0;
    const y = i < b.length ? b[i] : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

/**
 * Checks an Authorization header against the configured admin token.
 * Returns false when no MAINTENANCE_ADMIN_TOKEN is configured (the admin
 * toggle stays disabled). The token is never logged anywhere.
 */
export function isAuthorized(
  authHeader: string | null | undefined,
  expectedToken: string | null | undefined
): boolean {
  if (!expectedToken) return false;
  if (!authHeader) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authHeader.trim());
  if (!match) return false;
  return safeTokenEquals(match[1], expectedToken);
}

/**
 * Content negotiation: JSON when the Accept header says the client accepts
 * JSON (and does not prefer HTML), otherwise the HTML maintenance page.
 * Browser navigations send "text/html,..." and get the page; API clients and
 * curl (wildcard or application/json Accept) get JSON.
 */
export function acceptsJson(accept: string | null | undefined): boolean {
  if (!accept) return false;
  const normalized = accept.toLowerCase();
  if (normalized.includes('text/html')) return false;
  return (
    normalized.includes('application/json') ||
    normalized.includes('application/*') ||
    normalized.includes('*/*')
  );
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Self-contained maintenance page: a single HTML document with inline CSS
 * only — no external assets, scripts, or fonts. The message is HTML-escaped.
 */
export function renderMaintenancePage(message: string | null): string {
  const text = escapeHtml(message ?? DEFAULT_MAINTENANCE_MESSAGE);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    '<title>SwaraKala Studio — Under Maintenance</title>',
    '<style>',
    ':root { color-scheme: dark; }',
    'body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #0f1220; color: #e8e6f0; }',
    'main { max-width: 34rem; padding: 2.5rem 1.5rem; text-align: center; }',
    '.badge { display: inline-block; padding: 0.25rem 0.75rem; border: 1px solid #3d3a5c; border-radius: 999px; font-size: 0.72rem; letter-spacing: 0.14em; text-transform: uppercase; color: #9d97c4; margin-bottom: 1.25rem; }',
    'h1 { font-size: 1.55rem; line-height: 1.3; margin: 0 0 0.75rem; }',
    'p { line-height: 1.6; color: #b9b5d0; margin: 0; overflow-wrap: anywhere; }',
    '</style>',
    '</head>',
    '<body>',
    '<main>',
    '<span class="badge">Maintenance</span>',
    '<h1>SwaraKala Studio is temporarily unavailable</h1>',
    `<p>${text}</p>`,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}

export function jsonReply(status: number, data: unknown, extraHeaders: Record<string, string> = {}): MaintenanceReply {
  return {
    status,
    headers: {'Content-Type': JSON_CONTENT_TYPE, 'Cache-Control': 'no-store', ...extraHeaders},
    body: JSON.stringify(data),
  };
}

/** GET /__maintenance status payload. */
export function statusReply(state: MaintenanceState): MaintenanceReply {
  return jsonReply(200, {enabled: state.enabled, since: state.since, message: state.message});
}

/** The 503 reply for non-exempt routes while maintenance mode is ON. */
export function maintenanceReply(state: MaintenanceState, accept: string | null | undefined): MaintenanceReply {
  if (acceptsJson(accept)) {
    return jsonReply(503, {
      error: 'maintenance',
      message: state.message ?? DEFAULT_MAINTENANCE_MESSAGE,
      since: state.since,
    });
  }
  return {
    status: 503,
    headers: {'Content-Type': HTML_CONTENT_TYPE, 'Cache-Control': 'no-store'},
    body: renderMaintenancePage(state.message),
  };
}

/** Converts a MaintenanceReply into a Fetch-API Response (Worker runtime). */
export function toFetchResponse(reply: MaintenanceReply): Response {
  return new Response(reply.body, {status: reply.status, headers: reply.headers});
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1);
  return pathname;
}

async function handleToggle(
  enable: boolean,
  info: MaintenanceRequestInfo,
  controller: MaintenanceController
): Promise<MaintenanceReply> {
  if (!controller.authorize(info.authorization)) {
    return jsonReply(401, {error: 'Unauthorized.'}, {'WWW-Authenticate': 'Bearer'});
  }
  if (info.contentLength != null && info.contentLength > MAX_ADMIN_BODY_BYTES) {
    return jsonReply(413, {error: 'Request payload too large.'});
  }
  let message: string | null | undefined;
  if (info.readBody) {
    let raw: string;
    try {
      raw = await info.readBody();
    } catch {
      return jsonReply(413, {error: 'Request payload too large.'});
    }
    if (raw.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return jsonReply(400, {error: 'Malformed JSON request body.'});
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        message = cleanMessage((parsed as Record<string, unknown>).message) ?? undefined;
      }
    }
  }
  const state = await controller.setEnabled(enable, message);
  return statusReply(state);
}

/**
 * Central request gate used by both runtimes. Returns:
 * - a reply for the /__maintenance admin routes (always handled, ON or OFF),
 * - a 503 reply for every other non-exempt route while maintenance mode is ON,
 * - null when the runtime should proceed normally (maintenance OFF, or an
 *   exempt health route — the runtime health handlers add "maintenance" to
 *   their own payload).
 */
export async function handleMaintenanceRequest(
  info: MaintenanceRequestInfo,
  controller: MaintenanceController
): Promise<MaintenanceReply | null> {
  const path = normalizePathname(info.pathname);
  const method = info.method.toUpperCase();

  if (path === MAINTENANCE_STATUS_PATH || path === MAINTENANCE_ON_PATH || path === MAINTENANCE_OFF_PATH) {
    if (path === MAINTENANCE_STATUS_PATH && method === 'GET') {
      return statusReply(await controller.getState());
    }
    if ((path === MAINTENANCE_ON_PATH || path === MAINTENANCE_OFF_PATH) && method === 'POST') {
      return handleToggle(path === MAINTENANCE_ON_PATH, info, controller);
    }
    return jsonReply(405, {error: 'Method not allowed.'}, {
      Allow: path === MAINTENANCE_STATUS_PATH ? 'GET' : 'POST',
    });
  }

  // Health endpoints stay reachable; each runtime merges "maintenance" into its health payload.
  if ((method === 'GET' || method === 'HEAD') && HEALTH_PATHS.has(path)) {
    return null;
  }

  const state = await controller.getState();
  if (!state.enabled) return null;
  return maintenanceReply(state, info.accept);
}
