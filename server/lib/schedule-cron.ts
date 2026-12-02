export interface CronSchedule {
  minute: string;
  hour: string;
  dayOfMonth: string;
  month: string;
  dayOfWeek: string;
}

function parseField(value: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  const parts = String(value || '*').trim().split(',');
  for (const part of parts) {
    if (!part) continue;
    const [range, stepRaw] = part.split('/');
    const step = stepRaw == null ? 1 : Number(stepRaw);
    if (!Number.isFinite(step) || step < 1) continue;
    let start = min;
    let end = max;
    if (range !== '*') {
      const bounds = range.split('-');
      start = Number(bounds[0]);
      end = bounds.length > 1 ? Number(bounds[1]) : start;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    for (let i = start; i <= end; i += step) {
      if (i >= min && i <= max) out.add(i);
    }
  }
  return out;
}

function parseCron(schedule: CronSchedule) {
  return {
    minute: parseField(schedule.minute, 0, 59),
    hour: parseField(schedule.hour, 0, 23),
    dayOfMonth: parseField(schedule.dayOfMonth, 1, 31),
    month: parseField(schedule.month, 1, 12),
    dayOfWeek: parseField(schedule.dayOfWeek, 0, 7),
  };
}

function matchesCron(date: Date, schedule: CronSchedule): boolean {
  const c = parseCron(schedule);
  const dow = date.getDay();
  return (
    c.minute.has(date.getMinutes()) &&
    c.hour.has(date.getHours()) &&
    c.dayOfMonth.has(date.getDate()) &&
    c.month.has(date.getMonth() + 1) &&
    (c.dayOfWeek.has(dow) || (dow === 0 && c.dayOfWeek.has(7)))
  );
}

export function getNextCronDate(schedule: CronSchedule, from: Date = new Date()): Date {
  const cursor = new Date(from);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = new Date(cursor);
  limit.setFullYear(limit.getFullYear() + 2);
  while (cursor <= limit) {
    if (matchesCron(cursor, schedule)) return cursor;
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return cursor;
}
