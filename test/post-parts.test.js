'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../post-parts');
const { toTelegramHtml, visibleLength } = require('../post-format');

const mkErr = (status, message) => Object.assign(new Error(message), { httpStatus: status });
const len = t => visibleLength(toTelegramHtml(t));

test('splitParts: без маркера одна часть, с маркером части без служебных пустых строк по краям', () => {
  assert.deepStrictEqual(P.splitParts('Обычный пост'), ['Обычный пост']);
  const t = P.joinParts(['Первая **часть**\n\n1/3', 'Вторая', 'Третья\n\n#тег']);
  assert.deepStrictEqual(P.splitParts(t), ['Первая **часть**\n\n1/3', 'Вторая', 'Третья\n\n#тег']);
  assert.deepStrictEqual(P.splitParts('a\n' + P.PART_MARK + '\nb'), ['a', 'b']);
  assert.deepStrictEqual(P.splitParts(`текст со словом ${P.PART_MARK} внутри строки`), [`текст со словом ${P.PART_MARK} внутри строки`]);
});

test('assertParts: каждая часть отдельно, номер части в ошибке, обычный пост как раньше', () => {
  assert.strictEqual(P.assertParts(['а'.repeat(4096)], len, mkErr), 4096);
  assert.throws(() => P.assertParts(['а'.repeat(4097)], len, mkErr), /Пост длиннее лимита Telegram: 4097 из 4096/);
  assert.strictEqual(P.assertParts(['а'.repeat(4000), 'б'.repeat(4096)], len, mkErr), 4096);
  assert.throws(() => P.assertParts(['а', 'б'.repeat(5000)], len, mkErr), /Часть 2 длиннее лимита/);
  assert.throws(() => P.assertParts(['а', '  '], len, mkErr), /Часть 2 пуста/);
  assert.throws(() => P.assertParts(Array(13).fill('а'), len, mkErr), /Частей больше 12/);
  // ссылка считается по названию, а не по адресу
  assert.strictEqual(P.assertParts(['[сайт](https://example.com/' + 'a'.repeat(300) + ')'], len, mkErr), 4);
});

// Заменитель Telegram: записывает отправку, сбой по команде
function makeSender(opts = {}) {
  const log = []; let id = 100; const failAt = new Set(opts.failAt || []); let n = 0;
  return {
    log,
    sendFirst: async (text, photo) => {
      n++; if (failAt.has('first')) { failAt.delete('first'); throw new Error('Telegram 502'); }
      if (photo && opts.photoThenTextFails) { opts.photoThenTextFails = false; log.push('photo'); throw Object.assign(new Error('Telegram 502 на тексте'), { sentIds: [++id] }); }
      const ids = [++id]; log.push('first:' + text.slice(0, 5) + (photo ? '+photo' : '')); if (photo && opts.twoMessages) ids.push(++id); return ids;
    },
    sendText: async (text, ask) => {
      n++; if (failAt.has(text)) { failAt.delete(text); throw new Error('Telegram 502'); }
      log.push('text:' + text.slice(0, 5) + (ask ? '+ask' : '')); return ++id;
    },
    sendRest: async (text) => { log.push('rest:' + text.slice(0, 5)); return [++id]; },
  };
}

test('publishParts: все части по порядку, кнопка только на последней, картинка только с первой', async () => {
  const s = makeSender(); const saved = [];
  const res = await P.publishParts({ parts: ['Перва', 'Втора', 'Треть'], progress: P.progressOf({}), photo: { x: 1 }, askButton: true, ...s, onProgress: async p => saved.push(JSON.stringify(p)) });
  assert.deepStrictEqual(s.log, ['first:Перва+photo', 'text:Втора', 'text:Треть+ask']);
  assert.deepStrictEqual(res.sent, [[101], [102], [103]]);
  assert.strictEqual(saved.length, 6, 'перед каждой отправкой метка «в полёте», после каждой части подтверждение');
  assert.deepStrictEqual(saved.map(x => JSON.parse(x).pending), [0, null, 1, null, 2, null]);
});

test('publishParts: сбой на второй части, прогресс сохранён, повтор продолжает с неотправленной и не дублирует вышедшие', async () => {
  const s = makeSender({ failAt: ['Втора'] }); let stored = null;
  const onProgress = async p => { stored = { sent: p.sent, photoOnly: p.photoOnly, pending: p.pending }; };
  await assert.rejects(() => P.publishParts({ parts: ['Перва', 'Втора', 'Треть'], progress: P.progressOf({}), photo: null, askButton: false, ...s, onProgress }),
    e => { assert.ok(e.partial); assert.strictEqual(e.partial.done, 1); assert.strictEqual(e.partial.total, 3); return true; });
  assert.deepStrictEqual(stored.sent, [[101]]);
  // повтор: из записи берётся прогресс
  const res = await P.publishParts({ parts: ['Перва', 'Втора', 'Треть'], progress: P.progressOf(stored), photo: null, askButton: false, ...s, onProgress });
  assert.deepStrictEqual(s.log, ['first:Перва', 'text:Треть'.replace('Треть', 'Втора'), 'text:Треть'], 'первая часть второй раз не уходит');
  assert.deepStrictEqual(res.messageIds, [101, 102, 103]);
});

test('publishParts: фото вышло, текст первой части нет: повтор отправляет только текст, фото не дублируется', async () => {
  const s = makeSender({ photoThenTextFails: true }); let stored = null;
  const onProgress = async p => { stored = { sent: p.sent, photoOnly: p.photoOnly, pending: p.pending }; };
  await assert.rejects(() => P.publishParts({ parts: ['Перва', 'Втора'], progress: P.progressOf({}), photo: { x: 1 }, askButton: false, ...s, onProgress }), e => !!e.partial);
  assert.deepStrictEqual(stored, { sent: [[101]], photoOnly: true, pending: null });
  const res = await P.publishParts({ parts: ['Перва', 'Втора'], progress: P.progressOf(stored), photo: null, askButton: false, ...s, onProgress });
  assert.deepStrictEqual(s.log, ['photo', 'rest:Перва', 'text:Втора']);
  assert.deepStrictEqual(res.messageIds, [101, 102, 103]);
  assert.strictEqual(stored.photoOnly, false);
});

test('publishParts: первая часть не ушла совсем, это обычная ошибка без прогресса', async () => {
  const s = makeSender({ failAt: ['first'] });
  await assert.rejects(() => P.publishParts({ parts: ['а', 'б'], progress: P.progressOf({}), photo: null, askButton: false, ...s, onProgress: async () => {} }), e => !e.partial && /502/.test(e.message));
});

test('publishParts: прогресс не записался, отправка останавливается, чтобы не плодить дубли', async () => {
  const s = makeSender();
  await assert.rejects(() => P.publishParts({ parts: ['а', 'б', 'в'], progress: P.progressOf({}), photo: null, askButton: false, ...s, onProgress: async p => { if (p.pending === null) throw new Error('Notion 500'); } }),
    e => { assert.ok(e.partial); assert.match(e.message, /прогресс не записан/); return true; });
  assert.deepStrictEqual(s.log, ['first:а'], 'вторая часть не отправлялась');
});

test('progressOf и hasProgress', () => {
  assert.deepStrictEqual(P.progressOf(null), { sent: [], photoOnly: false, pending: null });
  assert.strictEqual(P.hasProgress({ sent: [[1]] }), true);
  assert.strictEqual(P.hasProgress({ sent: [] }), false);
  assert.deepStrictEqual(P.flatIds(P.progressOf({ sent: [[1, 2], [3]] })), [1, 2, 3]);
});

// ── Неопределённый результат отправки ──

function uncertain(msg) { return Object.assign(new Error(msg), { uncertain: true }); }

test('неопределённый таймаут части 2: метка остаётся, повтор вслепую запрещён, после решения автора продолжается', async () => {
  const s = makeSender();
  let stored = null;
  const onProgress = async p => { stored = { sent: p.sent, photoOnly: p.photoOnly, pending: p.pending }; };
  const flaky = { ...s, sendText: async (t, ask) => { if (t === 'Втора') throw uncertain('timeout'); return s.sendText(t, ask); } };
  await assert.rejects(() => P.publishParts({ parts: ['Перва', 'Втора', 'Треть'], progress: P.progressOf({}), photo: null, askButton: false, ...flaky, onProgress }),
    e => { assert.strictEqual(e.partial.uncertain, true); assert.strictEqual(e.httpStatus, 409); return true; });
  assert.strictEqual(stored.pending, 1, 'метка «в полёте» записана до отправки и не снята');
  assert.deepStrictEqual(stored.sent, [[101]]);
  const before = s.log.length;
  await assert.rejects(() => P.publishParts({ parts: ['Перва', 'Втора', 'Треть'], progress: P.progressOf(stored), photo: null, askButton: false, ...s, onProgress }),
    e => e.partial && e.partial.uncertain);
  assert.strictEqual(s.log.length, before, 'повтор ничего не отправил');
  const res = await P.publishParts({ parts: ['Перва', 'Втора', 'Треть'], progress: P.progressOf({ ...stored, pending: null }), photo: null, askButton: false, ...s, onProgress });
  assert.strictEqual(res.parts, 3);
  assert.deepStrictEqual(s.log.slice(before), ['text:Втора', 'text:Треть']);
});

test('перезапуск между отправкой и записью: метка «в полёте» из записи блокирует повтор', async () => {
  const s = makeSender();
  await assert.rejects(() => P.publishParts({ parts: ['а', 'б'], progress: P.progressOf({ sent: [[1]], pending: 1 }), photo: null, askButton: false, ...s, onProgress: async () => {} }), e => e.partial.uncertain);
  assert.deepStrictEqual(s.log, []);
});

test('явный отказ Telegram снимает метку: повтор той же части безопасен', async () => {
  const s = makeSender(); let stored = null;
  const onProgress = async p => { stored = { sent: p.sent, photoOnly: p.photoOnly, pending: p.pending }; };
  const rej = { ...s, sendText: async () => { throw new Error('Bad Request: chat not found'); } };
  await assert.rejects(() => P.publishParts({ parts: ['а', 'б'], progress: P.progressOf({}), photo: null, askButton: false, ...rej, onProgress }), e => e.partial && !e.partial.uncertain);
  assert.strictEqual(stored.pending, null);
});

test('метка не записалась: ничего не отправлено, ошибка обычная', async () => {
  const s = makeSender();
  await assert.rejects(() => P.publishParts({ parts: ['а', 'б'], progress: P.progressOf({}), photo: null, askButton: false, ...s, onProgress: async () => { throw new Error('Notion 500'); } }), e => !e.partial);
  assert.deepStrictEqual(s.log, []);
});

test('сбой после картинки при неопределённом тексте: картинка в прогрессе, текст под меткой', async () => {
  const s = makeSender(); let stored = null;
  const onProgress = async p => { stored = { sent: p.sent, photoOnly: p.photoOnly, pending: p.pending }; };
  const sendFirst = async () => { throw Object.assign(new Error('timeout'), { sentIds: [77], uncertain: true }); };
  await assert.rejects(() => P.publishParts({ parts: ['а', 'б'], progress: P.progressOf({}), photo: { x: 1 }, askButton: false, ...s, sendFirst, onProgress }), e => e.partial.uncertain);
  assert.deepStrictEqual(stored, { sent: [[77]], photoOnly: true, pending: 0 });
});
