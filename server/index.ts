import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { websocket as bunWebSocket } from 'hono/bun';
import { loadConfig } from './lib/config';
import { createNoxyDB } from './db';
import { createRedis } from './lib/redis';
import { createSessionService } from './lib/session';
import { loadModules, registerModules } from './lib/modules';
import type { ModuleRegisterContext, ServerConfig } from '../types/index';
import type { AppEnv } from './lib/hono-env';
import { createDiscordProvider } from './lib/oauth/discord';
import { createAuditService } from './lib/audit';
import { hashNodeToken } from './lib/node-system';
import { createMQTTService } from './lib/mqtt';
import { createEmbeddedBroker, type EmbeddedMQTTBroker } from './lib/mqtt-broker';
import { createScheduleWorker } from './lib/schedule-worker';

export async function createApp(options?: { config?: ServerConfig; serve?: boolean }) {
  const config = options?.config ?? (await loadConfig());
  const { client, adapter, migrate } = await createNoxyDB(config);
  await migrate();
  const redis = await createRedis(config);
  const sessions = createSessionService(config, redis, { client });
  const audit = createAuditService({ client }, adapter);
  
  // Start embedded MQTT broker
  const mqttBroker = await createEmbeddedBroker(config);
  await mqttBroker.start();
  
  // Create MQTT service using embedded broker
  const brokerConfig = mqttBroker.getConfig();
  const mqttConfig = {
    url: `mqtt://localhost:${brokerConfig.mqttPort}`,
    username: brokerConfig.credentials.server.username,
    password: brokerConfig.credentials.server.password,
    encryptionKey: brokerConfig.security.encryptionKey,
    signingKey: brokerConfig.security.signingKey
  };
  
  const mqtt = createMQTTService({ ...config, mqtt: mqttConfig });

  // Connect to embedded MQTT broker
  if (mqtt) {
    try {
      await mqtt.connect();
      console.log('[NoxyMQTT] Connected to embedded broker successfully');
    } catch (error) {
      console.error('[NoxyMQTT] Failed to connect to embedded broker:', error);
    }
  }

  const app = new Hono<AppEnv>();
  const api = new Hono<AppEnv>();

  if (config.server.cors) {
    app.use(
      '*',
      cors({
        origin: (origin) => {
          const allowAll = config.server.cors?.origins?.includes('*');
          if (allowAll) return '*';
          if (!origin) return '';
          return config.server.cors!.origins.includes(origin) ? origin : '';
        },
        allowMethods: config.server.cors.allowMethods,
        allowHeaders: config.server.cors.allowHeaders,
        credentials: config.server.cors.allowCredentials,
      })
    );
  }

  // Bind core services on both the root app and the API sub-app
  const bindContext = async (c: any, next: () => Promise<void>) => {
    c.set('config', config);
    c.set('db', { client, adapter });
    c.set('redis', redis);
    c.set('sessions', sessions);
    const discord = createDiscordProvider(config);
    c.set('oauthProviders', { discord });
    c.set('audit', audit);
    c.set('hashNodeToken', hashNodeToken);
    c.set('mqtt', mqtt);
    c.set('mqttBroker', mqttBroker);
    await next();
  };
  app.use('*', bindContext);
  api.use('*', bindContext);

  const { modules } = await loadModules();
  const ctx: ModuleRegisterContext = {
    app: api as unknown,
    config,
    db: { client, adapter },
    redis,
  };
  await registerModules(modules, ctx);

  // Mount API under /api and keep simple root info route
  app.route('/api', api);
  app.get('/', (c) => c.json({ name: config.app.name, version: config.app.version }));

  // Also expose API routes at root for tests and clients expecting non-prefixed paths
  // Forward specific top-level groups to the API sub-app without shadowing '/'
  app.all('/auth/*', (c) => api.fetch(c.req.raw));
  app.all('/tenants/*', (c) => api.fetch(c.req.raw));
  app.all('/admin/*', (c) => api.fetch(c.req.raw));
  app.all('/user/*', (c) => api.fetch(c.req.raw));
  app.all('/core/*', (c) => api.fetch(c.req.raw));

  const scheduleWorker = config.jobs?.enabled === true
    ? createScheduleWorker({ client })
    : null;
  if (scheduleWorker) {
    scheduleWorker.start();
    console.log('[Schedules] Worker started.');
  } else {
    console.log('[Schedules] Worker disabled (jobs.enabled=false).');
  }

  let server: ReturnType<typeof Bun.serve> | null = null;
  if (options?.serve) {
    const port = config.server.port;
    const host = config.server.host;
    console.log(`[Noxy] Starting ${config.app.name} on ${host}:${port}`);
    server = Bun.serve({ port, hostname: host, fetch: app.fetch, websocket: bunWebSocket });
  }

  const close = async (): Promise<void> => {
    scheduleWorker?.stop();
    if (mqtt) await mqtt.disconnect().catch(() => {});
    await mqttBroker.stop().catch(() => {});
    if (server) server.stop();
  };

  return { app, config, db: { client, adapter }, redis, sessions, server, scheduleWorker, close };
}

if (import.meta.main) {
  createApp({ serve: true }).catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}


