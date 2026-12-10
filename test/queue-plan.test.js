'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { classify, buildPlan } = require('../queue-plan');
const { tzParts } = require('../slots');

const NOW = Date.parse('2026-12-14T08:00:00Z'); // понедельник, 09:00 по Варшаве
const RULES = { intervalMin: 120, windowStart: '09:00', windowEnd: '20:00', tz: 'Europe/Warsaw' };
const at = (h, mi = 0, day = 14) => new Date(Date.UTC(2026, 11, day, h - 1, mi)).toISOString(); // местное время Варшавы (зима, UTC+1)
const loc = iso => { const p = tzParts(Date.parse(iso), 'Europe/Warsaw'); return `${p.d}.${p.mo} ${p.h}:${String(p.mi).padStart(2, '0')}`; };

let n = 0;
const vii = (kind, iso, over = {}) => ({
  id: `row-${++n}`, status: 'scheduled', publishAt: iso, text: `Текст ${kind} ${n}`, viiKey: `key-${n}-xxxxxxxx`,
  viiMeta: JSON.stringify({ kind, auto: true, h: 'x' }), ...over,
});
const manualVii = (kind, iso) => vii(kind, iso, { viiMeta: JSON.stringify({ kind, auto: false }) });
const miniApp = iso => ({ id: `row-${++n}`, status: 'scheduled', publishAt: iso, text: 'Пост из Mini App', viiKey: '', viiMeta: '' });
const plan = (rows, fixed = [], over = {}) => buildPlan(rows, fixed, { nowMs: NOW, rules: RULES, formatLocal: loc, ...over });

test('приоритеты: авторские, рубрики и записи Mini App высокие, новости и мысли стандартные', () => {
  assert.strictEqual(classify(vii('news', at(12))).priority, 'standard');
  assert.strictEqual(classify(vii('thought', at(12))).priority, 'standard');
  assert.strictEqual(classify(vii('author', at(12))).priority, 'high');
  assert.strictEqual(classify(miniApp(at(12))).priority, 'high');
  assert.strictEqual(classify(vii('news', at(12), { text: '🎙 100 ГОЛОСОВ iGAMING\n\nТекст' })).priority, 'high');
  assert.strictEqual(classify(vii('news', at(12), { text: 'Вопрос букмекеру: про маржу' })).priority, 'high');
  assert.strictEqual(classify(vii('news', at(12), { rubric: '🎙 100 ГОЛОСОВ iGAMING' })).priority, 'high');
});

test('двигается только автоматическая новость или мысль; ручное время защищено для любого типа', () => {
  assert.strictEqual(classify(vii('news', at(12))).movable, true);
  assert.strictEqual(classify(vii('thought', at(12))).movable, true);
  const m = classify(manualVii('news', at(12)));
  assert.strictEqual(m.movable, false);
  assert.strictEqual(m.protectedReason, 'manual-time');
  assert.strictEqual(classify(manualVii('thought', at(12))).protectedReason, 'manual-time');
  assert.strictEqual(classify(miniApp(at(12))).protectedReason, 'manual');
  assert.strictEqual(classify(vii('author', at(12))).protectedReason, 'author');
  assert.strictEqual(classify(vii('other', at(12))).movable, false);
  assert.strictEqual(classify(vii('news', at(12), { status: 'publishing' })).movable, false);
  const busy = vii('news', at(12));
  assert.strictEqual(classify(busy, { inFlight: new Set([busy.id]) }).protectedReason, 'in-flight');
});

test('конфликтов нет: план пустой, ничего не двигается', () => {
  const p = plan([vii('news', at(11)), vii('thought', at(13)), miniApp(at(15))]);
  assert.strictEqual(p.hasConflicts, false);
  assert.deepStrictEqual(p.moves, []);
});

test('ручная запись рядом с автоматической новостью: новость сдвигается вперёд, ручная остаётся', () => {
  const news = vii('news', at(12));
  const hand = miniApp(at(12, 30));
  const p = plan([news, hand]);
  assert.strictEqual(p.moves.length, 1);
  const m = p.moves[0];
  assert.strictEqual(m.id, news.id);
  assert.strictEqual(m.fromLocal, '14.12 12:00');
  assert.strictEqual(m.toLocal, '14.12 14:30');
  assert.ok(m.reasons.includes('too_close'));
  assert.strictEqual(m.with[0].kind, 'manual');
  assert.ok(!p.moves.some(x => x.id === hand.id));
});

test('авторская запись и запись с ручным временем из VII не двигаются', () => {
  const author = vii('author', at(12, 30));
  const manual = manualVii('thought', at(15));
  const news = vii('news', at(12));
  const p = plan([news, author, manual]);
  assert.deepStrictEqual(p.moves.map(x => x.id), [news.id]);
  assert.strictEqual(p.moves[0].toLocal, '14.12 17:00'); // 14:30 было бы ровно через 120 минут после авторской, но ручная в 15:00 ближе 120 минут, значит 17:00
});

test('перенос не нарушает интервал ни с чем: ни с защищёнными, ни с вышедшими, ни с напоминаниями канала', () => {
  const news = vii('news', at(12));
  const fixed = [{ ms: Date.parse(at(11, 30)), source: 'published' }, { ms: Date.parse(at(14, 30)), source: 'channel' }];
  const p = plan([news, miniApp(at(12, 30))], fixed);
  assert.strictEqual(p.moves.length, 1);
  const to = Date.parse(p.moves[0].to);
  for (const ms of [...fixed.map(f => f.ms), Date.parse(at(12, 30))]) assert.ok(Math.abs(to - ms) >= 120 * 60000, `слишком близко к ${new Date(ms).toISOString()}`);
  assert.strictEqual(p.moves[0].toLocal, '14.12 16:30');
});

test('две автоматические рядом: остаётся первая, вторая сдвигается, порядок сохраняется', () => {
  const a = vii('news', at(12));
  const b = vii('thought', at(13));
  const c = vii('news', at(15));
  const p = plan([a, b, c]);
  assert.deepStrictEqual(p.moves.map(x => x.id), [b.id, c.id]);
  assert.strictEqual(p.moves[0].toLocal, '14.12 14:00');
  // c в 15:00 отстоит от нового 14:00 меньше, чем на 120 минут, поэтому тоже уходит вперёд и остаётся после b
  assert.strictEqual(p.moves[1].toLocal, '14.12 16:00');
  assert.ok(Date.parse(p.moves[1].to) > Date.parse(p.moves[0].to));
});

test('перенос только вперёд: время не становится раньше исходного', () => {
  const news = vii('news', at(12));
  const p = plan([news, miniApp(at(12, 30))], [{ ms: Date.parse(at(18)), source: 'published' }]);
  assert.ok(Date.parse(p.moves[0].to) > Date.parse(p.moves[0].from));
});

test('запись вне окна уходит в ближайшее окно', () => {
  const late = vii('news', at(22));
  const p = plan([late]);
  assert.strictEqual(p.moves.length, 1);
  assert.ok(p.moves[0].reasons.includes('outside_window'));
  assert.strictEqual(p.moves[0].toLocal, '15.12 9:00');
});

test('запись, которая выйдет в ближайшие минуты, не двигается', () => {
  const soon = vii('news', new Date(NOW + 2 * 60000).toISOString());
  const p = plan([soon, miniApp(new Date(NOW + 30 * 60000).toISOString())]);
  assert.deepStrictEqual(p.moves, []);
});

test('черновики и неактивные статусы в план не попадают и окон не занимают', () => {
  const draft = vii('thought', at(12), { status: 'thought_draft' });
  const cancelled = vii('news', at(12), { status: 'cancelled' });
  const news = vii('news', at(12, 30));
  const p = plan([draft, cancelled, news]);
  assert.deepStrictEqual(p.moves, []);
  assert.deepStrictEqual(p.queue.map(x => x.id), [news.id]);
});

test('резерв, совпадающий со временем записи очереди, не считается конфликтом с самой собой', () => {
  const news = vii('news', at(12));
  const p = plan([news], [{ ms: Date.parse(at(12)), source: 'recent' }]);
  assert.deepStrictEqual(p.moves, []);
});

test('если места нет в горизонте, запись попадает в unresolved и не двигается', () => {
  const news = vii('news', at(12));
  const fixed = [];
  for (let d = 14; d <= 30; d++) for (const h of [9, 11, 13, 15, 17, 19]) fixed.push({ ms: Date.parse(at(h, 0, d)), source: 'published' });
  const p = plan([news], fixed);
  assert.strictEqual(p.moves.length, 0);
  assert.strictEqual(p.unresolved.length, 1);
  assert.strictEqual(p.unresolved[0].id, news.id);
});

test('пары защищённых записей, которые мы двигать не вправе, показываются отдельно', () => {
  const a = miniApp(at(12));
  const b = vii('author', at(13));
  const p = plan([a, b]);
  assert.deepStrictEqual(p.moves, []);
  assert.strictEqual(p.protectedConflicts.length, 1);
});

test('planId стабилен для одного состояния очереди и меняется, когда меняется план', () => {
  const rows = [vii('news', at(12)), miniApp(at(12, 30))];
  const a = plan(rows), b = plan(rows);
  assert.strictEqual(a.planId, b.planId);
  const c = plan([...rows, miniApp(at(14, 30))]);
  assert.notStrictEqual(a.planId, c.planId);
});

test('перед и после зимнего и летнего времени окно и интервал остаются в местном времени', () => {
  // 28.03.2027 в Варшаве часы идут на летнее время: проверяем, что план считает по местным часам
  const now = Date.parse('2027-03-27T10:00:00Z');
  const news = { id: 'r1', status: 'scheduled', publishAt: '2027-03-28T10:00:00Z', text: 'x', viiKey: 'key-aaaaaaaa', viiMeta: JSON.stringify({ kind: 'news', auto: true }) };
  const hand = { id: 'r2', status: 'scheduled', publishAt: '2027-03-28T10:30:00Z', text: 'y', viiKey: '', viiMeta: '' };
  const p = buildPlan([news, hand], [], { nowMs: now, rules: RULES, formatLocal: loc });
  assert.strictEqual(p.moves.length, 1);
  assert.strictEqual(p.moves[0].toLocal, '28.3 14:30');
});
