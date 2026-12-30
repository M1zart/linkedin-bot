'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createLeadRoute } = require('../lead');

async function withServer(opts, fn) {
  const route = createLeadRoute({ log: () => {}, ...opts });
  const server = http.createServer((req, res) => { if (!route(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise(r => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/api/lead`;
  const post = (body, origin = 'https://voiceofigaming.com') =>
    fetch(url, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify(body) }).then(r => r.status);
  try { await fn(post); } finally { server.close(); }
}

test('заявка с именем и email уходит владельцу', async () => {
  const sent = [];
  await withServer({ chatId: '1', send: async (m, p) => sent.push(p) }, async post => {
    assert.equal(await post({ name: 'Анна', email: 'a@b.co' }), 200);
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Заявка с сайта\n\nИмя: Анна\nEmail: a@b.co');
});

test('без имени или email, чужой сайт и робот не отправляются', async () => {
  const sent = [];
  await withServer({ chatId: '1', send: async (m, p) => sent.push(p) }, async post => {
    assert.equal(await post({ email: 'a@b.co' }), 400);
    assert.equal(await post({ name: 'Анна', email: 'нет' }), 400);
    assert.equal(await post({ name: 'Анна', email: 'a@b.co' }, 'https://evil.example'), 403);
    assert.equal(await post({ name: 'x', email: 'a@b.co', website: 'spam' }), 200);
  });
  assert.equal(sent.length, 0);
});

test('шестая заявка с одного адреса за час отклоняется', async () => {
  await withServer({ chatId: '1', send: async () => {} }, async post => {
    for (let i = 0; i < 5; i++) assert.equal(await post({ name: 'А', email: 'a@b.co' }), 200);
    assert.equal(await post({ name: 'А', email: 'a@b.co' }), 429);
  });
});
