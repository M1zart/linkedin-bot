'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const R = require('../rubrics');
const H = require('./helpers');

// Исходная таблица шага 1 и список выбора до интеграции (server.js и index.html, коммит 0141136).
const ORIGINAL_TABLE = [
  ['Разбор механики', '⚙️ МЕХАНИКА СПОРТСБУКА', '#механика_спортсбука'],
  ['Провайдеры и контракты', '🤝 ПРОВАЙДЕРЫ И КОНТРАКТЫ', '#провайдеры_контракты'],
  ['Trading, risk, margin', '📊 ТРЕЙДИНГ И МАРЖА', '#трейдинг_маржа'],
  ['Запуск и GEO', '🌍 ЗАПУСК И GEO', '#запуск_geo'],
  ['Casino cross-sell', '🎰 КАЗИНО И СПОРТСБУК', '#казино_спортсбук'],
  ['CRM, бонусы, retention', '🎯 CRM И RETENTION', '#crm_retention'],
  ['KPI и метрики', '📈 МЕТРИКИ И P&L', '#метрики_pnl'],
  ['Разбор чужих фич и релизов', '🔍 РАЗБОР РЕЛИЗОВ', '#разбор_релизов'],
  ['Комментарий новости', '🗞 НОВОСТИ ИЗНУТРИ', '#новости_изнутри'],
  ['Личные наблюдения и кейсы', '🧩 ИЗ ПРАКТИКИ', '#из_практики'],
  ['AI и автоматизация', '🤖 AI В ОПЕРАЦИЯХ', '#ai_операции'],
  ['Инструменты и артефакты', '🧰 ИНСТРУМЕНТЫ', '#инструменты'],
];
const ORIGINAL_VOICE = ['🎙 100 ГОЛОСОВ iGAMING', '#100_голосов'];

const items = () => R.BUILTIN.map(R.clean);

test('встроенный снимок совпадает с прежней таблицей и списком выбора', () => {
  const auto = items().filter(r => !r.verbatim);
  assert.deepStrictEqual(auto.map(r => [r.description, r.label, r.hashtag]), ORIGINAL_TABLE);
  const voice = items().filter(r => r.verbatim);
  assert.deepStrictEqual(voice.map(r => [r.label, r.hashtag]), [ORIGINAL_VOICE]);
  assert.strictEqual(R.buildTable(items()).split('\n').length, 12);
  assert.match(R.buildHints(items()), /Трейдинг и маржа/);
});

test('разбор ответа VII: пустой валидный список остаётся пустым, сломанный отвергается', () => {
  assert.deepStrictEqual(R.parseFeed({ ok: true, rev: 'a', rubrics: [] }), { items: [], rev: 'a' });
  assert.strictEqual(R.parseFeed({ ok: true, rubrics: [{ id: '', label: '', hashtag: '' }] }), null);
  assert.strictEqual(R.parseFeed({ rubrics: [] }), null);
  assert.strictEqual(R.parseFeed(null), null);
  assert.strictEqual(R.parseFeed({ ok: true, rubrics: 'x' }), null);
  const p = R.parseFeed({ ok: true, rev: 'r', rubrics: [{ id: 'a', label: ' 🔥  ТЕСТ ', hashtag: 'Тест!', description: 'о чём' }, { id: 'a', label: 'дубль', hashtag: '#дубль' }, { id: 'b' }] });
  assert.deepStrictEqual(p.items.map(r => [r.id, r.label, r.hashtag]), [['a', '🔥 ТЕСТ', '#Тест']]);
});

function feed(rubrics, extra = {}) { return { ok: true, rev: 'r' + rubrics.length, rubrics, ...extra }; }
const rub = (id, label, tag) => ({ id, label, hashtag: tag, description: id, verbatim: false, hint: null });

function fakeFetch(state) {
  const f = async () => {
    f.calls++;
    if (state.throw) throw new Error(state.throw);
    return { ok: state.status === undefined, status: state.status || 200, json: async () => state.body };
  };
  f.calls = 0;
  return f;
}

function mk(state, extra = {}) {
  const file = path.join(os.tmpdir(), 'rub-test-' + Math.random().toString(36).slice(2) + '.json');
  const clock = { t: 1_000_000 };
  const f = fakeFetch(state);
  const c = R.createCatalog({ url: 'http://vii/feed', token: 't', cacheFile: file, fetch: f, now: () => clock.t, ...extra });
  return { c, f, clock, file };
}

test('без адреса и токена: встроенный снимок, VII не опрашивается', async () => {
  const f = fakeFetch({ body: feed([]) });
  const c = R.createCatalog({ url: '', token: '', fetch: f });
  const g = await c.get();
  assert.strictEqual(g.source, 'builtin'); assert.strictEqual(g.items.length, 13); assert.strictEqual(f.calls, 0);
});

test('кэш 5 минут, затем обновление, изменения доходят', async () => {
  const state = { body: feed([rub('a', 'A ТЕСТ', '#а_тест')]) };
  const { c, f, clock } = mk(state);
  assert.strictEqual((await c.get()).source, 'vii'); await c.get();
  assert.strictEqual(f.calls, 1);
  clock.t += 4 * 60 * 1000; await c.get(); assert.strictEqual(f.calls, 1);
  state.body = feed([rub('a', 'A ПЕРЕИМЕНОВАНА', '#а_тест'), rub('b', 'Б ТЕСТ', '#б_тест')]);
  clock.t += 2 * 60 * 1000;
  const g = await c.get();
  assert.strictEqual(f.calls, 2); assert.deepStrictEqual(g.items.map(r => r.label), ['A ПЕРЕИМЕНОВАНА', 'Б ТЕСТ']);
});

test('пустой успешный ответ VII не включает резервный справочник', async () => {
  const { c } = mk({ body: feed([]) });
  const g = await c.get();
  assert.strictEqual(g.source, 'vii'); assert.deepStrictEqual(g.items, []); assert.strictEqual(g.stale, false);
});

test('VII недоступна: последняя копия из памяти, затем из файла, затем встроенный снимок', async () => {
  const state = { body: feed([rub('a', 'A ТЕСТ', '#а_тест')]) };
  const { c, clock, file } = mk(state);
  await c.get();
  for (const bad of [{ throw: 'ECONNREFUSED' }, { status: 500, body: {} }, { status: 401, body: {} }, { body: { nonsense: 1 } }, { throw: 'timeout' }]) {
    Object.keys(state).forEach(k => delete state[k]); Object.assign(state, bad);
    clock.t += 6 * 60 * 1000;
    const g = await c.get();
    assert.strictEqual(g.source, 'last_good', JSON.stringify(bad)); assert.strictEqual(g.stale, true); assert.deepStrictEqual(g.items.map(r => r.id), ['a']);
  }
  // новый процесс: памяти нет, файл есть
  const f2 = fakeFetch({ throw: 'down' });
  const c2 = R.createCatalog({ url: 'http://vii/feed', token: 't', cacheFile: file, fetch: f2 });
  const g2 = await c2.get();
  assert.strictEqual(g2.source, 'last_good'); assert.deepStrictEqual(g2.items.map(r => r.id), ['a']);
  // ни памяти, ни файла
  const c3 = R.createCatalog({ url: 'http://vii/feed', token: 't', cacheFile: file + '.none', fetch: fakeFetch({ throw: 'down' }) });
  const g3 = await c3.get();
  assert.strictEqual(g3.source, 'builtin'); assert.strictEqual(g3.items.length, 13);
});

test('после сбоя повтор не раньше чем через 30 секунд, запросы не копятся', async () => {
  const { c, f, clock } = mk({ throw: 'down' });
  await Promise.all([c.get(), c.get(), c.get()]);
  assert.strictEqual(f.calls, 1);
  clock.t += 10_000; await c.get(); assert.strictEqual(f.calls, 1);
  clock.t += 25_000; await c.get(); assert.strictEqual(f.calls, 2);
});

test('архивированная рубрика исчезает, пустой список после этого остаётся пустым, а не встроенным', async () => {
  const state = { body: feed([rub('a', 'A ТЕСТ', '#а_тест')]) };
  const { c, clock } = mk(state);
  await c.get();
  state.body = feed([]);
  clock.t += 6 * 60 * 1000;
  const g = await c.get();
  assert.strictEqual(g.source, 'vii'); assert.deepStrictEqual(g.items, []);
});

// ── Сквозной тест: настоящий server.js, имитация VII и имитация API модели ──
function listen(handler) { return new Promise(res => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => res(s)); }); }
const readBody = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('сквозной: список из VII, оформление, архивная рубрика, недоступность VII, прямая речь', async () => {
  const vii = { mode: 'ok', body: feed([rub('a', '🔥 А ТЕСТ', '#а_тест'), { id: 'v', label: '🎙 ГОЛОС', hashtag: '#голос', description: 'речь', verbatim: true }]), hits: 0 };
  const viiSrv = await listen((req, res) => {
    vii.hits++;
    if (req.headers.authorization !== 'Bearer secret') { res.writeHead(401); res.end('{}'); return; }
    if (vii.mode === 'down') { res.writeHead(500); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(vii.body));
  });
  const prompts = [];
  const capSrv = await listen(async (req, res) => { prompts.push(JSON.parse(await readBody(req)).system); res.writeHead(200); res.end('{}'); });
  const port = 39000 + Math.floor(Math.random() * 900);
  const cache = path.join(os.tmpdir(), 'e2e-' + port + '.json');
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'mock-anthropic-preload.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: 'x', VII_RUBRICS_URL: `http://127.0.0.1:${viiSrv.address().port}/feed/rubrics`, VII_RUBRICS_TOKEN: 'secret',
      VII_RUBRICS_CACHE_FILE: cache, MOCK_CAPTURE_URL: `http://127.0.0.1:${capSrv.address().port}/`, TELEGRAM_BOT_TOKEN: H.BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS: H.USER_ID, NOTION_API_KEY: '' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const post = (body) => fetch(base + '/api/rubric-format', { method: 'POST', headers: { 'X-Telegram-Init-Data': H.signInitData() }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(base + '/api/rubrics'); break; } catch (e) { await sleep(150); } }
    const list = await (await fetch(base + '/api/rubrics')).json();
    assert.deepStrictEqual(list.rubrics.map(r => r.id), ['a', 'v']); assert.strictEqual(list.source, 'vii');

    let r = await post({ postText: 'Текст поста', rubricId: 'auto' });
    assert.strictEqual(r.status, 200);
    const p1 = prompts.pop();
    assert.match(p1, /1 a — 🔥 А ТЕСТ — #а_тест/); assert.doesNotMatch(p1, /МЕХАНИКА СПОРТСБУКА/); assert.doesNotMatch(p1, /ГОЛОС — #голос/);

    r = await post({ postText: 'Текст поста', rubricId: 'a' });
    assert.strictEqual(r.status, 200); assert.match(prompts.pop(), /визуальный лейбл "🔥 А ТЕСТ", хэштег "#а_тест"/);

    r = await post({ postText: 'Слова героя', rubricId: 'v' });
    assert.strictEqual(r.status, 200);
    const vp = prompts.pop();
    assert.match(vp, /СТРОГИЙ РЕЖИМ/); assert.match(vp, /визуальный лейбл "🎙 ГОЛОС", хэштег "#голос"/);

    r = await post({ postText: 'Текст', rubricId: 'missing' });
    assert.strictEqual(r.status, 409);

    // VII отвечает ошибкой: бот живёт на последней копии
    vii.mode = 'down';
    await sleep(200);
    const g = await (await fetch(base + '/api/rubrics')).json();
    assert.strictEqual(g.rubrics.length, 2);
    r = await post({ postText: 'Текст', rubricId: 'a' });
    assert.strictEqual(r.status, 200);

    // Публикация без рубрики и без оформления не зависит от справочника: проверяем, что сервер отвечает и без VII
    assert.strictEqual((await fetch(base + '/api/publish-diag')).status, 200);
  } finally {
    child.kill(); viiSrv.close(); capSrv.close(); try { fs.unlinkSync(cache); } catch (e) {}
  }
});

test('сквозной: пустой справочник VII не включает встроенный, автоопределение отклоняется понятной ошибкой', async () => {
  const viiSrv = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(feed([]))); });
  const capSrv = await listen(async (req, res) => { res.writeHead(200); res.end('{}'); });
  const port = 39000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'mock-anthropic-preload.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: 'x', VII_RUBRICS_URL: `http://127.0.0.1:${viiSrv.address().port}/f`, VII_RUBRICS_TOKEN: 's',
      VII_RUBRICS_CACHE_FILE: path.join(os.tmpdir(), 'e2e-empty-' + port + '.json'), MOCK_CAPTURE_URL: `http://127.0.0.1:${capSrv.address().port}/`, TELEGRAM_BOT_TOKEN: H.BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS: H.USER_ID, NOTION_API_KEY: '' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(base + '/api/rubrics'); break; } catch (e) { await sleep(150); } }
    const list = await (await fetch(base + '/api/rubrics')).json();
    assert.deepStrictEqual(list.rubrics, []); assert.strictEqual(list.source, 'vii');
    const r = await fetch(base + '/api/rubric-format', { method: 'POST', headers: { 'X-Telegram-Init-Data': H.signInitData() }, body: JSON.stringify({ postText: 'Текст', rubricId: 'auto' }) });
    assert.strictEqual(r.status, 409);
  } finally { child.kill(); viiSrv.close(); capSrv.close(); }
});
