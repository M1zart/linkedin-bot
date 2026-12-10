'use strict';
// Приоритеты записей очереди и план переноса при конфликтах. Чистые функции без Notion, Telegram и AI.
// Решения Дмитрия 10.12 (этап D):
//  - высокий приоритет: авторские материалы (kind=author, «100 голосов», «Вопрос букмекеру») и все записи не из VII (Mini App);
//  - стандартный: быстрые новости и быстрые мысли, поставленные из VII и бота с автоматическим временем;
//  - вручную выбранное время защищено независимо от типа материала;
//  - перенос только предлагается: сюда он не применяется, ничего не удаляется, защищённые записи не двигаются;
//  - только вперёд: запись никогда не уходит раньше времени, которое для неё поставили.
const crypto = require('crypto');
const slots = require('./slots');

const MIN = 60 * 1000;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

const MOVABLE_KINDS = ['news', 'thought'];
const HIGH_RUBRICS = [/100\s*голосов/i, /вопрос\s+букмекеру/i];

function metaOf(row) { try { return JSON.parse((row && row.viiMeta) || '{}') || {}; } catch { return {}; } }

function firstLine(text) {
  const l = String(text || '').split('\n').find(x => x.trim());
  return l ? l.replace(/\*\*/g, '').trim() : '';
}

function textStart(text, max = 80) {
  const t = String(text || '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

// Приоритет и возможность переноса. protectedReason нужен интерфейсу, чтобы объяснить, почему запись не двигается.
function classify(row, opts = {}) {
  const meta = metaOf(row);
  const fromVii = !!row.viiKey;
  const kind = fromVii ? (meta.kind || 'other') : 'manual';
  const label = `${row.rubric || ''} ${firstLine(row.text)}`;
  const rubricHigh = HIGH_RUBRICS.some(re => re.test(label));
  const high = !fromVii || kind === 'author' || rubricHigh;
  const priority = high ? 'high' : 'standard';
  let protectedReason = null;
  if (!fromVii) protectedReason = 'manual';
  else if (high) protectedReason = 'author';
  else if (meta.auto !== true) protectedReason = 'manual-time';
  else if (!MOVABLE_KINDS.includes(kind)) protectedReason = 'kind';
  else if (row.status !== 'scheduled') protectedReason = 'status';
  else if (opts.inFlight && opts.inFlight.has(row.id)) protectedReason = 'in-flight';
  return { kind, auto: meta.auto === true, priority, movable: protectedReason === null, protectedReason };
}

// rows: записи очереди (любые статусы, берутся только scheduled).
// fixed: занятое время, которое переносить нельзя: [{ ms, source: 'published'|'publishing'|'recent'|'channel' }].
// opts: { nowMs, rules: { intervalMin, windowStart, windowEnd, tz }, inFlight: Set, formatLocal: iso => string, leadMin }.
function buildPlan(rows, fixed, opts) {
  const o = opts || {};
  const rules = o.rules || { intervalMin: 120, windowStart: '09:00', windowEnd: '20:00', tz: 'Europe/Warsaw' };
  const nowMs = o.nowMs !== undefined ? o.nowMs : Date.now();
  const intervalMs = rules.intervalMin * MIN;
  const lead = (o.leadMin >= 0 ? o.leadMin : 5) * MIN;
  const local = ms => (o.formatLocal ? o.formatLocal(new Date(ms).toISOString()) : new Date(ms).toISOString());
  const win = { tz: rules.tz, windowStart: rules.windowStart, windowEnd: rules.windowEnd };

  const sched = (rows || [])
    .filter(r => r.status === 'scheduled' && Number.isFinite(Date.parse(r.publishAt)))
    .map(r => {
      const c = classify(r, { inFlight: o.inFlight });
      return { id: r.id, ms: Date.parse(r.publishAt), text: r.text, ...c };
    })
    .sort((a, b) => a.ms - b.ms || String(a.id).localeCompare(String(b.id)));

  // Запись, которая выйдет в ближайшие минуты, не двигаем: планировщик её уже берёт
  for (const it of sched) if (it.movable && it.ms < nowMs + lead) { it.movable = false; it.protectedReason = 'imminent'; }

  const movable = sched.filter(x => x.movable);
  const entry = (ms, source, it) => ({ ms, source, id: it ? it.id : null, kind: it ? it.kind : null });

  // Время, которое не двигается: защищённые записи очереди, вышедшие и публикуемые, чужие напоминания.
  // Совпадения с временем записи очереди отбрасываем: это та же запись, увиденная ещё раз (резерв после постановки).
  const schedTimes = new Set(sched.map(x => x.ms));
  const fixedEntries = [
    ...sched.filter(x => !x.movable).map(x => entry(x.ms, 'queue', x)),
    ...(fixed || []).filter(f => Number.isFinite(f.ms) && !schedTimes.has(f.ms)).map(f => entry(f.ms, f.source || 'external', null)),
  ];

  const near = (ms, list) => list.filter(e => Math.abs(ms - e.ms) < intervalMs);
  const describe = e => ({ source: e.source, kind: e.kind, id: e.id, local: local(e.ms), at: new Date(e.ms).toISOString() });

  const placed = [];
  const moves = [];
  const unresolved = [];
  let lastMs = -Infinity;
  for (const it of movable) {
    const busy = [...fixedEntries, ...placed];
    const close = near(it.ms, busy);
    const outside = !slots.inWindow(it.ms, win);
    const behind = it.ms < lastMs;
    if (!close.length && !outside && !behind) { placed.push(entry(it.ms, 'queue', it)); lastMs = it.ms; continue; }
    const reasons = [];
    if (close.length) reasons.push('too_close');
    if (outside) reasons.push('outside_window');
    if (behind) reasons.push('order');
    const s = slots.nextSlot({ ...rules, nowMs, leadMin: o.leadMin, earliestMs: Math.max(it.ms, lastMs), busy: busy.map(b => b.ms) });
    if (!s) {
      unresolved.push({ id: it.id, kind: it.kind, textStart: textStart(it.text), local: local(it.ms), reasons, with: close.map(describe) });
      placed.push(entry(it.ms, 'queue', it)); lastMs = Math.max(lastMs, it.ms);
      continue;
    }
    placed.push(entry(s.ms, 'queue', it)); lastMs = s.ms;
    moves.push({
      id: it.id, kind: it.kind, textStart: textStart(it.text), reasons, with: close.map(describe),
      from: new Date(it.ms).toISOString(), to: s.iso, fromLocal: local(it.ms), toLocal: local(s.ms),
      shiftMin: Math.round((s.ms - it.ms) / MIN),
    });
  }

  // Пары записей, которые мы двигать не вправе (ручные, авторские): только показываем, решает автор
  const prot = sched.filter(x => !x.movable);
  const protectedConflicts = [];
  for (let i = 0; i < prot.length; i++) {
    for (let j = i + 1; j < prot.length; j++) {
      if (Math.abs(prot[i].ms - prot[j].ms) < intervalMs) {
        protectedConflicts.push({
          a: { id: prot[i].id, kind: prot[i].kind, local: local(prot[i].ms), textStart: textStart(prot[i].text) },
          b: { id: prot[j].id, kind: prot[j].kind, local: local(prot[j].ms), textStart: textStart(prot[j].text) },
        });
      }
    }
  }

  const planId = sha(moves.map(m => `${m.id}|${m.from}|${m.to}`).join(';') + '#' + unresolved.map(u => u.id).join(','));
  return {
    rules, nowIso: new Date(nowMs).toISOString(),
    queue: sched.map(x => ({ id: x.id, kind: x.kind, priority: x.priority, movable: x.movable, protectedReason: x.protectedReason, at: new Date(x.ms).toISOString(), local: local(x.ms) })),
    moves, unresolved, protectedConflicts,
    hasConflicts: moves.length > 0 || unresolved.length > 0,
    planId,
  };
}

module.exports = { classify, buildPlan, textStart, metaOf, MOVABLE_KINDS };
