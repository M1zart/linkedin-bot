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
  assert.deepStrictEqual(R.parseFeed({ ok: true, rev: 'a', rubrics: [] }), { items: [], rev: 'a', known: [] });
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


// ── Итерация 2: «Без рубрики», подтверждение переноса своих рубрик, сохранность маркеров ──
const ITEMS = () => R.BUILTIN.map(R.clean);
const OUR = { label: 'Этот удивительный мир iGaming', hashtag: '#этот_удивительный_мир_igaming', desc: 'истории' };
const KNOWN = [{ hashtags: ['#этот_удивительный_мир_igaming'], labels: ['этот удивительный мир igaming'] }];

test('перенос своих рубрик: подтверждается только хэштегом и лейблом одной рубрики VII', () => {
  assert.deepStrictEqual(R.pendingMigration([OUR], KNOWN), []);
  assert.deepStrictEqual(R.pendingMigration([OUR], []), [OUR]);                       // ленты нет или она старая: подтвердить нечем
  assert.deepStrictEqual(R.pendingMigration([OUR], undefined), [OUR]);
  // хэштег есть, лейбла нет (хэштег занят другой рубрикой): не считается перенесённой
  assert.deepStrictEqual(R.pendingMigration([{ label: 'Дубль', hashtag: '#из_практики' }], [{ hashtags: ['#из_практики'], labels: ['из практики'] }]).length, 1);
  // хэштег и лейбл у разных рубрик: тоже нет
  assert.strictEqual(R.pendingMigration([OUR], [{ hashtags: KNOWN[0].hashtags, labels: [] }, { hashtags: [], labels: KNOWN[0].labels }]).length, 1);
  // регистр, ё, эмодзи и пробелы не мешают
  assert.deepStrictEqual(R.pendingMigration([{ label: '🔥  Этот Удивительный мир iGaming', hashtag: 'Этот_удивительный_мир_iGaming' }], KNOWN), []);
  assert.strictEqual(R.pendingMigration([OUR, { label: 'Другая', hashtag: '#другая' }], KNOWN).length, 1);
});

test('функции переноса в клиенте повторяют rubrics.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const a = html.indexOf('function normLabel'), b = html.indexOf('function readOldRubrics');
  assert.ok(a > 0 && b > a);
  const client = new Function(html.slice(a, b) + '; return { normLabel, normTag, pendingMigration };')();
  const samples = ['🔥 СПОРНОЕ  МНЕНИЕ', 'Ёжик в тумане', 'Этот удивительный мир iGaming', '⚙️ МЕХАНИКА СПОРТСБУКА', '#Хэш_Тег', 'a_b c', ''];
  for (const x of samples) { assert.strictEqual(client.normLabel(x), R.normLabel(x), x); assert.strictEqual(client.normTag(x), R.normTag(x), x); }
  const cases = [[[OUR], KNOWN], [[OUR], []], [[OUR, { label: 'Другая', hashtag: '#другая' }], KNOWN], [[{ label: 'Дубль', hashtag: '#из_практики' }], [{ hashtags: ['#из_практики'], labels: ['из практики'] }]]];
  for (const [o, k] of cases) assert.deepStrictEqual(client.pendingMigration(o, k), R.pendingMigration(o, k));
});

test('маркеры VII доходят до клиента и сохраняются в последней копии; битые отбрасываются', async () => {
  const known = [{ id: 'a', hashtags: ['#А_ТЕСТ', ' #б '], labels: ['а тест'] }, { id: 'x', hashtags: [], labels: [] }, 'мусор', null];
  const { c, file, clock } = mk({ body: feed([rub('a', 'A ТЕСТ', '#а_тест')], { known }) });
  const g = await c.get();
  assert.deepStrictEqual(g.known, [{ hashtags: ['#а_тест', '#б'], labels: ['а тест'] }]);
  assert.deepStrictEqual(R.parseFeed({ ok: true, rubrics: [], known: 'нет' }).known, []);       // старая лента без поля
  const down = R.createCatalog({ url: 'http://vii/feed', token: 't', cacheFile: file, fetch: fakeFetch({ throw: 'down' }), now: () => clock.t });
  const g2 = await down.get();
  assert.strictEqual(g2.source, 'last_good'); assert.deepStrictEqual(g2.known, g.known);        // после рестарта и недоступности VII маркеры из файла
  assert.deepStrictEqual((await R.createCatalog({ url: '', token: '' }).get()).known, []);      // встроенный справочник подтвердить перенос не может
});

test('«Без рубрики»: добавленные моделью лейбл и хэштег рубрики снимаются, свои хэштеги автора остаются', () => {
  const items = ITEMS();
  const input = '**Заголовок**\n\nТекст про маржу. #моётег\n\n#из_практики';
  const bad = '⚙️ МЕХАНИКА СПОРТСБУКА\n\n**Заголовок**\n\nТекст про маржу. #моётег\n\n#механика_спортсбука\n\n\n// D.S. //';
  assert.strictEqual(R.stripAddedRubricMarks(bad, input, items), '**Заголовок**\n\nТекст про маржу. #моётег\n\n\n// D.S. //');
  const clean = '**Заголовок**\n\nТекст\n\n\n// D.S. //';
  assert.strictEqual(R.stripAddedRubricMarks(clean, 'Заголовок текст', items), clean);        // чистый ответ не меняется
  // хэштег рубрики, который автор сам поставил в тексте отдельной строкой, не трогается
  const own = 'Текст\n\n#инструменты';
  assert.strictEqual(R.stripAddedRubricMarks(own + '\n\n\n// D.S. //', own, items), own + '\n\n\n// D.S. //');
  // лейбл в первой строке снимается и в жирном виде
  assert.strictEqual(R.stripAddedRubricMarks('**🧰 ИНСТРУМЕНТЫ**\n\nТекст\n\n\n// D.S. //', 'Текст', items), 'Текст\n\n\n// D.S. //');
});

test('«Без рубрики» для уже оформленного текста: старый лейбл, хэштег рубрики и подпись снимаются до модели', () => {
  const items = ITEMS();
  const formatted = '⚙️ МЕХАНИКА СПОРТСБУКА\n\n**Заголовок**\n\nТекст #моётег\n\n#механика_спортсбука\n\n\n// D.S. //';
  assert.strictEqual(R.stripFormattedMarks(formatted, items), '**Заголовок**\n\nТекст #моётег');
  assert.strictEqual(R.stripFormattedMarks('Обычный текст', items), 'Обычный текст');
  assert.strictEqual(R.stripFormattedMarks('⚙️ МЕХАНИКА СПОРТСБУКА\n\n#механика_спортсбука', items), '⚙️ МЕХАНИКА СПОРТСБУКА\n\n#механика_спортсбука'.trim());   // пустой остаток: исходный текст не теряется
});

test('определение рубрики по первой строке оформленного текста', () => {
  const items = ITEMS();
  assert.strictEqual(R.detectRubricId('🧰 ИНСТРУМЕНТЫ\n\nТекст', items), 'instrumenty');
  assert.strictEqual(R.detectRubricId('**🧰 ИНСТРУМЕНТЫ**\n\nТекст', items), 'instrumenty');
  assert.strictEqual(R.detectRubricId('Просто текст', items), null);
  assert.strictEqual(R.detectRubricId('', items), null);
});

test('сквозной: «Без рубрики» не трогает справочник и не включает резервный, ручной и автоматический режимы помечены', async () => {
  const vii = { body: feed([rub('a', '🔥 А ТЕСТ', '#а_тест')], { known: [{ id: 'a', hashtags: ['#а_тест'], labels: ['а тест'] }] }) };
  const viiSrv = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(vii.body)); });
  const prompts = [], inputs = [];
  const capSrv = await listen(async (req, res) => { const b = JSON.parse(await readBody(req)); prompts.push(b.system); inputs.push(b.messages[0].content); res.writeHead(200); res.end('{}'); });
  const port = 39000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'mock-anthropic-preload.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: 'x', VII_RUBRICS_URL: `http://127.0.0.1:${viiSrv.address().port}/f`, VII_RUBRICS_TOKEN: 's',
      VII_RUBRICS_CACHE_FILE: path.join(os.tmpdir(), 'e2e-none-' + port + '.json'), MOCK_CAPTURE_URL: `http://127.0.0.1:${capSrv.address().port}/`, TELEGRAM_BOT_TOKEN: H.BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS: H.USER_ID, NOTION_API_KEY: '' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const post = (body) => fetch(base + '/api/rubric-format', { method: 'POST', headers: { 'X-Telegram-Init-Data': H.signInitData() }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(base + '/api/rubrics'); break; } catch (e) { await sleep(150); } }
    const list = await (await fetch(base + '/api/rubrics')).json();
    assert.deepStrictEqual(list.known, [{ hashtags: ['#а_тест'], labels: ['а тест'] }]);

    let r = await post({ postText: 'Текст поста', rubricId: 'none' });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.deepStrictEqual([j.rubricMode, j.rubricId], ['none', null]);
    const p = prompts.pop();
    assert.match(p, /БЕЗ РУБРИКИ/); assert.doesNotMatch(p, /А ТЕСТ/); assert.doesNotMatch(p, /ШАГ 1/); assert.doesNotMatch(p, /Хэштег рубрики из таблицы/);
    assert.match(p, /\/\/ D\.S\. \/\//);                                                // подпись остаётся

    // текст, оформленный раньше с рубрикой: в модель уходит без старого лейбла и хэштега рубрики
    r = await post({ postText: '🔥 А ТЕСТ\n\n**Заг**\n\nТекст\n\n#а_тест\n\n\n// D.S. //', rubricId: 'none' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(inputs.pop(), '**Заг**\n\nТекст');
    const j2 = await r.json();
    assert.doesNotMatch(j2.text, /А ТЕСТ|#а_тест/);

    r = await post({ postText: 'Текст', rubricId: 'a' });
    assert.deepStrictEqual([(await r.json()).rubricMode, 0], ['manual', 0]);
    r = await post({ postText: '🔥 А ТЕСТ\n\nТекст', rubricId: 'auto' });
    const ja = await r.json();
    assert.deepStrictEqual([ja.rubricMode, ja.rubricId], ['auto', 'a']);                      // автоопределение сообщает, что поставила модель
  } finally { child.kill(); viiSrv.close(); capSrv.close(); }
});

test('сквозной: пустой справочник VII допускает оформление «Без рубрики»', async () => {
  const viiSrv = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(feed([]))); });
  const capSrv = await listen(async (req, res) => { res.writeHead(200); res.end('{}'); });
  const port = 39000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'mock-anthropic-preload.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: 'x', VII_RUBRICS_URL: `http://127.0.0.1:${viiSrv.address().port}/f`, VII_RUBRICS_TOKEN: 's',
      VII_RUBRICS_CACHE_FILE: path.join(os.tmpdir(), 'e2e-none2-' + port + '.json'), MOCK_CAPTURE_URL: `http://127.0.0.1:${capSrv.address().port}/`, TELEGRAM_BOT_TOKEN: H.BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS: H.USER_ID, NOTION_API_KEY: '' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const post = (rubricId) => fetch(base + '/api/rubric-format', { method: 'POST', headers: { 'X-Telegram-Init-Data': H.signInitData() }, body: JSON.stringify({ postText: 'Текст', rubricId }) });
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(base + '/api/rubrics'); break; } catch (e) { await sleep(150); } }
    assert.strictEqual((await post('none')).status, 200);       // справочник пуст, а оформление без рубрики работает
    assert.strictEqual((await post('auto')).status, 409);       // автоопределять нечего, встроенный список не подставляется
    assert.strictEqual((await post('instrumenty')).status, 409);
  } finally { child.kill(); viiSrv.close(); capSrv.close(); }
});

test('контракт: реальный ответ ленты VII (test/vii_feed_sample.json) разбирается без потерь', () => {
  // Файл получен из feed.build() VII: 13 рубрик Post Bot, одна на паузе (ушла из ленты, но осталась в known) и перенесённая рубрика автора.
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'vii_feed_sample.json'), 'utf8'));
  const p = R.parseFeed(sample);
  assert.ok(p, 'лента принята');
  assert.strictEqual(p.items.length, sample.rubrics.length); assert.strictEqual(p.items.length, 13);              // 12 из 13 исходных (одна на паузе) и рубрика автора
  assert.ok(p.items.some(r => r.label === 'Этот удивительный мир iGaming'));
  assert.ok(!p.items.some(r => r.id === 'zapusk-i-geo'));
  assert.strictEqual(p.known.length, 14);
  // рубрика на паузе всё ещё считается перенесённой, а чужой хэштег с чужим лейблом нет
  assert.deepStrictEqual(R.pendingMigration([{ label: '🌍 ЗАПУСК И GEO', hashtag: '#запуск_geo' }, OUR], p.known), []);
  assert.strictEqual(R.pendingMigration([{ label: 'Дубль', hashtag: '#из_практики' }], p.known).length, 1);
  // автоопределение берёт только действующие рубрики без прямой речи
  assert.ok(!R.buildTable(p.items).includes('ЗАПУСК И GEO')); assert.ok(R.buildTable(p.items).includes('Этот удивительный мир iGaming'));
});
