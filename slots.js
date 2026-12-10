'use strict';
// Поиск ближайшего свободного времени публикации. Чистая функция без Notion и Telegram: все точки входа
// (Студия VII, /thought, Mini App) берут время здесь, поэтому правила у них одни.
// Правила по умолчанию (решение Дмитрия 10.12): интервал 120 минут, окно 09:00-20:00 по Варшаве.

const MIN = 60 * 1000;

function tzOffsetMs(ms, tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function tzParts(ms, tz) {
  const local = new Date(ms + tzOffsetMs(ms, tz));
  return { y: local.getUTCFullYear(), mo: local.getUTCMonth() + 1, d: local.getUTCDate(), h: local.getUTCHours(), mi: local.getUTCMinutes() };
}

// Местное время (год, месяц, день, час, минута) в момент UTC. Для часа, которого не бывает (переход на летнее время), берётся ближайший следующий.
function zonedToUtcMs(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ms = guess - tzOffsetMs(guess, tz);
  const off2 = tzOffsetMs(ms, tz);
  if (guess - off2 !== ms) ms = guess - off2;
  return ms;
}

function parseHm(s, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m || +m[1] > 24 || +m[2] > 59) return fallback;
  return +m[1] * 60 + +m[2];
}

const ceilTo = (ms, stepMs) => Math.ceil(ms / stepMs) * stepMs;

// Возвращает { ms, iso } или null (в горизонте поиска нет окна).
// busy: моменты (мс) уже занятых публикаций, любые: запланированные, недавно вышедшие, внешние.
function nextSlot(opts) {
  const o = opts || {};
  const tz = o.tz || 'Europe/Warsaw';
  const interval = (o.intervalMin > 0 ? o.intervalMin : 120) * MIN;
  const ws = parseHm(o.windowStart, 9 * 60);
  const we = parseHm(o.windowEnd, 20 * 60);
  const step = (o.stepMin > 0 ? o.stepMin : 5) * MIN;
  const lead = (o.leadMin >= 0 ? o.leadMin : 5) * MIN;
  const nowMs = o.nowMs !== undefined ? o.nowMs : Date.now();
  const horizon = nowMs + (o.horizonDays > 0 ? o.horizonDays : 14) * 24 * 3600 * 1000;
  const busy = (o.busy || []).filter(Number.isFinite).sort((a, b) => a - b);
  if (we <= ws) return null;

  let t = ceilTo(Math.max(nowMs + lead, o.earliestMs || 0), step);
  for (let i = 0; i < 5000 && t <= horizon; i++) {
    const p = tzParts(t, tz);
    const minutes = p.h * 60 + p.mi;
    if (minutes < ws) { t = zonedToUtcMs(p.y, p.mo, p.d, Math.floor(ws / 60), ws % 60, tz); continue; }
    if (minutes > we) {
      const next = new Date(Date.UTC(p.y, p.mo - 1, p.d + 1));
      t = zonedToUtcMs(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), Math.floor(ws / 60), ws % 60, tz);
      continue;
    }
    let moved = t;
    for (const b of busy) if (Math.abs(t - b) < interval && b + interval > moved) moved = b + interval;
    if (moved !== t) { t = ceilTo(moved, step); continue; }
    return { ms: t, iso: new Date(t).toISOString() };
  }
  return null;
}

// Несколько кандидатов подряд (для выбора в интерфейсе): каждый следующий учитывает предыдущие как занятые.
function nextSlots(opts, count = 3) {
  const busy = [...((opts && opts.busy) || [])];
  const out = [];
  for (let i = 0; i < count; i++) {
    const s = nextSlot({ ...opts, busy });
    if (!s) break;
    out.push(s);
    busy.push(s.ms);
  }
  return out;
}

// Что занято рядом с выбранным временем: для предупреждения, когда автор назначил время вручную.
function conflictsAt(ms, busy, intervalMin = 120) {
  const interval = intervalMin * MIN;
  return (busy || []).filter(b => Number.isFinite(b) && Math.abs(ms - b) < interval);
}

function inWindow(ms, { tz = 'Europe/Warsaw', windowStart = '09:00', windowEnd = '20:00' } = {}) {
  const p = tzParts(ms, tz);
  const m = p.h * 60 + p.mi;
  return m >= parseHm(windowStart, 540) && m <= parseHm(windowEnd, 1200);
}

module.exports = { nextSlot, nextSlots, conflictsAt, inWindow, tzParts, zonedToUtcMs };
