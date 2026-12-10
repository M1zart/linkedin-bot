'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { nextSlot, nextSlots, conflictsAt, inWindow, tzParts, zonedToUtcMs } = require('../slots');

const T = s => Date.parse(s);
const warsaw = ms => { const p = tzParts(ms, 'Europe/Warsaw'); return `${String(p.d).padStart(2, '0')}.${String(p.mo).padStart(2, '0')} ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`; };

test('слоты: местное время Варшавы зимой и летом', () => {
  assert.strictEqual(zonedToUtcMs(2026, 12, 10, 9, 0, 'Europe/Warsaw'), T('2026-12-10T08:00:00Z'));
  assert.strictEqual(zonedToUtcMs(2026, 7, 10, 9, 0, 'Europe/Warsaw'), T('2026-07-10T07:00:00Z'));
  assert.strictEqual(warsaw(T('2026-12-10T15:00:00Z')), '10.12 16:00');
});

test('слоты: без занятого берётся ближайшее время с запасом 5 минут, округление вверх до 5', () => {
  const s = nextSlot({ nowMs: T('2026-12-10T15:02:00Z'), busy: [] }); // 16:02 по Варшаве
  assert.strictEqual(warsaw(s.ms), '10.12 16:10');
});

test('слоты: после окончания окна следующее утро 09:00, до начала окна 09:00 того же дня', () => {
  assert.strictEqual(warsaw(nextSlot({ nowMs: T('2026-12-10T19:30:00Z'), busy: [] }).ms), '11.12 09:00'); // 20:30 по Варшаве
  assert.strictEqual(warsaw(nextSlot({ nowMs: T('2026-12-10T03:00:00Z'), busy: [] }).ms), '10.12 09:00');
  assert.strictEqual(warsaw(nextSlot({ nowMs: T('2026-07-10T20:00:00Z'), busy: [] }).ms), '11.07 09:00'); // лето: 22:00 по Варшаве
});

test('слоты: 20:00 допустимо, 20:05 уже нет', () => {
  assert.ok(inWindow(T('2026-12-10T19:00:00Z')));   // 20:00
  assert.ok(!inWindow(T('2026-12-10T19:05:00Z')));  // 20:05
  assert.ok(!inWindow(T('2026-12-10T07:55:00Z')));  // 08:55
});

test('слоты: интервал 120 минут с обеих сторон от занятого', () => {
  const busy = [T('2026-12-10T15:30:00Z')]; // 16:30
  const s = nextSlot({ nowMs: T('2026-12-10T15:00:00Z'), busy }); // 16:00 конфликтует (до 16:30 меньше 120)
  assert.strictEqual(warsaw(s.ms), '10.12 18:30');
  assert.deepStrictEqual(conflictsAt(T('2026-12-10T15:00:00Z'), busy).length, 1);
  assert.deepStrictEqual(conflictsAt(T('2026-12-10T17:30:00Z'), busy).length, 0); // ровно 120 минут
});

test('слоты: цепочка занятых уходит на следующий день', () => {
  const busy = [T('2026-12-10T15:00:00Z'), T('2026-12-10T17:00:00Z'), T('2026-12-10T18:30:00Z')]; // 16:00, 18:00, 19:30
  const s = nextSlot({ nowMs: T('2026-12-10T15:01:00Z'), busy });
  assert.strictEqual(warsaw(s.ms), '11.12 09:00');
});

test('слоты: несколько кандидатов подряд не совпадают и держат интервал', () => {
  const r = nextSlots({ nowMs: T('2026-12-10T15:00:00Z'), busy: [] }, 3);
  assert.strictEqual(r.length, 3);
  assert.ok(r[1].ms - r[0].ms >= 120 * 60000 && r[2].ms - r[1].ms >= 120 * 60000);
});

test('слоты: свои настройки и пустое окно', () => {
  const s = nextSlot({ nowMs: T('2026-12-10T15:00:00Z'), busy: [T('2026-12-10T15:00:00Z')], intervalMin: 30 });
  assert.strictEqual(warsaw(s.ms), '10.12 16:30');
  assert.strictEqual(nextSlot({ nowMs: T('2026-12-10T15:00:00Z'), windowStart: '20:00', windowEnd: '09:00' }), null);
});
