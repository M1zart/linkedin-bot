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
