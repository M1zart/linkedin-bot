'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { createViiApi } = require('../vii-api');
const { tzParts } = require('../slots');

const NOW = Date.parse('2026-12-10T15:00:00Z'); // 16:00 по Варшаве
const SECRET = 'test-vii-secret';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const httpError = (status, message) => Object.assign(new Error(message), { httpStatus: status });

// Заменитель очереди Notion: строки, создание с задержкой, запрос по фильтрам из кода, отказы по команде
function makeEnv(opts = {}) {
  const store = opts.store || [];
  const env = {
    store, created: 0, published: [], failCreate: 0, failQuery: 0, hideMs: opts.hideMs || 0, now: NOW,
  };
  const visible = r => !(env.hideMs && Date.now() - r._born < env.hideMs); // задержка выдачи только что созданной строки
  const match = (r, f) => {
    if (f.and) return f.and.every(x => match(r, x));
    if (f.or) return f.or.some(x => match(r, x));
    if (f.property === 'Status') return r.status === f.select.equals;
    if (f.property === 'Ключ VII') return r.viiKey === f.rich_text.equals;
    if (f.property === 'Publish At') return Date.parse(r.publishAt) >= Date.parse(f.date.on_or_after);
    throw new Error('фильтр не поддержан в тесте: ' + JSON.stringify(f));
  };
  const deps = {
    secret: SECRET, env: opts.env || {}, now: () => env.now,
    safeEqual: (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); },
    scheduleConfigured: () => true,
    notionReq: async () => ({}),
    scheduleDsId: 'ds',
    statusIs: s => ({ property: 'Status', select: { equals: s } }),
    schedQuery: async (f) => { if (env.failQuery) { env.failQuery--; throw new Error('Notion 502'); } await sleep(2); return store.filter(r => visible(r) && match(r, f)); },
    schedCreate: async (text, iso, owner, ask, img, extra) => {
      if (env.failCreate) { env.failCreate--; throw httpError(502, 'Notion 502'); }
      await sleep(15);
      const meta = extra['Данные VII'].rich_text[0].text.content;
      const row = { id: crypto.randomUUID(), text, publishAt: iso, status: 'scheduled', owner, link: null, error: '', askButton: !!ask, imageUrl: img ? 'x' : null,
        viiKey: extra['Ключ VII'].rich_text[0].text.content, viiMeta: meta, _born: Date.now() };
      store.push(row); env.created++;
      return row;
    },
    schedGet: async id => { const r = store.find(x => x.id === id); if (!r) throw new Error('нет'); return r; },
    schedUpdate: async (id, p) => { const r = store.find(x => x.id === id); if (p.status) r.status = p.status; if (p.publishAt) r.publishAt = p.publishAt; if (p.text !== undefined) r.text = p.text; if (p.viiMeta !== undefined) r.viiMeta = p.viiMeta; },
    runScheduledPost: async (row) => { env.published.push(row.id); await sleep(10); row.status = 'published'; row.link = 'https://t.me/c/1'; return { status: 'published', link: row.link }; },
    schedInFlight: new Set(),
    assertPostText: t => { if (!String(t || '').trim()) throw httpError(400, 'Пустой текст'); if (t.length > 4096) throw httpError(400, 'Длиннее 4096'); return t.length; },
    httpError, formatWarsaw: iso => iso, scrub: s => s,
    ownerId: () => 111,
  };
  return { env, deps, api: createViiApi(deps) };
}

const body = (over = {}) => ({ key: 'vii:draft:1:aaaa', text: 'Текст поста про линию', when: 'auto', kind: 'news', ...over });
const warsaw = iso => { const p = tzParts(Date.parse(iso), 'Europe/Warsaw'); return `${p.d}.${p.mo} ${p.h}:${String(p.mi).padStart(2, '0')}`; };

// Вызов обработчика через настоящий HTTP, чтобы проверить и защиту
async function withServer(api, fn) {
  const srv = http.createServer((req, res) => { if (!api.route(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise(r => srv.listen(0, r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (method, path, b, secret = SECRET) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(secret ? { Authorization: 'Bearer ' + secret } : {}) }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json() };
  };
  try { await fn(call); } finally { srv.close(); }
}

test('доступ: без секрета и с чужим секретом 403, с верным работает; пустой секрет закрывает всё', async () => {
  const { api } = makeEnv();
  await withServer(api, async call => {
    assert.strictEqual((await call('GET', '/api/vii/queue', null, null)).status, 403);
    assert.strictEqual((await call('GET', '/api/vii/queue', null, 'wrong')).status, 403);
    assert.strictEqual((await call('GET', '/api/vii/queue')).status, 200);
    assert.strictEqual((await call('GET', '/api/vii/nothing')).status, 404);
  });
  const closed = makeEnv();
  closed.deps.secret = '';
  const api2 = createViiApi(closed.deps);
  await withServer(api2, async call => assert.strictEqual((await call('GET', '/api/vii/queue', null, '')).status, 403));
});

test('идемпотентность: двойное нажатие «Готово» (два одновременных запроса с одним ключом) создаёт одну запись', async () => {
  const { env, api } = makeEnv();
  const [a, b] = await Promise.all([schedule(api, body()), schedule(api, body())]);
  assert.strictEqual(env.created, 1);
  assert.strictEqual(a.id, b.id);
  assert.strictEqual([a, b].filter(x => x.duplicate).length, 1);
});

// Прямой вызов через HTTP-обработчик без сервера: используем withServer для одного запроса
async function schedule(api, b) { let out; await withServer(api, async call => { const r = await call('POST', '/api/vii/schedule', b); if (r.status !== 200) throw Object.assign(new Error(r.json.error), { status: r.status }); out = r.json; }); return out; }

test('идемпотентность: десять параллельных запросов с одним ключом и пять с разными', async () => {
  const { env, api } = makeEnv();
  await withServer(api, async call => {
    const same = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/vii/schedule', body())));
    assert.ok(same.every(r => r.status === 200));
    assert.strictEqual(new Set(same.map(r => r.json.id)).size, 1);
    assert.strictEqual(env.created, 1);
    const diff = await Promise.all(Array.from({ length: 5 }, (_, i) => call('POST', '/api/vii/schedule', body({ key: 'vii:draft:' + (i + 2) + ':bbbb', text: 'Другой текст ' + i }))));
    assert.ok(diff.every(r => r.status === 200));
    assert.strictEqual(new Set(diff.map(r => r.json.publishAt)).size, 5, 'у пяти материалов пять разных окон');
    assert.strictEqual(env.created, 6);
  });
});

test('идемпотентность: повтор после потерянного ответа (запись создана, клиент не получил ответ)', async () => {
  const { env, api } = makeEnv();
  const first = await schedule(api, body());
  const again = await schedule(api, body()); // тот же процесс: ответ из памяти
  assert.strictEqual(again.id, first.id);
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(env.created, 1);
});

test('идемпотентность: повтор после перезапуска Post Bot находит запись в очереди по ключу', async () => {
  const { env, deps, api } = makeEnv();
  const first = await schedule(api, body());
  const restarted = createViiApi(deps); // память пуста, очередь Notion та же
  const again = await schedule(restarted, body());
  assert.strictEqual(again.id, first.id);
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(env.created, 1);
});

test('идемпотентность: Notion не сразу отдаёт новую запись, повтор всё равно не создаёт дубль', async () => {
  const { env, api } = makeEnv({ hideMs: 500 });
  const first = await schedule(api, body());
  const again = await schedule(api, body());
  assert.strictEqual(again.id, first.id);
  assert.strictEqual(env.created, 1);
  // два материала сразу друг за другом: второе окно не совпадает с первым, хотя Notion первую запись ещё не показывает
  const second = await schedule(api, body({ key: 'vii:draft:2:cccc', text: 'Второй материал' }));
  assert.notStrictEqual(second.publishAt, first.publishAt);
  assert.ok(Math.abs(Date.parse(second.publishAt) - Date.parse(first.publishAt)) >= 120 * 60000);
});

test('повтор после ошибки: сбой создания не оставляет записи, повтор с тем же ключом создаёт ровно одну', async () => {
  const { env, api } = makeEnv();
  env.failCreate = 1;
  await assert.rejects(() => schedule(api, body()), e => e.status === 502);
  assert.strictEqual(env.created, 0);
  const ok = await schedule(api, body());
  assert.strictEqual(env.created, 1);
  assert.strictEqual(ok.duplicate, false);
});

test('сбой чтения очереди при проверке ключа: запись не создаётся (лучше ошибка, чем дубль)', async () => {
  const { env, api } = makeEnv();
  env.failQuery = 1;
  await assert.rejects(() => schedule(api, body()), e => e.status === 500);
  assert.strictEqual(env.created, 0);
});

test('тот же ключ с другим текстом отклоняется, запись не меняется', async () => {
  const { env, api } = makeEnv();
  await schedule(api, body());
  await assert.rejects(() => schedule(api, body({ text: 'Совсем другой текст' })), e => e.status === 409);
  assert.strictEqual(env.created, 1);
  assert.strictEqual(env.store[0].text, 'Текст поста про линию');
});

test('проверка входа: ключ, пустой текст, неверное время', async () => {
  const { env, api } = makeEnv();
  await assert.rejects(() => schedule(api, body({ key: 'x' })), e => e.status === 400);
  await assert.rejects(() => schedule(api, body({ text: '   ' })), e => e.status === 400);
  await assert.rejects(() => schedule(api, body({ when: 'завтра' })), e => e.status === 400);
  await assert.rejects(() => schedule(api, body({ when: '2026-12-10T15:00:30Z' })), e => e.status === 400); // меньше минуты
  assert.strictEqual(env.created, 0);
});

test('автоокно: в пределах 09:00-20:00 Варшавы и не ближе 120 минут к занятому (очередь, недавно вышедшее, внешнее)', async () => {
  const { env, api } = makeEnv();
  env.store.push({ id: crypto.randomUUID(), text: 'x', status: 'scheduled', publishAt: '2026-12-10T15:30:00Z', owner: 111 });          // 16:30
  env.store.push({ id: crypto.randomUUID(), text: 'y', status: 'published', publishAt: '2026-12-10T14:40:00Z', owner: 111, link: 'l' }); // вышло в 15:40, считается занятым
  const r = await schedule(api, body({ extraBusy: ['2026-12-10T17:30:00Z'] }));                                                       // внешнее 18:30
  assert.strictEqual(warsaw(r.publishAt), '11.12 9:00'); // 20:30 уже вне окна, поэтому утро следующего дня
});

test('ручное время имеет приоритет: запись создаётся, о близости других публикаций сообщается', async () => {
  const { env, api } = makeEnv();
  env.store.push({ id: crypto.randomUUID(), text: 'x', status: 'scheduled', publishAt: '2026-12-10T17:00:00Z', owner: 111 });
  const r = await schedule(api, body({ when: '2026-12-10T17:30:00Z' }));
  assert.strictEqual(r.publishAt, '2026-12-10T17:30:00.000Z');
  assert.strictEqual(r.conflicts.length, 1);
  assert.strictEqual(r.auto, false);
});

test('«сейчас»: публикуется один раз, двойное нажатие не публикует второй раз', async () => {
  const { env, api } = makeEnv();
  const [a, b] = await Promise.all([schedule(api, body({ when: 'now' })), schedule(api, body({ when: 'now' }))]);
  assert.strictEqual(env.created, 1);
  assert.strictEqual(env.published.length, 1);
  assert.strictEqual(a.id, b.id);
  assert.strictEqual(a.status, 'published');
  const later = await schedule(api, body({ when: 'now' })); // и позже
  assert.strictEqual(env.published.length, 1);
  assert.strictEqual(later.duplicate, true);
});

test('очередь и действия: просмотр, отмена, перенос на ближайшее окно, чужая запись, запись не в очереди', async () => {
  const { env, api } = makeEnv();
  const r1 = await schedule(api, body());
  const r2 = await schedule(api, body({ key: 'vii:draft:2:bbbb', text: 'Второй' }));
  await withServer(api, async call => {
    const q = await call('GET', '/api/vii/queue');
    assert.strictEqual(q.json.items.length, 2);
    assert.deepStrictEqual(q.json.rules, { intervalMin: 120, windowStart: '09:00', windowEnd: '20:00', tz: 'Europe/Warsaw' });
    assert.strictEqual((await call('POST', '/api/vii/queue-action', { id: r1.id, action: 'cancel' })).json.status, 'cancelled');
    assert.strictEqual((await call('POST', '/api/vii/queue-action', { id: r1.id, action: 'cancel' })).status, 409);
    const mv = await call('POST', '/api/vii/queue-action', { id: r2.id, action: 'reschedule', when: 'auto' });
    assert.strictEqual(mv.status, 200);
    env.store.find(x => x.id === r2.id).owner = 999;
    assert.strictEqual((await call('POST', '/api/vii/queue-action', { id: r2.id, action: 'cancel' })).status, 403);
    assert.strictEqual((await call('POST', '/api/vii/queue-action', { id: 'zzz', action: 'cancel' })).status, 400);
  });
});

test('слоты без резерва: предварительный список окон не занимает время', async () => {
  const { env, api } = makeEnv();
  await withServer(api, async call => {
    const a = await call('POST', '/api/vii/slot', { count: 3 });
    const b = await call('POST', '/api/vii/slot', { count: 3 });
    assert.deepStrictEqual(a.json.slots, b.json.slots);
    assert.strictEqual(a.json.slots.length, 3);
    assert.strictEqual(env.created, 0);
  });
});

test('публикации, замеченные этим процессом (в том числе «сразу» мимо очереди), занимают окно', async () => {
  const { env, api } = makeEnv();
  api.noteChannelPost(NOW - 10 * 60000); // вышло 10 минут назад
  const r = await schedule(api, body());
  assert.ok(Date.parse(r.publishAt) - (NOW - 10 * 60000) >= 120 * 60000);
});

test('повтор после отмены записи: новая запись не создаётся, вернётся фактический статус «cancelled»', async () => {
  const { env, api } = makeEnv();
  const first = await schedule(api, body());
  await withServer(api, async call => assert.strictEqual((await call('POST', '/api/vii/queue-action', { id: first.id, action: 'cancel' })).status, 200));
  const again = await schedule(api, body());
  assert.strictEqual(again.id, first.id);
  assert.strictEqual(again.status, 'cancelled');
  assert.strictEqual(env.created, 1);
});

// ── Правка текста моделью (этап B): платный вызов по кнопке, один запрос, расход возвращается в ответе ──
test('правка: один вызов модели, режим попадает в промпт, расход токенов возвращается; без Notion тоже работает', async () => {
  const { deps } = makeEnv();
  const calls = [];
  deps.aiEdit = async (system, user, max) => { calls.push({ system, user, max }); return { text: '  Исправленный текст  ', usage: { input_tokens: 700, output_tokens: 120, model: 'claude-test' } }; };
  deps.scheduleConfigured = () => false; // очередь не настроена: правка к ней не обращается
  const api = createViiApi(deps);
  await withServer(api, async call => {
    const r = await call('POST', '/api/vii/edit', { text: 'Исходный текст', mode: 'sharper' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.text, 'Исправленный текст');
    assert.deepStrictEqual(r.json.usage, { input_tokens: 700, output_tokens: 120, model: 'claude-test' });
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0].system, /СДЕЛАТЬ ОСТРЕЕ/);
    assert.match(calls[0].system, /Не добавляй фактов/);
    assert.strictEqual(calls[0].user, 'Исходный текст');
    // очередь без Notion по-прежнему закрыта
    assert.strictEqual((await call('GET', '/api/vii/queue')).status, 503);
  });
});

test('правка: режим format только про структуру, правила про термины попадают в промпт', async () => {
  const { deps } = makeEnv();
  const calls = [];
  deps.aiEdit = async (system, user) => { calls.push({ system, user }); return { text: 'Текст', usage: { input_tokens: 10, output_tokens: 5 } }; };
  const api = createViiApi(deps);
  await withServer(api, async call => {
    const r = await call('POST', '/api/vii/edit', { text: 'Исходный текст', mode: 'format' });
    assert.strictEqual(r.status, 200);
    assert.match(calls[0].system, /ОФОРМИТЬ ПОСТ/);
    assert.match(calls[0].system, /формулировки и знаки препинания автора не менять/);
    assert.match(calls[0].system, /английские сокращения/);
  });
});

test('правка: плохой режим, пустой и слишком длинный текст, нет ключа модели, сбой модели; без секрета 403 и модель не вызывается', async () => {
  const { deps } = makeEnv();
  let n = 0;
  deps.aiEdit = async () => { n++; return null; };
  const api = createViiApi(deps);
  await withServer(api, async call => {
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: 'т', mode: 'rewrite' })).status, 400);
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: '  ', mode: 'fix' })).status, 400);
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: 'а'.repeat(8001), mode: 'fix' })).status, 400);
    assert.strictEqual(n, 0);
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: 'т', mode: 'fix' }, null)).status, 403);
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: 'т', mode: 'fix' }, 'wrong')).status, 403);
    assert.strictEqual(n, 0);
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: 'т', mode: 'fix' })).status, 502); // модель вернула null
  });
  const noKey = makeEnv();
  noKey.deps.aiEdit = null;
  await withServer(createViiApi(noKey.deps), async call => {
    assert.strictEqual((await call('POST', '/api/vii/edit', { text: 'т', mode: 'fix' })).status, 503);
  });
});

test('черновик мысли (статус thought_draft) не занимает окон, не виден в очереди и не публикуется', async () => {
  const draft = { id: '0123456789abcdef0123456789abcdef', text: 'Черновик мысли', publishAt: new Date(NOW + 3600000).toISOString(), status: 'thought_draft', owner: 111, link: null, error: '', askButton: false, imageUrl: null, viiKey: 'vii-thoughtdraft-abc', viiMeta: '{"kind":"thought","draft":true}', _born: 0 };
  const { env, api } = makeEnv({ store: [draft] });
  await withServer(api, async call => {
    const q = await call('GET', '/api/vii/queue');
    assert.strictEqual(q.status, 200);
    assert.strictEqual(q.json.items.length, 0, 'черновик не показывается в очереди');
    const s = await call('POST', '/api/vii/slot', { count: 1 });
    const slotMs = Date.parse(s.json.slots[0].iso);
    assert.ok(Math.abs(slotMs - Date.parse(draft.publishAt)) >= 0 && s.json.slots.length === 1);
    // даже если у черновика случайно есть время, оно не блокирует окно: первое окно совпадает с окном без черновика
    const clean = makeEnv();
    await withServer(clean.api, async call2 => {
      const s2 = await call2('POST', '/api/vii/slot', { count: 1 });
      assert.strictEqual(s.json.slots[0].iso, s2.json.slots[0].iso);
    });
    const r = await call('POST', '/api/vii/queue-action', { id: '0123456789abcdef0123456789abcdef', action: 'publish' });
    assert.strictEqual(r.status, 409, 'опубликовать или перенести черновик через очередь нельзя: он не в статусе scheduled');
  });
  assert.deepStrictEqual(env.published, [], 'планировщик Post Bot ничего не опубликовал');
  assert.strictEqual(draft.status, 'thought_draft');
});

// ── Этап D1: приоритеты и план переноса ──
const wrow = (over = {}) => ({ id: crypto.randomUUID(), status: 'scheduled', owner: 111, link: null, error: '', text: 'Пост', publishAt: new Date(NOW + 3 * 3600000).toISOString(), viiKey: '', viiMeta: '', ...over });
const auto = (kind, iso) => wrow({ viiKey: 'k-' + crypto.randomUUID().slice(0, 12), viiMeta: JSON.stringify({ kind, auto: true, h: 'x' }), publishAt: iso });

test('D1 план: это чтение. Ничего не меняется в очереди, повтор даёт тот же план', async () => {
  const news = auto('news', new Date(NOW + 4 * 3600000).toISOString());
  const hand = wrow({ publishAt: new Date(NOW + 4.5 * 3600000).toISOString() });
  const { api, env } = makeEnv({ store: [news, hand] });
  const before = JSON.stringify(env.store);
  await withServer(api, async call => {
    const a = await call('POST', '/api/vii/plan', {});
    const b = await call('POST', '/api/vii/plan', {});
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.json.moves.length, 1);
    assert.strictEqual(a.json.moves[0].id, news.id);
    assert.strictEqual(a.json.planId, b.json.planId);
    assert.strictEqual((await call('POST', '/api/vii/plan', {}, 'wrong')).status, 403);
  });
  assert.strictEqual(JSON.stringify(env.store), before, 'план ничего не записывает');
  assert.strictEqual(env.created, 0);
});

test('D1 план: напоминания канала из extraBusy и вышедшие недавно посты учитываются', async () => {
  const news = auto('news', new Date(NOW + 2 * 3600000).toISOString());
  const { api } = makeEnv({ store: [news] });
  await withServer(api, async call => {
    const empty = await call('POST', '/api/vii/plan', {});
    assert.strictEqual(empty.json.moves.length, 0);
    const withTask = await call('POST', '/api/vii/plan', { extraBusy: [new Date(NOW + 2.5 * 3600000).toISOString()] });
    assert.strictEqual(withTask.json.moves.length, 1);
    assert.strictEqual(withTask.json.moves[0].with[0].source, 'channel');
  });
});

test('D1 очередь: у каждой записи приоритет и признак защиты, у записи не из VII приоритет высокий', async () => {
  const news = auto('news', new Date(NOW + 5 * 3600000).toISOString());
  const hand = wrow({ publishAt: new Date(NOW + 8 * 3600000).toISOString() });
  const { api } = makeEnv({ store: [news, hand] });
  await withServer(api, async call => {
    const q = (await call('GET', '/api/vii/queue')).json.items;
    const n = q.find(x => x.id === news.id), h = q.find(x => x.id === hand.id);
    assert.deepStrictEqual([n.priority, n.movable], ['standard', true]);
    assert.deepStrictEqual([h.priority, h.movable, h.protectedReason], ['high', false, 'manual']);
  });
});

test('D1 ручной перенос защищает запись: после выбора времени вручную автоматический перенос её не двигает', async () => {
  const news = auto('news', new Date(NOW + 4 * 3600000).toISOString());
  const hand = wrow({ publishAt: new Date(NOW + 4.5 * 3600000).toISOString() });
  const { api, env } = makeEnv({ store: [news, hand] });
  await withServer(api, async call => {
    assert.strictEqual((await call('POST', '/api/vii/plan', {})).json.moves.length, 1);
    const target = new Date(NOW + 4 * 3600000 + 60000).toISOString();
    const r = await call('POST', '/api/vii/queue-action', { id: news.id, action: 'reschedule', when: target });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(JSON.parse(env.store.find(x => x.id === news.id).viiMeta).auto, false);
    const after = await call('POST', '/api/vii/plan', {});
    assert.strictEqual(after.json.moves.length, 0, 'запись с вручную выбранным временем не двигается');
    assert.ok(after.json.protectedConflicts.length >= 1);
    // перенос в ближайшее окно признак автоматической записи сохраняет
    const n2 = auto('thought', new Date(NOW + 20 * 3600000).toISOString());
    env.store.push(n2);
    await call('POST', '/api/vii/queue-action', { id: n2.id, action: 'reschedule', when: 'auto' });
    assert.strictEqual(JSON.parse(env.store.find(x => x.id === n2.id).viiMeta).auto, true);
  });
});

// ── Этап D2: применение плана переноса ──
const planScene = () => {
  const news = auto('news', new Date(NOW + 4 * 3600000).toISOString());          // 20:00 Варшава
  const hand = wrow({ publishAt: new Date(NOW + 4.5 * 3600000).toISOString() });  // 20:30, Mini App
  const author = wrow({ viiKey: 'k-author-aaaaaaaa', viiMeta: JSON.stringify({ kind: 'author', auto: false }), publishAt: new Date(NOW + 30 * 3600000).toISOString() });
  return { news, hand, author, ...makeEnv({ store: [news, hand, author] }) };
};
const applyBody = p => ({ planId: p.planId, moves: p.moves.map(m => ({ id: m.id, from: m.from, to: m.to })) });

test('D2 применение: двигает только то, что в плане; ручная и авторская записи остаются; ответ показывает старое и новое время', async () => {
  const { news, hand, author, api, env } = planScene();
  await withServer(api, async call => {
    const p = (await call('POST', '/api/vii/plan', {})).json;
    assert.strictEqual(p.moves.length, 1);
    const r = await call('POST', '/api/vii/plan-apply', applyBody(p));
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.duplicate, false);
    assert.strictEqual(r.json.results[0].from, p.moves[0].from);
    assert.strictEqual(r.json.results[0].to, p.moves[0].to);
    assert.strictEqual(env.store.find(x => x.id === news.id).publishAt, p.moves[0].to);
    assert.strictEqual(env.store.find(x => x.id === hand.id).publishAt, new Date(NOW + 4.5 * 3600000).toISOString());
    assert.strictEqual(env.store.find(x => x.id === author.id).publishAt, new Date(NOW + 30 * 3600000).toISOString());
    const after = (await call('POST', '/api/vii/plan', {})).json;
    assert.strictEqual(after.moves.length, 0, 'после применения конфликтов нет');
  });
});

test('D2 применение: повтор того же плана ничего не меняет и не пишет в очередь второй раз', async () => {
  const { api, env } = planScene();
  let writes = 0;
  const orig = env.store;
  await withServer(api, async call => {
    const p = (await call('POST', '/api/vii/plan', {})).json;
    const first = await call('POST', '/api/vii/plan-apply', applyBody(p));
    const snap = JSON.stringify(orig);
    const second = await call('POST', '/api/vii/plan-apply', applyBody(p));
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.json.duplicate, true);
    assert.deepStrictEqual(second.json.results, first.json.results);
    assert.strictEqual(JSON.stringify(orig), snap);
    // два одновременных подтверждения (двойной клик): ровно одно применяется
    const sc = planScene();
    await withServer(sc.api, async call2 => {
      const p2 = (await call2('POST', '/api/vii/plan', {})).json;
      const both = await Promise.all([call2('POST', '/api/vii/plan-apply', applyBody(p2)), call2('POST', '/api/vii/plan-apply', applyBody(p2))]);
      assert.ok(both.every(x => x.status === 200));
      assert.strictEqual(both.filter(x => x.json.duplicate).length, 1);
      assert.strictEqual(sc.env.store.find(x => x.id === sc.news.id).publishAt, p2.moves[0].to);
    });
  });
  void writes;
});

test('D2 применение: очередь изменилась между предпросмотром и подтверждением, ничего не применяется', async () => {
  const { news, hand, api, env } = planScene();
  await withServer(api, async call => {
    const p = (await call('POST', '/api/vii/plan', {})).json;
    // пока автор смотрел предпросмотр, в очереди появилась ещё одна ручная запись на целевое время
    env.store.push(wrow({ publishAt: p.moves[0].to }));
    const before = JSON.stringify(env.store);
    const r = await call('POST', '/api/vii/plan-apply', applyBody(p));
    assert.strictEqual(r.status, 409);
    assert.match(r.json.error, /изменилась/);
    assert.strictEqual(JSON.stringify(env.store), before);
    assert.strictEqual(env.store.find(x => x.id === news.id).publishAt, new Date(NOW + 4 * 3600000).toISOString());
    void hand;
  });
});

test('D2 применение: нельзя подсунуть перенос защищённой записи или время, которого нет в плане', async () => {
  const { news, hand, author, api, env } = planScene();
  await withServer(api, async call => {
    const p = (await call('POST', '/api/vii/plan', {})).json;
    const before = JSON.stringify(env.store);
    const forged = [
      { planId: p.planId, moves: [{ id: hand.id, from: hand.publishAt, to: new Date(NOW + 9 * 3600000).toISOString() }] },
      { planId: p.planId, moves: [{ id: author.id, from: author.publishAt, to: new Date(NOW + 40 * 3600000).toISOString() }] },
      { planId: p.planId, moves: [{ id: news.id, from: news.publishAt, to: new Date(NOW + 9 * 3600000).toISOString() }] },
      { planId: p.planId, moves: [] },
      { planId: 'zzz', moves: p.moves },
    ];
    for (const b of forged) { const r = await call('POST', '/api/vii/plan-apply', b); assert.ok([400, 409].includes(r.status), JSON.stringify(b) + ' -> ' + r.status); }
    assert.strictEqual(JSON.stringify(env.store), before);
    assert.strictEqual((await call('POST', '/api/vii/plan-apply', applyBody(p), 'wrong')).status, 403);
  });
});

test('D2 применение: запись уже публикуется или отменена, перенос не применяется', async () => {
  const { news, api, env, deps } = planScene();
  await withServer(api, async call => {
    const p = (await call('POST', '/api/vii/plan', {})).json;
    deps.schedInFlight.add(news.id);
    assert.strictEqual((await call('POST', '/api/vii/plan-apply', applyBody(p))).status, 409);
    deps.schedInFlight.delete(news.id);
    env.store.find(x => x.id === news.id).status = 'cancelled';
    assert.strictEqual((await call('POST', '/api/vii/plan-apply', applyBody(p))).status, 409);
    assert.strictEqual(env.store.find(x => x.id === news.id).status, 'cancelled');
  });
});

test('D2 применение: сбой записи на середине возвращает прежнее время всех записей', async () => {
  const a = auto('news', new Date(NOW + 4 * 3600000).toISOString());
  const b = auto('thought', new Date(NOW + 4.2 * 3600000).toISOString());
  const hand = wrow({ publishAt: new Date(NOW + 4.4 * 3600000).toISOString() });
  const { api, env, deps } = makeEnv({ store: [a, b, hand] });
  await withServer(api, async call => {
    const p = (await call('POST', '/api/vii/plan', {})).json;
    assert.ok(p.moves.length >= 2);
    const orig = deps.schedUpdate; let n = 0;
    deps.schedUpdate = async (id, upd) => { if (upd.publishAt && ++n === 2) throw new Error('Notion 500'); return orig(id, upd); };
    const before = env.store.map(x => x.publishAt);
    const r = await call('POST', '/api/vii/plan-apply', applyBody(p));
    assert.strictEqual(r.status, 502);
    assert.match(r.json.error, /возвращено/);
    assert.deepStrictEqual(env.store.map(x => x.publishAt), before);
  });
});

test('D3 очередь отдаёт время создания записи отдельно от времени выхода', async () => {
  const row = wrow({ created: '2026-12-10T10:00:00.000Z', publishAt: new Date(NOW + 5 * 3600000).toISOString() });
  const { api } = makeEnv({ store: [row] });
  await withServer(api, async call => {
    const it = (await call('GET', '/api/vii/queue')).json.items[0];
    assert.strictEqual(it.created, '2026-12-10T10:00:00.000Z');
    assert.strictEqual(it.publishAt, row.publishAt);
  });
});

// ── Длинная публикация из нескольких частей: одна запись, продолжение с неотправленной части ──

const { PART_MARK } = require('../post-parts');
const multiText = ['Первая часть текста', 'Вторая часть текста', 'Третья часть текста'].join(`\n\n${PART_MARK}\n\n`);

test('части: одна запись очереди и одно время на всю публикацию, число частей в ответе', async () => {
  const { env, api } = makeEnv();
  const r = await schedule(api, body({ text: multiText }));
  assert.strictEqual(env.created, 1);
  assert.strictEqual(r.status, 'scheduled');
  assert.strictEqual(r.parts, 3);
  assert.strictEqual(r.partsSent, 0);
});

test('части: обрыв на середине, тот же ключ продолжает с неотправленной части и не создаёт вторую запись', async () => {
  const { env, deps, api } = makeEnv();
  let runs = 0;
  deps.runScheduledPost = async (row) => {
    runs++;
    const meta = JSON.parse(row.viiMeta);
    if (runs === 1) { row.status = 'failed'; row.error = 'Опубликовано частей: 1 из 3'; row.viiMeta = JSON.stringify({ ...meta, sent: [[501]], total: 3 }); return { status: 'failed', error: row.error }; }
    assert.deepStrictEqual(meta.sent, [[501]], 'продолжение видит прогресс прошлой попытки');
    row.status = 'published'; row.link = 'https://t.me/c/1/501'; row.viiMeta = JSON.stringify({ ...meta, sent: [[501], [502], [503]], total: 3 });
    return { status: 'published', link: row.link };
  };
  const api2 = createViiApi(deps);
  const first = await schedule(api2, body({ text: multiText, when: 'now' }));
  assert.strictEqual(first.status, 'failed');
  assert.strictEqual(first.partsSent, 1);
  assert.deepStrictEqual(first.messageIds, [501]);
  const again = await schedule(api2, body({ text: multiText, when: 'now' }));
  assert.strictEqual(again.status, 'published');
  assert.strictEqual(again.duplicate, true);
  assert.deepStrictEqual(again.messageIds, [501, 502, 503]);
  assert.strictEqual(again.partsSent, 3);
  assert.strictEqual(env.created, 1, 'запись одна');
  assert.strictEqual(runs, 2);
});

test('части: повтор любым способом (в очередь, на время) после обрыва тоже продолжает, а не дублирует', async () => {
  const { env, deps } = makeEnv();
  let runs = 0;
  deps.runScheduledPost = async (row) => {
    runs++;
    const meta = JSON.parse(row.viiMeta);
    if (runs === 1) { row.status = 'failed'; row.viiMeta = JSON.stringify({ ...meta, sent: [[7], [8]], total: 3 }); return { status: 'failed', error: 'x' }; }
    row.status = 'published'; row.viiMeta = JSON.stringify({ ...meta, sent: [[7], [8], [9]], total: 3 }); return { status: 'published', link: 'l' };
  };
  const api = createViiApi(deps);
  await schedule(api, body({ text: multiText, when: 'now' }));
  const again = await schedule(api, body({ text: multiText, when: 'auto' }));
  assert.strictEqual(again.status, 'published');
  assert.strictEqual(env.created, 1);
});

test('части: ручное «Опубликовать сейчас» продолжает оборванную запись, запись без прогресса остаётся недоступной', async () => {
  const { env, deps } = makeEnv();
  const api = createViiApi(deps);
  await schedule(api, body({ text: multiText }));
  const row = env.store[0];
  deps.runScheduledPost = async (r) => { r.status = 'published'; r.link = 'l'; return { status: 'published', link: 'l' }; };
  row.status = 'failed'; row.viiMeta = JSON.stringify({ ...JSON.parse(row.viiMeta), sent: [[1]], total: 3 });
  await withServer(api, async call => {
    const ok = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.status, 'published');
    row.status = 'failed'; row.viiMeta = JSON.stringify({ kind: 'news', h: 'x' });          // многочастная запись без записанного прогресса тоже продолжается
    const multi = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish' });
    assert.strictEqual(multi.status, 200);
    row.status = 'failed'; row.text = 'Один обычный пост'; row.viiMeta = JSON.stringify({ kind: 'news', h: 'x' });   // однокомпонентная запись без прогресса: как раньше, нельзя
    const no = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish' });
    assert.strictEqual(no.status, 409);
    row.text = multiText;
    row.status = 'failed'; row.viiMeta = JSON.stringify({ kind: 'news', h: 'x', sent: [[1]] });
    const cancel = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'cancel' });
    assert.strictEqual(cancel.status, 409, 'отменять частично вышедшую запись нельзя');
  });
});

test('части: результат отправки неизвестен: повтор и ручная публикация заблокированы до решения автора', async () => {
  const { env, deps } = makeEnv();
  const api = createViiApi(deps);
  await schedule(api, body({ text: multiText }));
  const row = env.store[0];
  let runs = 0;
  deps.runScheduledPost = async (r) => { runs++; r.status = 'published'; r.link = 'l'; return { status: 'published', link: 'l' }; };
  row.status = 'failed'; row.viiMeta = JSON.stringify({ ...JSON.parse(row.viiMeta), sent: [[1]], total: 3, pending: 1 });
  const same = await schedule(api, body({ text: multiText }));                       // тот же ключ: запись возвращается, но не продолжается
  assert.strictEqual(same.duplicate, true);
  assert.strictEqual(runs, 0, 'повторный запрос с тем же ключом ничего не отправил');
  assert.strictEqual(same.uncertainPart, 2);
  await withServer(api, async call => {
    const blocked = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish' });
    assert.strictEqual(blocked.status, 409);
    assert.strictEqual(runs, 0);
    const noId = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish', resolve: 'sent' });
    assert.strictEqual(noId.status, 400);
    const ok = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish', resolve: 'not_sent' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(runs, 1);
    assert.strictEqual(JSON.parse(row.viiMeta).pending, null);
    row.status = 'failed'; row.viiMeta = JSON.stringify({ sent: [[1]], total: 3, pending: 1 });
    const sent = await call('POST', '/api/vii/queue-action', { id: row.id, action: 'publish', resolve: 'sent', messageId: 555 });
    assert.strictEqual(sent.status, 200);
    assert.deepStrictEqual(JSON.parse(row.viiMeta).sent, [[1], [555]]);
  });
});

test('Threads: постановка из VII без дублей, чтение очереди, перенос и отмена', async () => {
  const { env, deps } = makeEnv();
  deps.threads = {
    configured: () => true, length: t => t.length, max: 500,
    create: async (text, iso, owner, extra) => {
      const row = { id: crypto.randomUUID(), text, publishAt: iso, status: 't_scheduled', owner, link: null, error: '', viiKey: extra['Ключ VII'].rich_text[0].text.content, _born: Date.now() };
      env.store.push(row); return row;
    },
  };
  // свой пост из мини-приложения (без ключа VII), чужой и телеграмный в список Threads не должны смешиваться
  env.store.push({ id: crypto.randomUUID(), text: 'из приложения', publishAt: new Date(NOW + 3600000).toISOString(), status: 't_scheduled', owner: 111 });
  env.store.push({ id: crypto.randomUUID(), text: 'чужой', publishAt: new Date(NOW + 3600000).toISOString(), status: 't_scheduled', owner: 222 });
  env.store.push({ id: crypto.randomUUID(), text: 'телеграм', publishAt: new Date(NOW + 3600000).toISOString(), status: 'scheduled', owner: 111 });
  const api = createViiApi(deps);
  await withServer(api, async call => {
    const b = { key: 'vii:threads:0000aaaa', text: 'Пост из VII', when: new Date(NOW + 7200000).toISOString() };
    const a = await call('POST', '/api/vii/threads-schedule', b);
    const again = await call('POST', '/api/vii/threads-schedule', b);
    assert.strictEqual(a.status, 200);
    assert.strictEqual(again.json.id, a.json.id);
    assert.strictEqual(again.json.duplicate, true);
    const list = (await call('GET', '/api/vii/threads')).json.items;
    assert.deepStrictEqual(list.map(i => [i.text, i.status, i.vii]).sort(), [['Пост из VII', 'scheduled', true], ['из приложения', 'scheduled', false]]);
    const later = new Date(NOW + 9000000).toISOString();
    assert.strictEqual((await call('POST', '/api/vii/threads-action', { id: a.json.id, action: 'reschedule', when: later })).status, 200);
    assert.strictEqual(env.store.find(r => r.id === a.json.id).publishAt, later);
    assert.strictEqual((await call('POST', '/api/vii/threads-action', { id: a.json.id, action: 'cancel' })).status, 200);
    assert.strictEqual((await call('POST', '/api/vii/threads-action', { id: a.json.id, action: 'cancel' })).status, 409);
    assert.strictEqual((await call('POST', '/api/vii/threads-schedule', { ...b, text: 'x'.repeat(501), key: 'vii:threads:0000bbbb' })).status, 400);
    assert.strictEqual((await call('GET', '/api/vii/threads', null, 'wrong')).status, 403);
  });
});
