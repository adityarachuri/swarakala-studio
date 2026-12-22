import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import worker, {
  MaintenanceStoreDO,
  memoryMaintenanceStore,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
  type Env,
} from '../../worker/index';

function geminiSuccessResponse(payload: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      candidates: [{content: {parts: [{text: JSON.stringify(payload)}]}}],
    }),
    {status: 200}
  );
}

const baseEnv: Env = {GEMINI_API_KEY: 'test-key-123'};

describe('worker fetch handler', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('GET /api/studio/health', () => {
    it('reports aiReady=true when GEMINI_API_KEY is set', async () => {
      const res = await worker.fetch(new Request('https://example.com/api/studio/health'), baseEnv);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({status: 'ok', aiReady: true, runtime: 'cloudflare-workers', maintenance: false});
    });

    it('reports aiReady=false when GEMINI_API_KEY is missing', async () => {
      const res = await worker.fetch(new Request('https://example.com/api/studio/health'), {});
      expect((await res.json()).aiReady).toBe(false);
    });

    it('applies the shared security headers', async () => {
      const res = await worker.fetch(new Request('https://example.com/api/studio/health'), baseEnv);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    });
  });

  describe('POST /api/studio/* without a configured secret', () => {
    it('returns 503 when GEMINI_API_KEY is not configured', async () => {
      const req = new Request('https://example.com/api/studio/compose', {
        method: 'POST',
        body: JSON.stringify({prompt: 'x', tradition: 'western'}),
      });
      const res = await worker.fetch(req, {});
      expect(res.status).toBe(503);
    });
  });

  describe('POST /api/studio/compose', () => {
    it('rejects malformed JSON bodies with 400', async () => {
      const req = new Request('https://example.com/api/studio/compose', {
        method: 'POST',
        body: '{not valid json',
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/malformed/i);
    });

    it('rejects a missing prompt / invalid tradition with 400', async () => {
      const req = new Request('https://example.com/api/studio/compose', {
        method: 'POST',
        body: JSON.stringify({prompt: '', tradition: 'bogus'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(400);
    });

    it('returns a sanitized, 200 composition on a successful upstream Gemini call', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          geminiSuccessResponse({
            title: 'Dawn Raga',
            subtitle: 'Carnatic · Mayamalavagowla',
            bpm: 90,
            tanpuraFifthMode: 'Pa',
            tracks: [{name: 'Melody', role: 'melody', instrument: 'veena', notes: []}],
            pedagogy: {
              chordProgression: '',
              performanceGuidance: '',
              sahityaOrLyrics: '',
              solkattuOrBol: '',
              sourceAttributionNote: 'Original studio composition.',
            },
          })
        )
      );

      const req = new Request('https://example.com/api/studio/compose', {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'A dawn raga alap',
          tradition: 'carnatic',
          scaleName: 'Mayamalavagowla',
          scaleSemitones: [0, 1, 4, 5, 7, 8, 11],
          talaName: 'Adi',
          totalSteps: 16,
        }),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.title).toBe('Dawn Raga');
      expect(body.bpm).toBe(90);
      expect(body.tracks).toHaveLength(1);
      expect(body.tracks[0].instrument).toBe('veena');
    });

    it('maps an upstream 503 into a safe 503 JSON error without leaking internals', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response('upstream overloaded', {status: 503}))
      );
      const req = new Request('https://example.com/api/studio/compose', {
        method: 'POST',
        body: JSON.stringify({prompt: 'x', tradition: 'western'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).not.toContain('upstream overloaded');
    });
  });

  describe('POST /api/studio/variation', () => {
    it('rejects a missing instruction with 400', async () => {
      const req = new Request('https://example.com/api/studio/variation', {
        method: 'POST',
        body: JSON.stringify({instruction: ''}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(400);
    });

    it('returns a sanitized variation on a successful upstream call', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          geminiSuccessResponse({
            title: 'Variation',
            subtitle: 'Sub',
            bpm: 110,
            tracks: [{name: 'Melody', role: 'melody', instrument: 'sitar', notes: []}],
            pedagogy: {},
          })
        )
      );
      const req = new Request('https://example.com/api/studio/variation', {
        method: 'POST',
        body: JSON.stringify({instruction: 'Make it faster', tradition: 'hindustani', tracks: []}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.bpm).toBe(110);
      expect(body.tracks[0].instrument).toBe('sitar');
    });
  });

  describe('POST /api/studio/analyze', () => {
    it('returns the parsed analysis payload from a successful upstream call', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          geminiSuccessResponse({
            summary: 'Mostly in-scale',
            scaleAdherencePercent: 92,
            outOfScaleNotes: [],
            rhythmicAlignment: 'Aligned to Sam',
            pedagogicalDrills: [],
            directorSuggestions: [],
          })
        )
      );
      const req = new Request('https://example.com/api/studio/analyze', {
        method: 'POST',
        body: JSON.stringify({tradition: 'carnatic', scaleName: 'Mayamalavagowla', talaName: 'Adi', melodyNotes: []}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(200);
      expect((await res.json()).scaleAdherencePercent).toBe(92);
    });

    it('maps an upstream failure into a safe error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('403 PERMISSION_DENIED')));
      const req = new Request('https://example.com/api/studio/analyze', {
        method: 'POST',
        body: JSON.stringify({tradition: 'carnatic'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(403);
    });
  });

  describe('POST /api/studio/transcribe', () => {
    it('rejects an unsupported mime type with 400', async () => {
      const req = new Request('https://example.com/api/studio/transcribe', {
        method: 'POST',
        body: JSON.stringify({audioBase64: 'abc', mimeType: 'video/mp4'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(400);
    });

    it('rejects a missing audioBase64 with 400', async () => {
      const req = new Request('https://example.com/api/studio/transcribe', {
        method: 'POST',
        body: JSON.stringify({audioBase64: '', mimeType: 'audio/wav'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(400);
    });

    it('returns a transcript on a successful upstream call', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({candidates: [{content: {parts: [{text: 'Sa Ri Ga Ma'}]}}]}),
            {status: 200}
          )
        )
      );
      const req = new Request('https://example.com/api/studio/transcribe', {
        method: 'POST',
        body: JSON.stringify({audioBase64: 'ZmFrZS1hdWRpby1ieXRlcw==', mimeType: 'audio/wav'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(200);
      expect((await res.json()).transcript).toBe('Sa Ri Ga Ma');
    });

    it('falls back to the secondary model when the primary transcription model 404s', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('not found', {status: 404}))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({candidates: [{content: {parts: [{text: 'fallback transcript'}]}}]}), {
            status: 200,
          })
        );
      vi.stubGlobal('fetch', fetchMock);
      const req = new Request('https://example.com/api/studio/transcribe', {
        method: 'POST',
        body: JSON.stringify({audioBase64: 'ZmFrZQ==', mimeType: 'audio/wav'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(200);
      expect((await res.json()).transcript).toBe('fallback transcript');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('request size limits', () => {
    it('rejects an oversized compose payload via Content-Length with 413', async () => {
      const req = new Request('https://example.com/api/studio/compose', {
        method: 'POST',
        headers: {'content-length': String(300_000)},
        body: JSON.stringify({prompt: 'x'.repeat(1000), tradition: 'western'}),
      });
      const res = await worker.fetch(req, baseEnv);
      expect(res.status).toBe(413);
    });
  });

  describe('unmatched routes', () => {
    it('returns 404 for an unknown path with no ASSETS binding', async () => {
      const res = await worker.fetch(new Request('https://example.com/nope'), baseEnv);
      expect(res.status).toBe(404);
    });

    it('falls through to env.ASSETS.fetch when bound', async () => {
      const assetResponse = new Response('<html></html>', {
        status: 200,
        headers: {'Content-Type': 'text/html'},
      });
      const env: Env = {
        ...baseEnv,
        ASSETS: {fetch: vi.fn().mockResolvedValue(assetResponse)},
      };
      const res = await worker.fetch(new Request('https://example.com/index.html'), env);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });
  });

  describe('maintenance mode', () => {
    const adminToken = 'test-admin-token';
    const adminEnv: Env = {...baseEnv, MAINTENANCE_ADMIN_TOKEN: adminToken};

    function makeDoBinding(opts: {failRead?: boolean; failWrite?: boolean} = {}) {
      const storage = new Map<string, unknown>();
      const state = {
        storage: {
          get: async <T>(key: string): Promise<T | undefined> => storage.get(key) as T | undefined,
          put: async (key: string, value: unknown): Promise<void> => {
            storage.set(key, value);
          },
        },
      };
      const doInstance = new MaintenanceStoreDO(state as unknown as DurableObjectStateLike, {});
      const stub = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          if (opts.failRead && (!init || init.method !== 'PUT')) {
            return new Response('do read down', {status: 500});
          }
          if (opts.failWrite && init?.method === 'PUT') {
            return new Response('do write down', {status: 500});
          }
          return doInstance.fetch(new Request(input, init));
        },
      };
      const ns: DurableObjectNamespaceLike = {
        idFromName: () => ({name: 'global'}),
        get: () => stub,
      };
      return {ns, storage};
    }

    afterEach(() => {
      // Reset the per-isolate memory fallback store between tests (a stored flag
      // would otherwise shadow the MAINTENANCE_MODE env boot flag).
      memoryMaintenanceStore.reset();
    });

    it('GET /__maintenance reports the disabled status by default', async () => {
      const res = await worker.fetch(new Request('https://example.com/__maintenance'), baseEnv);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({enabled: false, since: null, message: null});
    });

    it('MAINTENANCE_MODE=true forces 503 JSON on API routes and 503 HTML on navigations', async () => {
      const env: Env = {...baseEnv, MAINTENANCE_MODE: 'true', MAINTENANCE_MESSAGE: 'Back soon'};
      const apiRes = await worker.fetch(
        new Request('https://example.com/api/studio/compose', {
          method: 'POST',
          headers: {Accept: 'application/json'},
          body: JSON.stringify({prompt: 'x', tradition: 'western'}),
        }),
        env
      );
      expect(apiRes.status).toBe(503);
      const apiBody = await apiRes.json();
      expect(apiBody.error).toBe('maintenance');
      expect(apiBody.message).toBe('Back soon');

      const pageRes = await worker.fetch(
        new Request('https://example.com/', {headers: {Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'}}),
        env
      );
      expect(pageRes.status).toBe(503);
      expect(pageRes.headers.get('Content-Type')).toContain('text/html');
      expect(await pageRes.text()).toContain('Back soon');
    });

    it('health endpoint stays reachable and reports maintenance:true when forced on', async () => {
      const env: Env = {...baseEnv, MAINTENANCE_MODE: '1'};
      const res = await worker.fetch(new Request('https://example.com/api/studio/health'), env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('ok');
      expect(body.maintenance).toBe(true);
    });

    it('rejects the admin toggle with 401 when the token is missing or wrong', async () => {
      const noToken = await worker.fetch(new Request('https://example.com/__maintenance/on', {method: 'POST'}), baseEnv);
      expect(noToken.status).toBe(401);
      const wrong = await worker.fetch(
        new Request('https://example.com/__maintenance/on', {
          method: 'POST',
          headers: {Authorization: 'Bearer nope'},
        }),
        adminEnv
      );
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get('WWW-Authenticate')).toBe('Bearer');
    });

    it('toggles ON via the memory fallback (no DO binding) and serves 503 until toggled off', async () => {
      const onRes = await worker.fetch(
        new Request('https://example.com/__maintenance/on', {
          method: 'POST',
          headers: {Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json'},
          body: JSON.stringify({message: 'Tuning the veena'}),
        }),
        adminEnv
      );
      expect(onRes.status).toBe(200);
      const onBody = await onRes.json();
      expect(onBody.enabled).toBe(true);
      expect(onBody.message).toBe('Tuning the veena');
      expect(typeof onBody.since).toBe('string');

      const statusRes = await worker.fetch(new Request('https://example.com/__maintenance'), adminEnv);
      expect((await statusRes.json()).enabled).toBe(true);

      const pageRes = await worker.fetch(
        new Request('https://example.com/some/page', {headers: {Accept: 'text/html'}}),
        adminEnv
      );
      expect(pageRes.status).toBe(503);
      expect(await pageRes.text()).toContain('Tuning the veena');

      const apiRes = await worker.fetch(
        new Request('https://example.com/api/studio/compose', {
          method: 'POST',
          headers: {Accept: '*/*'},
          body: '{}',
        }),
        adminEnv
      );
      expect(apiRes.status).toBe(503);
      expect((await apiRes.json()).error).toBe('maintenance');

      const offRes = await worker.fetch(
        new Request('https://example.com/__maintenance/off', {
          method: 'POST',
          headers: {Authorization: `Bearer ${adminToken}`},
        }),
        adminEnv
      );
      expect((await offRes.json()).enabled).toBe(false);
      const after = await worker.fetch(new Request('https://example.com/nope'), adminEnv);
      expect(after.status).toBe(404);
    });

    it('persists the toggle through the Durable Object binding', async () => {
      const {ns} = makeDoBinding();
      const env: Env = {...adminEnv, MAINTENANCE: ns};
      const onRes = await worker.fetch(
        new Request('https://example.com/__maintenance/on', {
          method: 'POST',
          headers: {Authorization: `Bearer ${adminToken}`},
        }),
        env
      );
      expect(onRes.status).toBe(200);
      expect((await onRes.json()).enabled).toBe(true);

      const pageRes = await worker.fetch(new Request('https://example.com/'), env);
      expect(pageRes.status).toBe(503);

      const statusRes = await worker.fetch(new Request('https://example.com/__maintenance'), env);
      expect((await statusRes.json()).enabled).toBe(true);

      await worker.fetch(
        new Request('https://example.com/__maintenance/off', {
          method: 'POST',
          headers: {Authorization: `Bearer ${adminToken}`},
        }),
        env
      );
      const after = await worker.fetch(new Request('https://example.com/__maintenance'), env);
      expect((await after.json()).enabled).toBe(false);
    });

    it('falls back to the env boot flag when the Durable Object read fails', async () => {
      const {ns} = makeDoBinding({failRead: true});
      const resOff = await worker.fetch(new Request('https://example.com/__maintenance'), {MAINTENANCE: ns});
      expect((await resOff.json()).enabled).toBe(false);
      const resOn = await worker.fetch(new Request('https://example.com/__maintenance'), {
        MAINTENANCE: ns,
        MAINTENANCE_MODE: 'yes',
      });
      expect((await resOn.json()).enabled).toBe(true);
    });

    it('returns a safe 500 when the Durable Object write fails during a toggle', async () => {
      const {ns} = makeDoBinding({failWrite: true});
      const env: Env = {...adminEnv, MAINTENANCE: ns};
      const res = await worker.fetch(
        new Request('https://example.com/__maintenance/on', {
          method: 'POST',
          headers: {Authorization: `Bearer ${adminToken}`},
        }),
        env
      );
      expect(res.status).toBe(500);
      expect((await res.json()).error).toBe('Maintenance check failed.');
    });

    it('serves the SPA index.html for asset misses on navigations (run_worker_first)', async () => {
      const assets = {
        fetch: vi.fn(async (input: RequestInfo | URL) => {
          const p = new URL(String(input instanceof Request ? input.url : input)).pathname;
          if (p === '/index.html') {
            return new Response('<html>app shell</html>', {status: 200, headers: {'Content-Type': 'text/html'}});
          }
          return new Response('not found', {status: 404});
        }),
      };
      const env: Env = {...baseEnv, ASSETS: assets};
      const res = await worker.fetch(new Request('https://example.com/some/client/route'), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('app shell');
      // Non-navigation misses keep their 404.
      const postRes = await worker.fetch(new Request('https://example.com/missing', {method: 'POST'}), env);
      expect(postRes.status).toBe(404);
    });

    it('MaintenanceStoreDO serves GET/PUT state and rejects bad payloads', async () => {
      const storage = new Map<string, unknown>();
      const state = {
        storage: {
          get: async <T>(key: string): Promise<T | undefined> => storage.get(key) as T | undefined,
          put: async (key: string, value: unknown): Promise<void> => {
            storage.set(key, value);
          },
        },
      };
      const d = new MaintenanceStoreDO(state as unknown as DurableObjectStateLike, {});

      const empty = await d.fetch(new Request('https://do.internal/state'));
      expect(empty.status).toBe(200);
      expect(await empty.json()).toBeNull();

      const badJson = await d.fetch(new Request('https://do.internal/state', {method: 'PUT', body: '{oops'}));
      expect(badJson.status).toBe(400);

      const badShape = await d.fetch(
        new Request('https://do.internal/state', {method: 'PUT', body: JSON.stringify({enabled: 'yes'})})
      );
      expect(badShape.status).toBe(400);

      const ok = await d.fetch(
        new Request('https://do.internal/state', {
          method: 'PUT',
          body: JSON.stringify({enabled: true, since: '2026-01-01T00:00:00.000Z', message: 'hi'}),
        })
      );
      expect(ok.status).toBe(200);

      const read = await d.fetch(new Request('https://do.internal/state'));
      expect(await read.json()).toEqual({enabled: true, since: '2026-01-01T00:00:00.000Z', message: 'hi'});

      const other = await d.fetch(new Request('https://do.internal/other'));
      expect(other.status).toBe(404);
    });
  });
});
