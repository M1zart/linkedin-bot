'use strict';
// Длинные публикации на настоящем server.js: runScheduledPost, запись прогресса в очередь (Notion-заглушка), перезапуск, неопределённый результат отправки.
// Telegram и Notion заменены заглушкой (test/mock-notion-telegram-preload.js), в реальный канал ничего не уходит.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const H = require('./helpers');

const SECRET = 'vii-test-secret';
const CHANNEL = '-1001234567890';
const PART = '\n\n%%PART%%\n\n';
const TEXT = ['Первая часть', 'Вторая часть', 'Третья часть'].join(PART);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function newState(plan = {}) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parts-')), 'state.json');
  fs.writeFileSync(f, JSON.stringify({ pages: {}, tg: [], plan }));
  return f;
}
const readState = f => JSON.parse(fs.readFileSync(f, 'utf8'));

async function start(stateFile) {
  const port = 41000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'mock-notion-telegram-preload.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), MOCK_STATE: stateFile, VII_API_SECRET: SECRET, TELEGRAM_BOT_TOKEN: H.BOT_TOKEN, TELEGRAM_CHANNEL_ID: CHANNEL,
      TELEGRAM_ALLOWED_USER_IDS: H.USER_ID, NOTION_API_KEY: 'notion-test', ANTHROPIC_API_KEY: 'x', GEMINI_API_KEY: '', VII_RUBRICS_URL: '', VII_RUBRICS_TOKEN: '' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) { try { await fetch(base + '/api/rubrics'); break; } catch { await sleep(150); } }
  const call = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SECRET }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  return { call, stop: () => child.kill('SIGKILL') };
}
const schedule = (srv, extra = {}) => srv.call('/api/vii/schedule', { key: 'vii-author-1-aaaa-s', text: TEXT, when: 'now', kind: 'author', ...extra });
const row = f => Object.values(readState(f).pages)[0];
const prop = (r, name) => (r.properties[name] && r.properties[name].rich_text || []).map(x => x.text.content).join('');
const meta = f => JSON.parse(prop(row(f), 'Данные VII') || '{}');
const status = f => row(f).properties.Status.select.name;
const channel = f => readState(f).tg.map(m => m.text);

test('всё хорошо: три части по порядку, одна запись, статус published', async () => {
  const f = newState(); const srv = await start(f);
  try {
    const r = await schedule(srv);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть', 'Третья часть']);
    assert.strictEqual(Object.keys(readState(f).pages).length, 1);
    assert.strictEqual(status(f), 'published');
    assert.strictEqual(meta(f).pending, null);
  } finally { srv.stop(); }
});

test('таймаут на второй части с потерянным ответом: перезапуск сохраняет метку, повтор вслепую запрещён, решение автора завершает без дубля', async () => {
  const f = newState({ 2: 'timeout_after_send' }); let srv = await start(f);
  try {
    await schedule(srv);
    assert.strictEqual(status(f), 'failed');
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть'], 'вторая часть дошла, а сервер об этом не знает');
    assert.strictEqual(meta(f).pending, 1);
    assert.deepStrictEqual(meta(f).sent, [[1001]]);
    srv.stop(); srv = await start(f);                                           // перезапуск worker: состояние только из очереди
    const again = await schedule(srv);                                          // тот же ключ идемпотентности
    assert.strictEqual(again.json.duplicate, true);
    assert.strictEqual(again.json.uncertainPart, 2);
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть'], 'повтор с тем же ключом ничего не отправил');
    const id = row(f).id;
    const blocked = await srv.call('/api/vii/queue-action', { id, action: 'publish' });
    assert.strictEqual(blocked.status, 409);
    assert.strictEqual(channel(f).length, 2);
    const ok = await srv.call('/api/vii/queue-action', { id, action: 'publish', resolve: 'sent', messageId: 1002 });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть', 'Третья часть'], 'вторая часть не дублирована');
    assert.strictEqual(status(f), 'published');
    assert.deepStrictEqual(meta(f).sent, [[1001], [1002], [1003]]);
  } finally { srv.stop(); }
});

test('обрыв без доставки: после подтверждения «не опубликована» часть уходит заново и один раз', async () => {
  const f = newState({ 2: 'timeout_no_send' }); const srv = await start(f);
  try {
    await schedule(srv);
    assert.strictEqual(meta(f).pending, 1);
    const id = row(f).id;
    const ok = await srv.call('/api/vii/queue-action', { id, action: 'publish', resolve: 'not_sent' });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть', 'Третья часть']);
    assert.strictEqual(status(f), 'published');
  } finally { srv.stop(); }
});

test('явный отказ Telegram: метка снимается, повтор тем же ключом продолжает с неотправленной части без дубля', async () => {
  const f = newState({ 2: 'reject' }); const srv = await start(f);
  try {
    await schedule(srv);
    assert.strictEqual(status(f), 'failed');
    assert.strictEqual(meta(f).pending, null);
    assert.deepStrictEqual(channel(f), ['Первая часть']);
    assert.match(prop(row(f), 'Error'), /Опубликовано частей: 1 из 3/);
    const again = await schedule(srv);
    assert.strictEqual(again.status, 200, JSON.stringify(again.json));
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть', 'Третья часть']);
    assert.strictEqual(status(f), 'published');
  } finally { srv.stop(); }
});

test('сервер убит посреди отправки: метка «в полёте» уже в очереди, после перезапуска автоповтора нет', async () => {
  const f = newState({ 2: 'hang_after_send' }); let srv = await start(f);
  try {
    const hung = schedule(srv).catch(() => null);                                // ответ Telegram не придёт никогда
    for (let i = 0; i < 60 && readState(f).sendCalls !== 2; i++) await sleep(100);
    await sleep(300);
    srv.stop();                                                                  // «перезапуск» в самый неудачный момент
    await hung;
    assert.strictEqual(meta(f).pending, 1, 'метка записана до отправки и пережила убийство процесса');
    assert.deepStrictEqual(meta(f).sent, [[1001]]);
    assert.strictEqual(status(f), 'publishing');
    srv = await start(f);
    await sleep(500);
    assert.deepStrictEqual(channel(f), ['Первая часть', 'Вторая часть'], 'после перезапуска ничего не отправлено повторно');
  } finally { srv.stop(); }
});

test('альбом: шесть фото сохраняются в очереди и уходят в канал одним постом с подписью', async () => {
  const f = newState(); const srv = await start(f);
  try {
    const img = 'data:image/jpeg;base64,/9j/2Q==';
    const r = await schedule(srv, { key: 'vii-author-9-album-s', text: 'Подпись альбома', imageDataUrl: img, imageDataUrls: Array(6).fill(img) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(status(f), 'published');
    assert.deepStrictEqual(channel(f), ['Подпись альбома', null, null, null, null, null]);
    assert.strictEqual(readState(f).tg[0].album, 6);
  } finally { srv.stop(); }
});
