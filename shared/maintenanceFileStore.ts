/**
 * Node-only persistent store for the maintenance-mode runtime flag, used by
 * the Express server (server.ts). The Cloudflare Worker persists the flag in
 * a Durable Object instead (see worker/index.ts), so this module is never
 * imported by the Worker bundle.
 *
 * State file: MAINTENANCE_STATE_FILE env var, default ./.maintenance.json
 * (gitignored). Writes are atomic (temp file + rename) so a crash mid-write
 * can never leave a corrupt file behind; a missing or corrupt file simply
 * means "no stored state" and the env boot flag applies (see
 * shared/maintenance.ts).
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import {normalizeMaintenanceState, type MaintenanceState, type MaintenanceStore} from './maintenance.ts';

export const DEFAULT_STATE_FILE = '.maintenance.json';

export function createFileStore(filePath: string): MaintenanceStore {
  return {
    async read(): Promise<MaintenanceState | null> {
      let raw: string;
      try {
        raw = await fsp.readFile(filePath, 'utf8');
      } catch {
        return null; // missing (ENOENT) or unreadable state file → no stored state
      }
      try {
        return normalizeMaintenanceState(JSON.parse(raw));
      } catch {
        return null; // a corrupt file must never take the site down
      }
    },
    async write(state: MaintenanceState): Promise<void> {
      await fsp.mkdir(path.dirname(filePath), {recursive: true});
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      await fsp.writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await fsp.rename(tmpPath, filePath);
    },
  };
}
