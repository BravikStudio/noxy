import type { NoxyDBClient } from '../db';
import { createAgentClient, getRuntimeNodeToken } from './node-system';
import { getNextCronDate } from './schedule-cron';

interface ScheduleWorkerOptions {
  client: NoxyDBClient;
  intervalMs?: number;
}

interface ScheduleRow {
  id: string;
  serverId: string;
  name: string;
  cronMinute: string;
  cronHour: string;
  cronDayOfMonth: string;
  cronMonth: string;
  cronDayOfWeek: string;
  onlyWhenOnline: boolean | number;
  lastRunAt: Date | string | null;
  nextRunAt: Date | string | null;
  nodeId: string | null;
  runtimeId: string | null;
  status: string | null;
  suspended: boolean | number;
}

interface TaskRow {
  id: string;
  action: string;
  payload: string | null;
  timeOffsetSeconds: number | null;
  continueOnFailure: boolean | number;
}

function parsePayload(raw: string | null): Record<string, any> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function agentForRow(client: NoxyDBClient, row: ScheduleRow) {
  const nodeId = row.nodeId;
  const runtimeId = row.runtimeId;
  if (!nodeId || !runtimeId) throw new Error('Server is not linked to a node/runtime');
  const token = getRuntimeNodeToken(nodeId);
  if (!token) throw new Error('No runtime agent token for node');
  const [node] = (await client`SELECT baseUrl FROM nodes WHERE id = ${nodeId} LIMIT 1`) as Array<{ baseUrl: string }>;
  if (!node) throw new Error('Node missing');
  return { agent: createAgentClient(node.baseUrl, token), runtimeId };
}

async function executeTaskRow(client: NoxyDBClient, row: ScheduleRow, task: TaskRow): Promise<void> {
  const payload = parsePayload(task.payload);
  const action = String(task.action || '').trim().toLowerCase();

  if (['start', 'stop', 'restart', 'power'].includes(action)) {
    const signal = action === 'power' ? String(payload.action ?? payload.signal ?? '').toLowerCase() : action;
    if (!['start', 'stop', 'restart'].includes(signal)) throw new Error('Invalid power signal');
    const { agent, runtimeId } = await agentForRow(client, row);
    if (signal === 'start') await agent.startInstance(runtimeId);
    else if (signal === 'stop') await agent.stopInstance(runtimeId);
    else await agent.restartInstance(runtimeId);
    return;
  }

  if (action === 'command') {
    const command = String(payload.command ?? '').trim();
    if (!command) throw new Error('command is required');
    const { agent, runtimeId } = await agentForRow(client, row);
    if (!agent.sendCommand) throw new Error('Agent does not support commands');
    await agent.sendCommand(runtimeId, command);
    return;
  }

  if (action === 'backup') {
    const { agent, runtimeId } = await agentForRow(client, row);
    if (!agent.createBackup) throw new Error('Agent does not support backups');
    const { randomUUID } = await import('node:crypto');
    const uuid = randomUUID();
    const name = String(payload.name ?? 'Scheduled backup').slice(0, 191);
    const result = await agent.createBackup(runtimeId, { uuid, name, ignored: payload.ignoredFiles ?? null });
    const bytes = typeof result?.bytes === 'number' ? result.bytes : (typeof result?.size === 'number' ? result.size : null);
    await client`INSERT INTO backups (id, serverId, name, uuid, ignoredFiles, disk, checksum, bytes, completedAt, isSuccessful) VALUES (${randomUUID()}, ${row.serverId}, ${name}, ${uuid}, ${null}, ${String(result?.disk ?? 'agent')}, ${result?.checksum != null ? String(result.checksum) : null}, ${bytes}, ${new Date()}, ${result?.isSuccessful === false ? 0 : 1})`;
    return;
  }

  throw new Error(`Unknown schedule task action: ${action}`);
}

export async function executeScheduleNow(client: NoxyDBClient, scheduleId: string): Promise<void> {
  const rows = (await client`SELECT s.id, s.serverId, s.name, s.cronMinute, s.cronHour, s.cronDayOfMonth, s.cronMonth, s.cronDayOfWeek, s.onlyWhenOnline, s.lastRunAt, s.nextRunAt, srv.nodeId, srv.runtimeId, srv.status, srv.suspended FROM schedules s JOIN servers srv ON srv.id = s.serverId WHERE s.id = ${scheduleId} LIMIT 1`) as ScheduleRow[];
  const row = rows?.[0];
  if (!row) throw new Error('Schedule not found');
  if (row.suspended) throw new Error('Server is suspended');
  if (row.onlyWhenOnline && row.status !== 'running') throw new Error('Server is offline');
  const tasks = (await client`SELECT id, action, payload, timeOffsetSeconds, continueOnFailure FROM schedule_tasks WHERE scheduleId = ${row.id} ORDER BY sequenceId ASC`) as TaskRow[];
  for (const task of tasks) {
    const offset = Number(task.timeOffsetSeconds ?? 0);
    if (offset > 0) await sleep(offset * 1000);
    try {
      await executeTaskRow(client, row, task);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'task failed';
      if (!task.continueOnFailure) throw new Error(message);
    }
  }
  const now = new Date();
  const next = getNextCronDate({
    minute: row.cronMinute,
    hour: row.cronHour,
    dayOfMonth: row.cronDayOfMonth,
    month: row.cronMonth,
    dayOfWeek: row.cronDayOfWeek,
  }, now);
  await client`UPDATE schedules SET lastRunAt = ${now}, nextRunAt = ${next}, updatedAt = ${now} WHERE id = ${row.id}`;
}

export function createScheduleWorker(options: ScheduleWorkerOptions) {
  const client = options.client;
  const intervalMs = options.intervalMs ?? 60_000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  async function agentFor(row: ScheduleRow) {
    const nodeId = row.nodeId;
    const runtimeId = row.runtimeId;
    if (!nodeId || !runtimeId) throw new Error('Server is not linked to a node/runtime');
    const token = getRuntimeNodeToken(nodeId);
    if (!token) throw new Error('No runtime agent token for node');
    const [node] = (await client`SELECT baseUrl FROM nodes WHERE id = ${nodeId} LIMIT 1`) as Array<{ baseUrl: string }>;
    if (!node) throw new Error('Node missing');
    return { agent: createAgentClient(node.baseUrl, token), runtimeId };
  }

  async function executeTask(row: ScheduleRow, task: TaskRow): Promise<void> {
    const payload = parsePayload(task.payload);
    const action = String(task.action || '').trim().toLowerCase();

    if (['start', 'stop', 'restart', 'power'].includes(action)) {
      const signal = action === 'power' ? String(payload.action ?? payload.signal ?? '').toLowerCase() : action;
      if (!['start', 'stop', 'restart'].includes(signal)) throw new Error('Invalid power signal');
      const { agent, runtimeId } = await agentFor(row);
      if (signal === 'start') await agent.startInstance(runtimeId);
      else if (signal === 'stop') await agent.stopInstance(runtimeId);
      else await agent.restartInstance(runtimeId);
      return;
    }

    if (action === 'command') {
      const command = String(payload.command ?? '').trim();
      if (!command) throw new Error('command is required');
      const { agent, runtimeId } = await agentFor(row);
      if (!agent.sendCommand) throw new Error('Agent does not support commands');
      await agent.sendCommand(runtimeId, command);
      return;
    }

    if (action === 'backup') {
      const { agent, runtimeId } = await agentFor(row);
      if (!agent.createBackup) throw new Error('Agent does not support backups');
      const { randomUUID } = await import('node:crypto');
      const uuid = randomUUID();
      const name = String(payload.name ?? 'Scheduled backup').slice(0, 191);
      const result = await agent.createBackup(runtimeId, { uuid, name, ignored: payload.ignoredFiles ?? null });
      const bytes = typeof result?.bytes === 'number' ? result.bytes : (typeof result?.size === 'number' ? result.size : null);
      await client`INSERT INTO backups (id, serverId, name, uuid, ignoredFiles, disk, checksum, bytes, completedAt, isSuccessful) VALUES (${randomUUID()}, ${row.serverId}, ${name}, ${uuid}, ${null}, ${String(result?.disk ?? 'agent')}, ${result?.checksum != null ? String(result.checksum) : null}, ${bytes}, ${new Date()}, ${result?.isSuccessful === false ? 0 : 1})`;
      return;
    }

    throw new Error(`Unknown schedule task action: ${action}`);
  }

  async function runSchedule(row: ScheduleRow, now: Date): Promise<void> {
    if (row.onlyWhenOnline && row.status !== 'running') return;
    if (row.suspended) return;
    const tasks = (await client`SELECT id, action, payload, timeOffsetSeconds, continueOnFailure FROM schedule_tasks WHERE scheduleId = ${row.id} ORDER BY sequenceId ASC`) as TaskRow[];
    for (const task of tasks) {
      const offset = Number(task.timeOffsetSeconds ?? 0);
      if (offset > 0) await sleep(offset * 1000);
      try {
        await executeTask(row, task);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'task failed';
        console.warn(`[Schedules] ${row.id}/${task.id}: ${message}`);
        if (!task.continueOnFailure) break;
      }
    }
    await client`UPDATE schedules SET lastRunAt = ${now}, updatedAt = ${now} WHERE id = ${row.id}`;
  }

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const rows = (await client`SELECT s.id, s.serverId, s.name, s.cronMinute, s.cronHour, s.cronDayOfMonth, s.cronMonth, s.cronDayOfWeek, s.onlyWhenOnline, s.lastRunAt, s.nextRunAt, srv.nodeId, srv.runtimeId, srv.status, srv.suspended FROM schedules s JOIN servers srv ON srv.id = s.serverId WHERE s.isActive = TRUE AND (s.nextRunAt IS NULL OR s.nextRunAt <= ${now}) LIMIT 100`) as ScheduleRow[];
      for (const row of rows) {
        const next = getNextCronDate({
          minute: row.cronMinute,
          hour: row.cronHour,
          dayOfMonth: row.cronDayOfMonth,
          month: row.cronMonth,
          dayOfWeek: row.cronDayOfWeek,
        }, now);
        try {
          await runSchedule(row, now);
        } finally {
          await client`UPDATE schedules SET nextRunAt = ${next}, updatedAt = ${now} WHERE id = ${row.id}`;
        }
      }
    } catch (error) {
      console.warn('[Schedules] tick failed:', error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start(): void {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      void tick();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
