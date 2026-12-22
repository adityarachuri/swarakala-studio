import {describe, expect, it} from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {DEFAULT_MAINTENANCE_MESSAGE, renderMaintenancePage} from '../../shared/maintenance';

// Vitest runs with the repo root as cwd (jsdom makes import.meta.url non-file).
const PAGE_PATH = path.join(process.cwd(), 'public', 'maintenance.html');

describe('public/maintenance.html (static maintenance page)', () => {
  it('is exactly the shared default maintenance page (plus a trailing newline)', async () => {
    const html = await fsp.readFile(PAGE_PATH, 'utf8');
    expect(html.replace(/\r?\n$/, '')).toBe(renderMaintenancePage(null));
  });

  it('is self-contained: inline CSS only, no external assets, scripts or fonts', async () => {
    const html = await fsp.readFile(PAGE_PATH, 'utf8');
    expect(html).toContain('<style>');
    expect(html).toContain('<!doctype html>');
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<link');
    expect(html).not.toContain('src=');
    expect(html).not.toContain('@import');
  });

  it('shows the default maintenance message', async () => {
    const html = await fsp.readFile(PAGE_PATH, 'utf8');
    expect(html).toContain(DEFAULT_MAINTENANCE_MESSAGE);
  });
});
