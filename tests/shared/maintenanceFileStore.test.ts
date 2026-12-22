import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createFileStore, DEFAULT_STATE_FILE} from '../../shared/maintenanceFileStore';

describe('maintenance file store (Node state file)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'swarakala-maintenance-'));
  });

  afterEach(async () => {
    await fsp.rm(dir, {recursive: true, force: true});
  });

  it('returns null when the state file does not exist', async () => {
    const store = createFileStore(path.join(dir, 'state.json'));
    expect(await store.read()).toBeNull();
  });

  it('round-trips a written state and leaves no temp files behind', async () => {
    const file = path.join(dir, 'state.json');
    const store = createFileStore(file);
    expect(await store.read()).toBeNull();
    await store.write({enabled: true, since: '2026-01-01T00:00:00.000Z', message: 'hi'});
    expect(await store.read()).toEqual({enabled: true, since: '2026-01-01T00:00:00.000Z', message: 'hi'});
    await store.write({enabled: false, since: null, message: null});
    expect(await store.read()).toEqual({enabled: false, since: null, message: null});
    expect(await fsp.readdir(dir)).toEqual(['state.json']);
  });

  it('creates missing parent directories on write', async () => {
    const file = path.join(dir, 'nested', 'deep', 'state.json');
    const store = createFileStore(file);
    await store.write({enabled: true, since: null, message: null});
    expect(await store.read()).toEqual({enabled: true, since: null, message: null});
  });

  it('returns null for a corrupt state file', async () => {
    const file = path.join(dir, 'state.json');
    await fsp.writeFile(file, '{not json', 'utf8');
    expect(await createFileStore(file).read()).toBeNull();
  });

  it('returns null for valid JSON with an invalid shape', async () => {
    const file = path.join(dir, 'state.json');
    await fsp.writeFile(file, JSON.stringify({enabled: 'yes'}), 'utf8');
    expect(await createFileStore(file).read()).toBeNull();
  });

  it('exposes the gitignored default state file name', () => {
    expect(DEFAULT_STATE_FILE).toBe('.maintenance.json');
  });
});
