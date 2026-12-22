import {describe, expect, it, vi} from 'vitest';
import {
  acceptsJson,
  cleanMessage,
  createMaintenanceController,
  createMemoryStore,
  DEFAULT_MAINTENANCE_MESSAGE,
  escapeHtml,
  handleMaintenanceRequest,
  HEALTH_PATHS,
  isAuthorized,
  isMaintenanceState,
  isTruthyFlag,
  jsonReply,
  maintenanceReply,
  MAX_ADMIN_BODY_BYTES,
  normalizeMaintenanceState,
  renderMaintenancePage,
  safeTokenEquals,
  statusReply,
  toFetchResponse,
  type MaintenanceRequestInfo,
  type MaintenanceState,
  type MaintenanceStore,
} from '../../shared/maintenance';

const NOW = new Date('2026-02-03T04:05:06.000Z');
const now = () => NOW;

const ON_STATE: MaintenanceState = {enabled: true, since: '2026-01-01T00:00:00.000Z', message: 'Back at 6pm'};

function makeController(over: {env?: Record<string, string | undefined>; store?: MaintenanceStore | null} = {}) {
  return createMaintenanceController({env: over.env ?? {}, store: over.store ?? null, now});
}

function req(over: Partial<MaintenanceRequestInfo> = {}): MaintenanceRequestInfo {
  return {pathname: '/', method: 'GET', ...over};
}

describe('isTruthyFlag', () => {
  it('treats only true/1/yes/on (any case, trimmed) as true', () => {
    expect(isTruthyFlag(undefined)).toBe(false);
    expect(isTruthyFlag(null)).toBe(false);
    expect(isTruthyFlag('')).toBe(false);
    expect(isTruthyFlag('false')).toBe(false);
    expect(isTruthyFlag('0')).toBe(false);
    expect(isTruthyFlag('no')).toBe(false);
    expect(isTruthyFlag('off')).toBe(false);
    expect(isTruthyFlag('2')).toBe(false);
    expect(isTruthyFlag(' true ')).toBe(true);
    expect(isTruthyFlag('TRUE')).toBe(true);
    expect(isTruthyFlag('1')).toBe(true);
    expect(isTruthyFlag('Yes')).toBe(true);
    expect(isTruthyFlag('on')).toBe(true);
  });
});

describe('cleanMessage', () => {
  it('normalizes and caps messages', () => {
    expect(cleanMessage(undefined)).toBeNull();
    expect(cleanMessage(42)).toBeNull();
    expect(cleanMessage('')).toBeNull();
    expect(cleanMessage('   ')).toBeNull();
    expect(cleanMessage('  hello  ')).toBe('hello');
    expect(cleanMessage('a\u0000b\u007F')).toBe('a b');
    expect(cleanMessage('x'.repeat(500))).toBe('x'.repeat(300));
  });
});

describe('maintenance state validation', () => {
  it('accepts only well-shaped states', () => {
    expect(isMaintenanceState(null)).toBe(false);
    expect(isMaintenanceState(5)).toBe(false);
    expect(isMaintenanceState('x')).toBe(false);
    expect(isMaintenanceState([])).toBe(false);
    expect(isMaintenanceState({})).toBe(false);
    expect(isMaintenanceState({enabled: 'yes'})).toBe(false);
    expect(isMaintenanceState({enabled: true, since: 5})).toBe(false);
    expect(isMaintenanceState({enabled: true, message: 5})).toBe(false);
    expect(isMaintenanceState({enabled: true})).toBe(true);
    expect(isMaintenanceState(ON_STATE)).toBe(true);
  });

  it('normalizes valid states and rejects invalid ones', () => {
    expect(normalizeMaintenanceState({enabled: 'yes'})).toBeNull();
    expect(normalizeMaintenanceState(null)).toBeNull();
    expect(normalizeMaintenanceState({enabled: true})).toEqual({enabled: true, since: null, message: null});
    expect(normalizeMaintenanceState(ON_STATE)).toEqual(ON_STATE);
  });
});

describe('createMemoryStore', () => {
  it('round-trips state and supports an initial value', async () => {
    const store = createMemoryStore();
    expect(await store.read()).toBeNull();
    await store.write(ON_STATE);
    expect(await store.read()).toEqual(ON_STATE);
    const seeded = createMemoryStore(ON_STATE);
    expect(await seeded.read()).toEqual(ON_STATE);
  });

  it('reset clears the stored state', async () => {
    const store = createMemoryStore(ON_STATE);
    expect(await store.read()).toEqual(ON_STATE);
    store.reset();
    expect(await store.read()).toBeNull();
  });
});

describe('createMaintenanceController.getState', () => {
  it('defaults to disabled with no env and no store', async () => {
    expect(await makeController().getState()).toEqual({enabled: false, since: null, message: null});
  });

  it('works with no options at all (default clock)', async () => {
    const c = createMaintenanceController();
    expect(await c.getState()).toEqual({enabled: false, since: null, message: null});
    const on = await createMaintenanceController({env: {MAINTENANCE_MODE: 'true'}}).getState();
    expect(on.enabled).toBe(true);
    expect(on.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('boots ON from MAINTENANCE_MODE with the default message', async () => {
    const c = makeController({env: {MAINTENANCE_MODE: 'true'}});
    expect(await c.getState()).toEqual({enabled: true, since: NOW.toISOString(), message: DEFAULT_MAINTENANCE_MESSAGE});
  });

  it('uses MAINTENANCE_MESSAGE when set', async () => {
    const c = makeController({env: {MAINTENANCE_MODE: 'yes', MAINTENANCE_MESSAGE: '  Drums being tuned  '}});
    expect(await c.getState()).toEqual({enabled: true, since: NOW.toISOString(), message: 'Drums being tuned'});
  });

  it('stays off but keeps the env message when MAINTENANCE_MODE is falsy', async () => {
    const c = makeController({env: {MAINTENANCE_MODE: '0', MAINTENANCE_MESSAGE: 'note'}});
    expect(await c.getState()).toEqual({enabled: false, since: null, message: 'note'});
  });

  it('prefers a stored runtime flag over the env boot flag', async () => {
    const c = makeController({
      env: {MAINTENANCE_MODE: 'true'},
      store: createMemoryStore({enabled: false, since: null, message: null}),
    });
    expect(await c.getState()).toEqual({enabled: false, since: null, message: null});
  });

  it('falls back to the env boot flag when the store has no state', async () => {
    const c = makeController({env: {MAINTENANCE_MODE: 'on'}, store: createMemoryStore()});
    expect((await c.getState()).enabled).toBe(true);
  });

  it('falls back to the env boot flag when the store read throws', async () => {
    const store: MaintenanceStore = {
      read: async () => {
        throw new Error('store down');
      },
      write: async () => {},
    };
    const c = makeController({env: {MAINTENANCE_MODE: '1'}, store});
    expect((await c.getState()).enabled).toBe(true);
  });

  it('ignores a corrupt stored value and uses the env boot flag', async () => {
    const store: MaintenanceStore = {
      read: async () => ({enabled: 'yes'} as unknown as MaintenanceState),
      write: async () => {},
    };
    const c = makeController({store});
    expect(await c.getState()).toEqual({enabled: false, since: null, message: null});
  });
});

describe('createMaintenanceController.setEnabled', () => {
  it('enables with since=now and the default message, persisting to the store', async () => {
    const store = createMemoryStore();
    const c = makeController({store});
    const s = await c.setEnabled(true);
    expect(s).toEqual({enabled: true, since: NOW.toISOString(), message: DEFAULT_MAINTENANCE_MESSAGE});
    expect(await store.read()).toEqual(s);
  });

  it('uses the provided message when enabling', async () => {
    const c = makeController();
    expect((await c.setEnabled(true, '  custom  ')).message).toBe('custom');
  });

  it('falls back to the env message, then the default message', async () => {
    expect((await makeController({env: {MAINTENANCE_MESSAGE: 'env msg'}}).setEnabled(true)).message).toBe('env msg');
    expect((await makeController().setEnabled(true)).message).toBe(DEFAULT_MAINTENANCE_MESSAGE);
  });

  it('keeps the original since when re-enabling while already on', async () => {
    const c = makeController({store: createMemoryStore(ON_STATE)});
    expect((await c.setEnabled(true)).since).toBe(ON_STATE.since);
  });

  it('disables with null since/message and writes it to the store', async () => {
    const store = createMemoryStore(ON_STATE);
    const c = makeController({store});
    expect(await c.setEnabled(false)).toEqual({enabled: false, since: null, message: null});
    expect(await store.read()).toEqual({enabled: false, since: null, message: null});
  });

  it('propagates store write failures', async () => {
    const store: MaintenanceStore = {
      read: async () => null,
      write: async () => {
        throw new Error('read-only');
      },
    };
    const c = makeController({store});
    await expect(c.setEnabled(true)).rejects.toThrow('read-only');
  });
});

describe('token comparison', () => {
  it('safeTokenEquals is content-based and constant-time-shaped', () => {
    expect(safeTokenEquals('abc', 'abc')).toBe(true);
    expect(safeTokenEquals('abc', 'abd')).toBe(false);
    expect(safeTokenEquals('abc', 'abcd')).toBe(false);
    expect(safeTokenEquals('abcd', 'abc')).toBe(false);
    expect(safeTokenEquals('', 'x')).toBe(false);
    expect(safeTokenEquals('x', '')).toBe(false);
    expect(safeTokenEquals('tök€n', 'tök€n')).toBe(true);
    expect(safeTokenEquals('tök€n', 'tök€X')).toBe(false);
  });

  it('isAuthorized only accepts a matching Bearer token', () => {
    expect(isAuthorized(undefined, 'tok')).toBe(false);
    expect(isAuthorized(null, 'tok')).toBe(false);
    expect(isAuthorized('Bearer tok', undefined)).toBe(false);
    expect(isAuthorized('Bearer tok', '')).toBe(false);
    expect(isAuthorized('Basic tok', 'tok')).toBe(false);
    expect(isAuthorized('Bearer', 'tok')).toBe(false);
    expect(isAuthorized('Bearer tok extra', 'tok')).toBe(false);
    expect(isAuthorized('Bearer tok', 'tok')).toBe(true);
    expect(isAuthorized('bearer TOK', 'TOK')).toBe(true);
    expect(isAuthorized('  Bearer   tok  ', 'tok')).toBe(true);
    expect(isAuthorized('Bearer nope', 'tok')).toBe(false);
  });

  it('controller.authorize uses MAINTENANCE_ADMIN_TOKEN and fails closed', () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    expect(c.authorize('Bearer sekret')).toBe(true);
    expect(c.authorize('Bearer wrong')).toBe(false);
    expect(c.authorize(undefined)).toBe(false);
    expect(makeController().authorize('Bearer sekret')).toBe(false);
  });
});

describe('acceptsJson', () => {
  it('negotiates on the Accept header', () => {
    expect(acceptsJson(undefined)).toBe(false);
    expect(acceptsJson(null)).toBe(false);
    expect(acceptsJson('')).toBe(false);
    expect(acceptsJson('text/html')).toBe(false);
    expect(acceptsJson('text/html,application/xhtml+xml,image/avif,*/*;q=0.8')).toBe(false);
    expect(acceptsJson('application/json')).toBe(true);
    expect(acceptsJson('application/json; charset=utf-8')).toBe(true);
    expect(acceptsJson('*/*')).toBe(true);
    expect(acceptsJson('application/*')).toBe(true);
    expect(acceptsJson('text/plain')).toBe(false);
    expect(acceptsJson('application/xml')).toBe(false);
  });
});

describe('maintenance page rendering', () => {
  it('escapeHtml escapes all HTML-significant characters', () => {
    expect(escapeHtml(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&#39;f');
  });

  it('renders a self-contained page with the default message', () => {
    const page = renderMaintenancePage(null);
    expect(page).toContain(DEFAULT_MAINTENANCE_MESSAGE);
    expect(page).toContain('<style>');
    expect(page).toContain('<!doctype html>');
    expect(page).not.toContain('<script');
    expect(page).not.toMatch(/https?:\/\//i);
  });

  it('escapes a custom (potentially hostile) message', () => {
    const page = renderMaintenancePage('<script>alert(1)</script>');
    expect(page).toContain('&lt;script&gt;');
    expect(page).not.toContain('<script>alert');
  });
});

describe('reply builders', () => {
  it('jsonReply sets status, JSON content type, no-store and extra headers', () => {
    const r = jsonReply(418, {a: 1}, {Allow: 'GET'});
    expect(r.status).toBe(418);
    expect(r.headers['Content-Type']).toBe('application/json; charset=utf-8');
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(r.headers.Allow).toBe('GET');
    expect(JSON.parse(r.body)).toEqual({a: 1});
  });

  it('statusReply returns the status payload', () => {
    const r = statusReply(ON_STATE);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({enabled: true, since: ON_STATE.since, message: ON_STATE.message});
  });

  it('maintenanceReply returns 503 JSON when the client accepts JSON', () => {
    const r = maintenanceReply(ON_STATE, 'application/json');
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body)).toEqual({error: 'maintenance', message: 'Back at 6pm', since: ON_STATE.since});
    const def = maintenanceReply({enabled: true, since: null, message: null}, '*/*');
    expect(JSON.parse(def.body)).toEqual({error: 'maintenance', message: DEFAULT_MAINTENANCE_MESSAGE, since: null});
  });

  it('maintenanceReply returns the 503 HTML page otherwise', () => {
    const r = maintenanceReply(ON_STATE, 'text/html');
    expect(r.status).toBe(503);
    expect(r.headers['Content-Type']).toBe('text/html; charset=utf-8');
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(r.body).toBe(renderMaintenancePage(ON_STATE.message));
  });

  it('toFetchResponse converts a reply into a Fetch Response', async () => {
    const reply = maintenanceReply(ON_STATE, 'application/json');
    const res = toFetchResponse(reply);
    expect(res.status).toBe(503);
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe(reply.body);
  });
});

describe('handleMaintenanceRequest', () => {
  const admin = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});

  it('serves GET /__maintenance status (also with a trailing slash)', async () => {
    const r1 = await handleMaintenanceRequest(req({pathname: '/__maintenance'}), admin);
    expect(r1?.status).toBe(200);
    expect(JSON.parse(r1!.body)).toEqual({enabled: false, since: null, message: null});
    const r2 = await handleMaintenanceRequest(req({pathname: '/__maintenance/'}), admin);
    expect(r2?.status).toBe(200);
  });

  it('rejects wrong methods on the admin routes with 405 + Allow', async () => {
    const r1 = await handleMaintenanceRequest(req({pathname: '/__maintenance', method: 'POST'}), admin);
    expect(r1?.status).toBe(405);
    expect(r1?.headers.Allow).toBe('GET');
    const r2 = await handleMaintenanceRequest(req({pathname: '/__maintenance/on'}), admin);
    expect(r2?.status).toBe(405);
    expect(r2?.headers.Allow).toBe('POST');
    const r3 = await handleMaintenanceRequest(req({pathname: '/__maintenance/off', method: 'DELETE'}), admin);
    expect(r3?.status).toBe(405);
    expect(r3?.headers.Allow).toBe('POST');
  });

  it('returns 401 when no admin token is configured or the token is missing/wrong', async () => {
    const noToken = await handleMaintenanceRequest(req({pathname: '/__maintenance/on', method: 'POST'}), makeController());
    expect(noToken?.status).toBe(401);
    expect(noToken?.headers['WWW-Authenticate']).toBe('Bearer');
    const missing = await handleMaintenanceRequest(req({pathname: '/__maintenance/on', method: 'POST'}), admin);
    expect(missing?.status).toBe(401);
    const wrong = await handleMaintenanceRequest(
      req({pathname: '/__maintenance/on', method: 'POST', authorization: 'Bearer nope'}),
      admin
    );
    expect(wrong?.status).toBe(401);
  });

  it('toggles ON with the right token (lowercase method) and no body', async () => {
    const store = createMemoryStore();
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}, store});
    const r = await handleMaintenanceRequest(
      req({pathname: '/__maintenance/on', method: 'post', authorization: 'Bearer sekret'}),
      c
    );
    expect(r?.status).toBe(200);
    const body = JSON.parse(r!.body);
    expect(body).toEqual({enabled: true, since: NOW.toISOString(), message: DEFAULT_MAINTENANCE_MESSAGE});
    expect(await store.read()).toEqual(body);
  });

  it('accepts an optional JSON body with a custom message', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    const r = await handleMaintenanceRequest(
      req({
        pathname: '/__maintenance/on',
        method: 'POST',
        authorization: 'Bearer sekret',
        readBody: async () => JSON.stringify({message: '  drums  '}),
      }),
      c
    );
    expect(r?.status).toBe(200);
    expect(JSON.parse(r!.body).message).toBe('drums');
  });

  it('ignores non-object, array, or message-less JSON bodies', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    for (const raw of ['5', '[1,2]', '"text"', '{"other":1}', '{"message":123}', '{"message":"   "}', '']) {
      const r = await handleMaintenanceRequest(
        req({pathname: '/__maintenance/on', method: 'POST', authorization: 'Bearer sekret', readBody: async () => raw}),
        c
      );
      expect(r?.status).toBe(200);
      expect(JSON.parse(r!.body).message).toBe(DEFAULT_MAINTENANCE_MESSAGE);
    }
  });

  it('returns 400 for a malformed JSON body', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    const r = await handleMaintenanceRequest(
      req({pathname: '/__maintenance/on', method: 'POST', authorization: 'Bearer sekret', readBody: async () => '{oops'}),
      c
    );
    expect(r?.status).toBe(400);
    expect(JSON.parse(r!.body).error).toMatch(/malformed/i);
  });

  it('returns 413 when the declared content length exceeds the cap (body never read)', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    const readBody = vi.fn(async () => '{}');
    const r = await handleMaintenanceRequest(
      req({
        pathname: '/__maintenance/on',
        method: 'POST',
        authorization: 'Bearer sekret',
        contentLength: MAX_ADMIN_BODY_BYTES + 1,
        readBody,
      }),
      c
    );
    expect(r?.status).toBe(413);
    expect(readBody).not.toHaveBeenCalled();
  });

  it('allows a body exactly at the cap', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    const r = await handleMaintenanceRequest(
      req({
        pathname: '/__maintenance/on',
        method: 'POST',
        authorization: 'Bearer sekret',
        contentLength: MAX_ADMIN_BODY_BYTES,
        readBody: async () => '',
      }),
      c
    );
    expect(r?.status).toBe(200);
  });

  it('returns 413 when reading the body fails', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}});
    const r = await handleMaintenanceRequest(
      req({
        pathname: '/__maintenance/on',
        method: 'POST',
        authorization: 'Bearer sekret',
        contentLength: null,
        readBody: async () => {
          throw new Error('too big');
        },
      }),
      c
    );
    expect(r?.status).toBe(413);
  });

  it('toggles OFF without a readBody callback', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}, store: createMemoryStore(ON_STATE)});
    const r = await handleMaintenanceRequest(
      req({pathname: '/__maintenance/off', method: 'POST', authorization: 'Bearer sekret'}),
      c
    );
    expect(r?.status).toBe(200);
    expect(JSON.parse(r!.body)).toEqual({enabled: false, since: null, message: null});
  });

  it('passes through (null) when OFF, including unknown /__maintenance subpaths', async () => {
    const c = makeController();
    expect(await handleMaintenanceRequest(req({pathname: '/'}), c)).toBeNull();
    expect(await handleMaintenanceRequest(req({pathname: '/api/studio/compose', method: 'POST'}), c)).toBeNull();
    expect(await handleMaintenanceRequest(req({pathname: '/__maintenance/foo'}), c)).toBeNull();
  });

  it('exempts health endpoints (GET/HEAD) even when ON', async () => {
    const c = makeController({store: createMemoryStore(ON_STATE)});
    for (const p of ['/healthz', '/api/health', '/health', '/api/studio/health']) {
      expect(await handleMaintenanceRequest(req({pathname: p, method: 'GET'}), c)).toBeNull();
      expect(await handleMaintenanceRequest(req({pathname: p, method: 'HEAD'}), c)).toBeNull();
    }
    expect(HEALTH_PATHS.has('/api/studio/health')).toBe(true);
    // A non-GET on a health path is NOT exempt → 503 while ON.
    const r = await handleMaintenanceRequest(req({pathname: '/healthz', method: 'POST'}), c);
    expect(r?.status).toBe(503);
  });

  it('serves 503 HTML or JSON by Accept header when ON', async () => {
    const c = makeController({store: createMemoryStore(ON_STATE)});
    const html = await handleMaintenanceRequest(
      req({pathname: '/anything', accept: 'text/html,application/xhtml+xml,*/*;q=0.8'}),
      c
    );
    expect(html?.status).toBe(503);
    expect(html?.headers['Content-Type']).toBe('text/html; charset=utf-8');
    expect(html?.body).toContain('Back at 6pm');
    expect(html?.body).toContain('<style>');

    const json = await handleMaintenanceRequest(
      req({pathname: '/api/studio/compose', method: 'POST', accept: 'application/json'}),
      c
    );
    expect(json?.status).toBe(503);
    expect(JSON.parse(json!.body)).toEqual({error: 'maintenance', message: 'Back at 6pm', since: ON_STATE.since});

    const wildcard = await handleMaintenanceRequest(req({pathname: '/x', accept: '*/*'}), c);
    expect(wildcard?.headers['Content-Type']).toBe('application/json; charset=utf-8');

    const noAccept = await handleMaintenanceRequest(req({pathname: '/x', accept: null}), c);
    expect(noAccept?.headers['Content-Type']).toBe('text/html; charset=utf-8');
  });

  it('503s unknown /__maintenance subpaths when ON but passes them when OFF', async () => {
    const on = makeController({store: createMemoryStore(ON_STATE)});
    expect((await handleMaintenanceRequest(req({pathname: '/__maintenance/other'}), on))?.status).toBe(503);
    const off = makeController();
    expect(await handleMaintenanceRequest(req({pathname: '/__maintenance/other'}), off)).toBeNull();
  });

  it('keeps the admin routes reachable when ON', async () => {
    const c = makeController({env: {MAINTENANCE_ADMIN_TOKEN: 'sekret'}, store: createMemoryStore(ON_STATE)});
    const status = await handleMaintenanceRequest(req({pathname: '/__maintenance'}), c);
    expect(status?.status).toBe(200);
    expect(JSON.parse(status!.body).enabled).toBe(true);
    const off = await handleMaintenanceRequest(
      req({pathname: '/__maintenance/off', method: 'POST', authorization: 'Bearer sekret'}),
      c
    );
    expect(off?.status).toBe(200);
    expect(JSON.parse(off!.body).enabled).toBe(false);
  });

  it('escapes the maintenance message in the 503 HTML page', async () => {
    const c = makeController({
      store: createMemoryStore({enabled: true, since: null, message: '<img src=x onerror=alert(1)>'}),
    });
    const r = await handleMaintenanceRequest(req({pathname: '/', accept: 'text/html'}), c);
    expect(r?.body).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(r?.body).not.toContain('<img');
  });
});
