'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const S = require('../security');
const H = require('./helpers');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Модуль: фильтр кейсов, счётчик, проверка перед маршрутом ──

const page = (title, text, conf, extra = {}) => ({
  properties: {
    Title: { title: [{ plain_text: title }] },
    'Full Answers': { rich_text: [{ plain_text: text }] },
    ...(conf === undefined ? {} : { Confidentiality: conf === null ? { select: null } : { select: { name: conf } } }),
  },
  ...extra,
});

test('кейсы: в образцы идут только «Можно называть компанию», остальное исключается', () => {
  const r = S.filterCases([
    page('a', 'ok', 'Можно называть компанию'),
    page('b', 'anon', 'Только обезличенно'),
    page('c', 'secret', 'Не публиковать'),
    page('d', 'нет пометки', undefined),
    page('e', 'пустая пометка', null),
    page('f', 'неизвестное значение', 'Можно всё'),
    page('g', 'в корзине', 'Можно называть компанию', { in_trash: true }),
    page('h', 'в архиве', 'Можно называть компанию', { archived: true }),
    page('i', 'пробелы и регистр', '  можно  называть   КОМПАНИЮ '),
    null, undefined, {},
  ]);
  assert.deepStrictEqual(r.allowed.map(p => p.properties.Title.title[0].plain_text), ['a', 'i']);
  assert.strictEqual(r.excluded, 10);
  assert.deepStrictEqual(S.filterCases(undefined), { allowed: [], excluded: 0 });
  assert.deepStrictEqual(S.filterCases('x'), { allowed: [], excluded: 0 });
});

test('кейсы: значение поля типа status и множественного выбора читается так же, строго', () => {
  assert.strictEqual(S.isOpenCase({ properties: { Confidentiality: { status: { name: 'Можно называть компанию' } } } }), true);
  assert.strictEqual(S.isOpenCase({ properties: { Confidentiality: { multi_select: [{ name: 'Можно называть компанию' }] } } }), true);
  assert.strictEqual(S.isOpenCase({ properties: { Confidentiality: { multi_select: [{ name: 'Можно называть компанию' }, { name: 'Не публиковать' }] } } }), false);
  assert.strictEqual(S.isOpenCase({ properties: { Confidentiality: { rich_text: [{ plain_text: 'Можно называть компанию' }] } } }), false);
});

test('счётчик: лимит на пользователя и вид запроса за скользящий час', () => {
  let t = 1000;
  const lim = S.createRateLimiter({ limits: { ai: 2, write: 1 }, windowMs: 1000, now: () => t });
  assert.ok(lim.take('1', 'ai').ok); assert.ok(lim.take('1', 'ai').ok);
  const blocked = lim.take('1', 'ai');
  assert.strictEqual(blocked.ok, false); assert.ok(blocked.retryAfterSec >= 1); assert.strictEqual(blocked.max, 2);
  assert.ok(lim.take('2', 'ai').ok, 'другой пользователь не затронут');
  assert.ok(lim.take('1', 'write').ok, 'другой вид запроса не затронут');
  assert.strictEqual(lim.take('1', 'write').ok, false);
  t += 1001;
  assert.ok(lim.take('1', 'ai').ok, 'окно истекло');
  assert.deepStrictEqual(S.defaultLimits({}), { ai: 60, write: 20 });
  assert.deepStrictEqual(S.defaultLimits({ AI_RATE_LIMIT_PER_HOUR: '5' }), { ai: 5, write: 20 });
  assert.deepStrictEqual(S.defaultLimits({ AI_RATE_LIMIT_PER_HOUR: 'abc' }), { ai: 60, write: 20 });
});

test('список защищённых маршрутов: все AI-маршруты и запись в Notion', () => {
  assert.deepStrictEqual(Object.keys(S.GUARDED_POST).sort(), ['/api/comments', '/api/cover-image', '/api/cover-plan', '/api/format-post', '/api/generate', '/api/rubric-format', '/api/save-draft']);
  assert.strictEqual(S.GUARDED_POST['/api/save-draft'], 'write');
});

// ── Сквозные проверки на живом сервере: подписанные и неподписанные запросы ──

const listen = (handler) => new Promise(res => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => res(s)); });
const readBody = req => new Promise(res => { let b = ''; req.on('data', c => b += c); req.on('end', () => res(b)); });

const CASES = {
  results: [
    page('Открытый', 'ALLOWED_CASE_TEXT', 'Можно называть компанию'),
    page('Обезличенный', 'ANON_ONLY_CASE_TEXT', 'Только обезличенно'),
    page('Закрытый', 'SECRET_NDA_CASE_TEXT', 'Не публиковать'),
    page('Без пометки', 'NO_LABEL_CASE_TEXT', undefined),
    page('Пустая пометка', 'EMPTY_LABEL_CASE_TEXT', null),
  ],
};

async function startServer(extraEnv = {}) {
  const prompts = []; const pages = [];
  const capSrv = await listen(async (req, res) => {
    const body = await readBody(req);
    if (req.url === '/notion-page') pages.push(JSON.parse(body)); else prompts.push(JSON.parse(body).system || '');
    res.writeHead(200); res.end('{}');
  });
  const port = 39000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'mock-anthropic-preload.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: 'x', MOCK_CAPTURE_URL: `http://127.0.0.1:${capSrv.address().port}/`,
      TELEGRAM_BOT_TOKEN: H.BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS: `${H.USER_ID},222`, NOTION_API_KEY: 'notion-test', GEMINI_API_KEY: '',
      MOCK_NOTION_QUERY: JSON.stringify(CASES), VII_RUBRICS_URL: '', VII_RUBRICS_TOKEN: '', ...extraEnv },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { await fetch(base + '/api/rubrics'); break; } catch (e) { await sleep(150); } }
  const stop = () => { child.kill(); capSrv.close(); };
  return { base, prompts, pages, stop };
}

const ROUTES = [
  ['/api/generate', { prompt: 'тема', tone: 'Экспертный', mode: 'topic' }],
  ['/api/format-post', { postText: 'Текст поста', platform: 'linkedin' }],
  ['/api/comments', { postText: 'Чужой пост', threadText: '' }],
  ['/api/rubric-format', { postText: 'Текст', rubricId: 'auto' }],
  ['/api/cover-plan', { postText: 'Текст' }],
  ['/api/cover-image', { artPrompt: 'арт', count: 1 }],
  ['/api/save-draft', { postText: 'Черновик', topic: 'Тема' }],
];
const call = (base, url, body, initData) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(initData === undefined ? {} : { 'X-Telegram-Init-Data': initData }) }, body: JSON.stringify(body) });

test('без авторизации все 7 маршрутов отвечают отказом, модель и Notion не вызываются', async () => {
  const srv = await startServer();
  try {
    const bad = [
      ['без заголовка', undefined],
      ['пустой заголовок', ''],
      ['мусор вместо данных', 'abc'],
      ['подпись чужого бота', H.signInitData({ token: '999:OTHER' })],
      ['просроченные данные', H.signInitData({ authDate: Math.floor(Date.now() / 1000) - 90000 })],
      ['пользователь вне списка', H.signInitData({ userId: '333' })],
    ];
    for (const [url, body] of ROUTES) {
      for (const [name, init] of bad) {
        const r = await call(srv.base, url, body, init);
        assert.strictEqual(r.status, 403, `${url}: ${name}`);
        assert.ok((await r.json()).error);
      }
    }
    assert.strictEqual(srv.prompts.length, 0, 'ни одного запроса к модели');
    assert.strictEqual(srv.pages.length, 0, 'ни одной записи в Notion');
  } finally { srv.stop(); }
});

test('без токена бота в настройках маршруты закрыты (503), а не открыты', async () => {
  const srv = await startServer({ TELEGRAM_BOT_TOKEN: '' });
  try {
    for (const [url, body] of ROUTES) assert.strictEqual((await call(srv.base, url, body, H.signInitData())).status, 503, url);
    assert.strictEqual(srv.prompts.length, 0);
  } finally { srv.stop(); }
});

test('с подписью Telegram и ID из списка все маршруты работают как прежде', async () => {
  const srv = await startServer();
  try {
    const init = H.signInitData();
    for (const [url, body] of ROUTES) {
      const before = srv.prompts.length;
      const r = await call(srv.base, url, body, init);
      if (url === '/api/cover-image') assert.strictEqual(r.status, 503, 'дошёл до обработчика: нет ключа Gemini'); // авторизация пройдена, дальше своя настройка
      else if (url === '/api/cover-plan') assert.ok(srv.prompts.length > before, 'запрос дошёл до модели (мок отвечает не JSON, поэтому ответ обработчика 500 не ошибка защиты)');
      else assert.strictEqual(r.status, 200, `${url} → ${r.status}`);
    }
    assert.strictEqual(srv.pages.length, 1, 'save-draft записал страницу');
    assert.strictEqual(srv.pages[0].properties.Title.title[0].text.content, 'Тема');
    // второй разрешённый пользователь
    assert.strictEqual((await call(srv.base, '/api/rubric-format', { postText: 'Т', rubricId: 'auto' }, H.signInitData({ userId: '222' }))).status, 200);
    // справочник рубрик и страница остаются открытыми для Mini App при загрузке
    assert.strictEqual((await fetch(srv.base + '/api/rubrics')).status, 200);
    assert.strictEqual((await fetch(srv.base + '/')).status, 200);
  } finally { srv.stop(); }
});

test('конфиденциальные кейсы не попадают в промпт модели ни на одном шаге', async () => {
  const srv = await startServer();
  try {
    const r = await call(srv.base, '/api/generate', { prompt: 'тема поста', tone: 'Экспертный', mode: 'topic' }, H.signInitData());
    assert.strictEqual(r.status, 200);
    const all = srv.prompts.join('\n=====\n');
    assert.match(all, /ALLOWED_CASE_TEXT/, 'открытый кейс остаётся образцом стиля');
    for (const bad of ['ANON_ONLY_CASE_TEXT', 'SECRET_NDA_CASE_TEXT', 'NO_LABEL_CASE_TEXT', 'EMPTY_LABEL_CASE_TEXT']) assert.doesNotMatch(all, new RegExp(bad), bad);
  } finally { srv.stop(); }
});

test('потолки: слишком большой запрос отклоняется до обработки, объём без заголовка обрывается', async () => {
  const srv = await startServer();
  try {
    const init = H.signInitData();
    const huge = 'я'.repeat(200 * 1024);
    const r = await call(srv.base, '/api/generate', { prompt: huge }, init);
    assert.strictEqual(r.status, 413);
    assert.strictEqual(srv.prompts.length, 0);
    // 150 тысяч знаков помещаются в заголовок, но превышают потолок тела: соединение обрывается, модель не вызывается
    let failed = false;
    try { const r2 = await call(srv.base, '/api/format-post', { postText: 'a'.repeat(150 * 1024) }, init); failed = r2.status >= 400; } catch (e) { failed = true; }
    assert.ok(failed);
    assert.strictEqual(srv.prompts.length, 0);
    // обычный пост проходит
    assert.strictEqual((await call(srv.base, '/api/format-post', { postText: 'a'.repeat(5000) }, init)).status, 200);
  } finally { srv.stop(); }
});

test('частота: сверх лимита в час ответ 429, другой пользователь и другой вид запроса не затронуты', async () => {
  const srv = await startServer({ AI_RATE_LIMIT_PER_HOUR: '3' });
  try {
    const init = H.signInitData();
    for (let i = 0; i < 3; i++) assert.strictEqual((await call(srv.base, '/api/rubric-format', { postText: 'Т', rubricId: 'auto' }, init)).status, 200);
    const r = await call(srv.base, '/api/comments', { postText: 'Т' }, init);
    assert.strictEqual(r.status, 429); assert.ok(r.headers.get('retry-after')); assert.match((await r.json()).error, /не больше 3 в час/);
    const calls = srv.prompts.length;
    assert.strictEqual((await call(srv.base, '/api/rubric-format', { postText: 'Т', rubricId: 'auto' }, init)).status, 429);
    assert.strictEqual(srv.prompts.length, calls, 'модель не вызывалась');
    assert.strictEqual((await call(srv.base, '/api/rubric-format', { postText: 'Т', rubricId: 'auto' }, H.signInitData({ userId: '222' }))).status, 200);
    assert.strictEqual((await call(srv.base, '/api/save-draft', { postText: 'Т', topic: 'Т' }, init)).status, 200);
  } finally { srv.stop(); }
});

test('диагностика без подписи Telegram отдаёт только состояние да или нет, подробности только из Mini App', async () => {
  const srv = await startServer({ GEMINI_API_KEY: 'g-test', RAILWAY_SERVICE_NAME: 'svc-secret', RAILWAY_GIT_COMMIT_SHA: 'abcdef123456' });
  try {
    const get = async (url, init) => (await fetch(srv.base + url, { headers: init ? { 'X-Telegram-Init-Data': init } : {} }));
    const cover = await (await get('/api/cover-diag?probe=1')).json();
    assert.deepStrictEqual(Object.keys(cover).sort(), ['configuredModel', 'keyPresent']);
    const pub = await (await get('/api/publish-diag')).json();
    assert.deepStrictEqual(Object.keys(pub).sort(), ['allowedUsers', 'channel', 'tokenPresent']);
    assert.strictEqual(typeof pub.allowedUsers, 'boolean'); assert.strictEqual(typeof pub.channel, 'boolean');
    const sch = await (await get('/api/schedule-diag')).json();
    assert.deepStrictEqual(Object.keys(sch).sort(), ['intervalMs', 'notionTokenPresent', 'schedulerStarted', 'webhookStatus']);
    const th = await (await get('/api/threads-diag')).json();
    assert.deepStrictEqual(Object.keys(th).sort(), ['scheduleConfigured', 'tokenPresent']);
    const text = JSON.stringify([cover, pub, sch, th]);
    for (const leak of ['svc-secret', 'abcdef', 'databaseId', 'dataSourceId', 'envNames', 'webhook":', 'g-test']) assert.ok(!text.includes(leak), leak);
    // чужая подпись не открывает подробности
    assert.deepStrictEqual(Object.keys(await (await get('/api/cover-diag', H.signInitData({ token: '999:OTHER' }))).json()).sort(), ['configuredModel', 'keyPresent']);
    // из Mini App: подробности (проба не запускается без ключа и сети в тесте, поэтому без probe)
    const full = await (await get('/api/schedule-diag', H.signInitData())).json();
    assert.ok('databaseId' in full && 'dataSourceId' in full && 'scheduler' in full);
  } finally { srv.stop(); }
});
