import { type ServerConfig } from '../../types/index';
import { createApp } from '../index';
import { loadConfig } from '../lib/config';

let closeApp: (() => Promise<void>) | null = null;

export async function makeTestConfig(): Promise<ServerConfig> {
  const cfg = await loadConfig();
  // Override DB/Redis for tests; keep real Pterodactyl config
  return {
    ...cfg,
    server: { ...cfg.server, port: 0 },
    security: { ...cfg.security, passwordHashing: { algorithm: 'bcrypt', bcryptRounds: 6 } },
    database: { url: 'sqlite://:memory:' },
    redis: { ...(cfg.redis as unknown as Record<string, unknown>), url: 'redis://127.0.0.1:6379', namespace: 'noxy:test', ...( { allowInMemoryFallback: true } as Record<string, unknown>) },
  };
}

export async function makeTestApp() {
  if (closeApp) {
    await closeApp();
    closeApp = null;
  }
  const cfg = await makeTestConfig();
  const created = await createApp({ config: cfg, serve: false });
  closeApp = created.close;
  return { app: created.app, cfg };
}


