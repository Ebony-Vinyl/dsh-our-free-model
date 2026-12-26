import { DAY_MS, SHANGHAI_OFFSET_MS, bad } from './config.js';

export function shanghaiNowMs(now = Date.now()) {
  return now + SHANGHAI_OFFSET_MS;
}

export function shanghaiDayString(now = Date.now()) {
  return new Date(Math.floor(shanghaiNowMs(now) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

export function dayStringToUtcDate(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw bad('invalid day');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, date));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== date) {
    throw bad('invalid calendar day');
  }
  return probe;
}

export function validateDay(day, now = Date.now()) {
  const date = dayStringToUtcDate(day);
  const today = shanghaiDayString(now);
  const earliest = shanghaiDayString(now - 90 * DAY_MS);
  if (day > today || day < earliest) throw bad('day outside allowed range');
  return date;
}

export function periodDays(period, now = Date.now()) {
  const today = shanghaiDayString(now);
  const todayDate = dayStringToUtcDate(today);
  const addDays = (base, delta) => new Date(base.getTime() + delta * DAY_MS).toISOString().slice(0, 10);
  if (period === 'today') return [today, today];
  if (period === 'yesterday') {
    const day = addDays(todayDate, -1);
    return [day, day];
  }
  if (period === 'week') {
    const mondayOffset = (todayDate.getUTCDay() + 6) % 7;
    return [addDays(todayDate, -mondayOffset), today];
  }
  if (period === 'month') {
    const first = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1));
    return [first.toISOString().slice(0, 10), today];
  }
  if (period === 'all') return ['0001-01-01', '9999-12-31'];
  throw bad('invalid period');
}

export function previousPeriodDays(period, now = Date.now()) {
  const today = shanghaiDayString(now);
  const todayDate = dayStringToUtcDate(today);
  const addDays = (base, delta) => new Date(base.getTime() + delta * DAY_MS).toISOString().slice(0, 10);
  if (period === 'today') {
    const day = addDays(todayDate, -1);
    return [day, day];
  }
  if (period === 'yesterday') {
    const day = addDays(todayDate, -2);
    return [day, day];
  }
  if (period === 'week') {
    const mondayOffset = (todayDate.getUTCDay() + 6) % 7;
    const monday = new Date(todayDate.getTime() - mondayOffset * DAY_MS);
    return [addDays(monday, -7), addDays(monday, -1)];
  }
  if (period === 'month') {
    const first = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1));
    const prev = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() - 1, 1));
    const last = new Date(prev.getTime() + DAY_MS * new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth() + 1, 0)).getUTCDate());
    return [prev.toISOString().slice(0, 10), addDays(last, -1)];
  }
  return null;
}
