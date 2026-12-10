'use strict';
const test = require('node:test');
const assert = require('node:assert');
const g = require('../gemini-transcribe');

test('модель расшифровки берётся из GEMINI_TRANSCRIBE_MODEL, по умолчанию gemini-3.5-flash-lite (не 2.5)', () => {
  assert.equal(g.DEFAULT_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(g.modelFromEnv({}), 'gemini-3.5-flash-lite');
  assert.equal(g.modelFromEnv({ GEMINI_TRANSCRIBE_MODEL: '' }), 'gemini-3.5-flash-lite');
  assert.equal(g.modelFromEnv({ GEMINI_TRANSCRIBE_MODEL: '  gemini-3.1-flash-lite ' }), 'gemini-3.1-flash-lite');
  assert.doesNotMatch(require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8').replace(/\/\/.*$/gm, ''), /gemini-2\.5/, 'в коде не осталось gemini-2.5');
});

test('температура не задаётся, пока её явно не просят (у Gemini 3 по умолчанию 1.0)', () => {
  assert.equal(g.temperatureFromEnv({}), null);
  assert.equal(g.temperatureFromEnv({ GEMINI_TRANSCRIBE_TEMPERATURE: '' }), null);
  assert.equal(g.temperatureFromEnv({ GEMINI_TRANSCRIBE_TEMPERATURE: '0' }), 0);
  assert.equal(g.temperatureFromEnv({ GEMINI_TRANSCRIBE_TEMPERATURE: 'abc' }), null);
});

test('классификация ошибок: 404 и «модель недоступна» это model, 401/403 это auth, 429 и 5xx временные', () => {
  assert.equal(g.classifyFailure(404, 'This model models/gemini-2.5-flash is no longer available to new users.'), 'model');
  assert.equal(g.classifyFailure(400, 'model is not supported for generateContent'), 'model');
  assert.equal(g.classifyFailure(403, 'API key not valid'), 'auth');
  assert.equal(g.classifyFailure(401, ''), 'auth');
  assert.equal(g.classifyFailure(429, 'quota'), null);
  assert.equal(g.classifyFailure(503, 'overloaded'), null);
  assert.equal(g.classifyFailure(400, 'invalid audio'), null);
});

function mk(responses, over = {}) {
  const calls = [];
  let t = 1000;
  const c = {
    model: 'gemini-3.5-flash-lite', temperature: null, inlineMax: 12 * 1024 * 1024, apiKey: () => 'k', now: () => t, sleep: async () => {},
    post: async (model, body) => { calls.push({ model, body }); return responses.shift() || { resp: { ok: true, status: 200 }, data: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } }; },
    upload: async () => ({ uri: 'u' }), ...over,
  };
  return { tr: g.createTranscriber(c), calls, advance: ms => { t += ms; } };
}
const ok = text => ({ resp: { ok: true, status: 200 }, data: { candidates: [{ content: { parts: [{ text }] } }] } });
const fail = (status, message) => ({ resp: { ok: false, status }, data: { error: { message } }, raw: '' });

test('успешная расшифровка идёт в настроенную модель, температура не передаётся', async () => {
  const { tr, calls } = mk([ok('привет мир')]);
  assert.equal(await tr.transcribe(Buffer.from('a'), 'audio/ogg; codecs=opus'), 'привет мир');
  assert.equal(calls[0].model, 'gemini-3.5-flash-lite');
  assert.equal(calls[0].body.generationConfig, undefined);
  assert.equal(calls[0].body.contents[0].parts[0].inline_data.mime_type, 'audio/ogg');
});

test('404 «модель недоступна»: одна попытка, типизированная ошибка, следующие голосовые не ходят в Gemini 10 минут', async () => {
  const { tr, calls, advance } = mk([fail(404, 'This model models/gemini-2.5-flash is no longer available to new users.')]);
  await assert.rejects(tr.transcribe(Buffer.from('a'), 'audio/ogg'), e => e.transcribeKind === 'model' && /GEMINI_TRANSCRIBE_MODEL/.test(e.message) && /HTTP 404/.test(e.message));
  assert.equal(calls.length, 1, 'без повторов внутри запроса');
  await assert.rejects(tr.transcribe(Buffer.from('a'), 'audio/ogg'), e => e.transcribeKind === 'model');
  await assert.rejects(tr.transcribe(Buffer.from('a'), 'audio/ogg'), e => e.transcribeKind === 'model');
  assert.equal(calls.length, 1, 'пока модель отвергнута, обращений к Gemini нет');
  advance(g.DOWN_MS + 1);
  assert.equal(await tr.transcribe(Buffer.from('a'), 'audio/ogg'), 'ok', 'через 10 минут проба снова проходит (модель могли исправить)');
  assert.equal(calls.length, 2);
});

test('нет ключа: типизированная ошибка без обращения к Gemini', async () => {
  const { tr, calls } = mk([], { apiKey: () => '' });
  await assert.rejects(tr.transcribe(Buffer.from('a'), 'audio/ogg'), e => e.transcribeKind === 'auth');
  assert.equal(calls.length, 0);
});

test('временные ошибки: до трёх попыток, 4xx кроме 408 и 429 не повторяются, ошибка без transcribeKind', async () => {
  const a = mk([fail(503, 'busy'), fail(503, 'busy'), ok('удалось')]);
  assert.equal(await a.tr.transcribe(Buffer.from('a'), 'audio/ogg'), 'удалось');
  assert.equal(a.calls.length, 3);
  const b = mk([fail(400, 'invalid audio data')]);
  await assert.rejects(b.tr.transcribe(Buffer.from('a'), 'audio/ogg'), e => e.transcribeKind === undefined && /HTTP 400/.test(e.message));
  assert.equal(b.calls.length, 1);
  const c = mk([fail(500, 'x'), fail(500, 'x'), fail(500, 'x')]);
  await assert.rejects(c.tr.transcribe(Buffer.from('a'), 'audio/ogg'), e => e.transcribeKind === undefined);
  assert.equal(c.calls.length, 3);
});

test('большой файл уходит через Files API, температура передаётся только если задана', async () => {
  const { tr, calls } = mk([ok('текст')], { inlineMax: 2, temperature: 0.4 });
  await tr.transcribe(Buffer.from('abcdef'), 'audio/ogg');
  assert.equal(calls[0].body.contents[0].parts[0].file_data.file_uri, 'u');
  assert.equal(calls[0].body.generationConfig.temperature, 0.4);
});
