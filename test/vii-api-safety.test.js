'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createViiApi } = require('../vii-api');

const baseDeps = over => ({
  secret: 's', env: {}, now: () => Date.parse('2026-12-10T15:00:00Z'),
  safeEqual: (a, b) => a === b, scheduleConfigured: () => true, scheduleDsId: 'ds', statusIs: s => ({ s }),
  schedQuery: async () => [], schedCreate: async (t, i, o, a, im, extra) => ({ id: 'a'.repeat(32), text: t, publishAt: i, status: 'scheduled', owner: 1, viiKey: extra['Ключ VII'].rich_text[0].text.content, viiMeta: extra['Данные VII'].rich_text[0].text.content }),
  schedGet: async () => { throw new Error('x'); }, schedUpdate: async () => {}, runScheduledPost: async () => ({ status: 'published' }), schedInFlight: new Set(),
  assertPostText: () => 1, httpError: (s, m) => Object.assign(new Error(m), { httpStatus: s }), formatWarsaw: x => x, ownerId: () => 1,
  ...over,
});
const fakeRes = () => { const r = { status: null, body: '', writeHead(s) { r.status = s; }, end(b) { r.body = b; } }; return r; };

test('свойства Notion: создаются один раз, повторный запуск и параллельные постановки безопасны', async () => {
  const patches = [];
  const api = createViiApi(baseDeps({ notionReq: async (m, p, b) => { patches.push({ m, p, b }); return {}; } }));
  const s = (k, t) => new Promise((ok, no) => {
    const req = new (require('events'))(); req.url = '/api/vii/schedule'; req.method = 'POST'; req.headers = { authorization: 'Bearer s' };
    const res = { writeHead() {}, end(b) { const j = JSON.parse(b); j.ok ? ok(j) : no(new Error(j.error)); } };
    api.route(req, res); req.emit('data', JSON.stringify({ key: k, text: t, when: 'auto' })); req.emit('end');
  });
  await Promise.all([s('vii:draft:1:aaaa', 'раз'), s('vii:draft:2:bbbb', 'два'), s('vii:draft:3:cccc', 'три')]);
  assert.strictEqual(patches.length, 1, 'PATCH схемы один раз');
  assert.deepStrictEqual(Object.keys(patches[0].b.properties), ['Ключ VII', 'Данные VII']);
  for (const v of Object.values(patches[0].b.properties)) assert.deepStrictEqual(v, { rich_text: {} }); // только тип, без переименования и удаления
});

test('свойства Notion: нет прав на изменение схемы, постановка отклонена без создания записи, следующая попытка проверяет снова', async () => {
  let fail = true, patches = 0, created = 0;
  const api = createViiApi(baseDeps({
    notionReq: async () => { patches++; if (fail) throw Object.assign(new Error('restricted_resource'), { httpStatus: 403 }); return {}; },
    schedCreate: async (t, i, o, a, im, extra) => { if (fail) throw new Error('не должно вызываться при отказе схемы'); created++; return { id: 'a'.repeat(32), text: t, publishAt: i, status: 'scheduled', owner: 1, viiKey: extra['Ключ VII'].rich_text[0].text.content, viiMeta: extra['Данные VII'].rich_text[0].text.content }; },
  }));
  const call = body => new Promise(ok => {
    const req = new (require('events'))(); req.url = '/api/vii/schedule'; req.method = 'POST'; req.headers = { authorization: 'Bearer s' };
    const res = { writeHead(s) { res.s = s; }, end(b) { ok({ status: res.s, json: JSON.parse(b) }); } };
    api.route(req, res); req.emit('data', JSON.stringify(body)); req.emit('end');
  });
  const r1 = await call({ key: 'vii:draft:1:aaaa', text: 'т' });
  assert.ok(r1.status >= 400 && created === 0);
  assert.strictEqual(r1.json.ok, false);
  fail = false;
  const r2 = await call({ key: 'vii:draft:1:aaaa', text: 'т' });
  assert.strictEqual(r2.status, 200);
  assert.strictEqual(patches, 2);
  assert.strictEqual(created, 1);
});

test('секрет не задан или неверный: интеграция VII закрыта, остальные адреса Post Bot маршрутом не затрагиваются', () => {
  for (const secret of ['', undefined, 'неверный']) {
    const api = createViiApi(baseDeps({ secret }));
    for (const url of ['/api/schedule', '/api/publish', '/api/generate', '/', '/api/voice-api/x', '/api/telegram-webhook', '/api/threads-posts']) {
      const res = fakeRes();
      assert.strictEqual(api.route({ url, method: 'POST', headers: {} }, res), false, url);   // не обработано: сервер идёт дальше по своим маршрутам
      assert.strictEqual(res.status, null);
    }
    const res = fakeRes();
    assert.strictEqual(api.route({ url: '/api/vii/queue', method: 'GET', headers: { authorization: 'Bearer s' } }, res), true);
    assert.strictEqual(res.status, 403);
  }
});

test('ошибка внутри интеграции не выходит наружу и не роняет процесс', async () => {
  const api = createViiApi(baseDeps({ schedQuery: async () => { throw new Error('Notion лёг'); } }));
  const req = new (require('events'))(); req.url = '/api/vii/queue'; req.method = 'GET'; req.headers = { authorization: 'Bearer s' };
  const res = await new Promise(ok => { const r = { writeHead(s) { r.s = s; }, end(b) { ok({ s: r.s, b }); } }; api.route(req, r); req.emit('end'); });
  assert.strictEqual(res.s, 500);
});

test('схема без «Ключ VII»: свойства создаются до поиска по ключу, первая постановка проходит, повтор не дублирует', async () => {
  let patched = false, created = 0;
  const store = [];
  const api = createViiApi(baseDeps({
    notionReq: async (m, p, b) => { if (m === 'PATCH' && b && b.properties && b.properties['Ключ VII']) patched = true; return {}; },
    // Как настоящий Notion: фильтр по несуществующему свойству даёт 400
    schedQuery: async f => {
      const uses = JSON.stringify(f).includes('Ключ VII');
      if (uses && !patched) throw new Error('Notion 400: Could not find property with name or id: Ключ VII');
      if (f && f.property === 'Ключ VII') return store.filter(r => r.viiKey === f.rich_text.equals);
      return [];
    },
    schedGet: async id => store.find(r => r.id === id),
    schedCreate: async (t, i, o, a, im, extra) => { created++; const row = { id: String(created).repeat(32).slice(0, 32), text: t, publishAt: i, status: 'scheduled', owner: 1, viiKey: extra['Ключ VII'].rich_text[0].text.content, viiMeta: extra['Данные VII'].rich_text[0].text.content }; store.push(row); return row; },
  }));
  const call = body => new Promise(ok => {
    const req = new (require('events'))(); req.url = '/api/vii/schedule'; req.method = 'POST'; req.headers = { authorization: 'Bearer s' };
    const res = { writeHead(s) { res.s = s; }, end(b) { ok({ status: res.s, json: JSON.parse(b) }); } };
    api.route(req, res); req.emit('data', JSON.stringify(body)); req.emit('end');
  });
  const r1 = await call({ key: 'vii:news:1:aaaa', text: 'новость', kind: 'news' });
  assert.strictEqual(r1.status, 200, JSON.stringify(r1.json));
  assert.strictEqual(r1.json.duplicate, false);
  assert.strictEqual(created, 1);
  const r2 = await call({ key: 'vii:news:1:aaaa', text: 'новость', kind: 'news' });
  assert.strictEqual(r2.status, 200);
  assert.strictEqual(r2.json.duplicate, true);
  assert.strictEqual(created, 1, 'повторная постановка не создаёт вторую запись');
});
