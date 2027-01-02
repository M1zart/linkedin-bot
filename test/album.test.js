'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');

// Функции берутся прямо из server.js, Telegram подменен
function load(calls) {
  const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  const code = cut('async function sendAlbumToChannel', '// Подпись к фото в Telegram не длиннее')
    + cut('function parseImageDataUrl(imageDataUrl)', '// Первая часть длинной публикации');
  const tgApi = async (method, form) => { calls.push({ method, form }); return method === 'sendMediaGroup' ? [{ message_id: 1 }, { message_id: 2 }] : { message_id: 9 }; };
  return new Function('tgApi', 'httpError', 'toTelegramHtml', 'stripPostMarkup', 'askMarkup', 'TELEGRAM_CHANNEL_ID', code + 'return { sendPhotoToChannel, parsePhotos };')(
    tgApi, (status, message) => Object.assign(new Error(message), { httpStatus: status }), t => t, t => t, () => ({}), '-1');
}
const IMG = 'data:image/jpeg;base64,' + Buffer.from('x').toString('base64');

test('шесть фото уходят одним альбомом, подпись у первого', async () => {
  const calls = [], f = load(calls);
  const r = await f.sendPhotoToChannel(f.parsePhotos(Array(6).fill(IMG)), 'Текст', true);
  assert.strictEqual(r.message_id, 1);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, 'sendMediaGroup');
  const media = JSON.parse(calls[0].form.get('media'));
  assert.deepStrictEqual(media.map(m => m.caption || null), ['Текст', null, null, null, null, null]);
  assert.ok(calls[0].form.get('p5'));
});

test('одна картинка по-прежнему обычным фото, больше десяти нельзя', async () => {
  const calls = [], f = load(calls);
  await f.sendPhotoToChannel(f.parsePhotos([IMG]), 'Текст');
  assert.strictEqual(calls[0].method, 'sendPhoto');
  assert.throws(() => f.parsePhotos(Array(11).fill(IMG)), /Не больше 10/);
});

test('Threads: с картинкой контейнер IMAGE по адресу картинки, без нее по-прежнему TEXT', async () => {
  const seen = [];
  const code = src.slice(src.indexOf('async function publishToThreads'), src.indexOf('// ── X (Twitter)'));
  const threadsReq = async (method, path, params) => { seen.push({ path, params }); return path.endsWith('/threads') ? { id: 'c1' } : { id: 'p1', permalink: 'https://x' }; };
  const publish = new Function('threadsConfigured', 'httpError', 'threadsLength', 'THREADS_MAX', 'threadsUserId', 'threadsReq', 'tSleep', 'scrubToken', code + 'return publishToThreads;')(
    () => true, (s, m) => new Error(m), t => t.length, 500, async () => 'u', threadsReq, async () => {}, x => x);
  await publish('Пост', undefined, 'https://host/tmp-img/a.jpg');
  await publish('Пост');
  const made = seen.filter(x => x.path === '/u/threads').map(x => [x.params.media_type, x.params.image_url || null]);
  assert.deepStrictEqual(made, [['IMAGE', 'https://host/tmp-img/a.jpg'], ['TEXT', null]]);
});

test('свои кнопки из VII: по одной в ряд; галочка «вопрос» работает по-прежнему', () => {
  const code = src.slice(src.indexOf('function askMarkup('), src.indexOf('// Картинка для длинного поста'));
  const markup = new Function('ASK_BUTTON_TEXT', 'ASK_BUTTON_URL', 'BOOK_BUTTON_URL', 'BOOK_BUTTON_TEXT', code + 'return askMarkup;')('Спросить', 'https://a', '', 'Книга');
  assert.deepStrictEqual(markup([{ text: 'Книга', url: 'https://b' }, { text: 'Калькулятор', url: 'https://c' }]).inline_keyboard,
    [[{ text: 'Книга', url: 'https://b' }], [{ text: 'Калькулятор', url: 'https://c' }]]);
  assert.deepStrictEqual(markup(true).inline_keyboard, [[{ text: 'Спросить', url: 'https://a' }]]);
});
