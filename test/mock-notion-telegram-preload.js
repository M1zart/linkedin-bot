// Для интеграционных тестов длинных публикаций: Notion (очередь) и Telegram заменены заглушкой, состояние лежит в файле MOCK_STATE.
// Файл переживает перезапуск сервера, поэтому «перезапуск worker» проверяется на настоящем server.js (runScheduledPost, запись прогресса в очередь).
// План отказов Telegram: state.plan[N] для N-й отправки в канал: reject (Telegram отказал, сообщения нет), timeout_no_send (обрыв, сообщения нет),
// timeout_after_send (сообщение доставлено, а ответ потерян), hang_after_send (сообщение доставлено, ответ не приходит никогда).
const fs = require('fs');
const orig = globalThis.fetch;
const FILE = process.env.MOCK_STATE;
const load = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const save = s => fs.writeFileSync(FILE, JSON.stringify(s));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
let seq = 0;

function matches(page, f) {
  if (!f) return true;
  if (f.and) return f.and.every(x => matches(page, x));
  if (f.or) return f.or.some(x => matches(page, x));
  const pr = page.properties || {};
  if (f.property === 'Status' && f.select) return ((pr.Status && pr.Status.select && pr.Status.select.name) || null) === f.select.equals;
  if (f.property === 'Publish At') return false;      // планировщик по расписанию в этих тестах не работает
  return true;
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.notion.com')) {
    const s = load();
    const m = init.method || 'GET';
    if (u.includes('/file_uploads')) return json({ id: 'up' });
    const body = init.body ? JSON.parse(init.body) : null;
    if (/\/query$/.test(u)) return json({ results: Object.values(s.pages).filter(p => matches(p, body.filter)) });
    if (/\/v1\/pages$/.test(u) && m === 'POST') {
      const id = ('0'.repeat(31) + (Object.keys(s.pages).length + 1)).slice(-32);
      // Загруженные файлы настоящий Notion отдает обратно ссылками
      const pic = body.properties['Картинка'];
      if (pic) pic.files = pic.files.map((x, i) => ({ name: x.name, type: 'file', file: { url: `https://mockfiles.test/${i}.jpg` } }));
      s.pages[id] = { id, properties: body.properties, parent: body.parent, created_time: new Date().toISOString(), last_edited_time: new Date().toISOString() };
      save(s); return json(s.pages[id]);
    }
    const pm = /\/v1\/pages\/([0-9a-f-]+)$/.exec(u);
    if (pm) {
      const p = s.pages[pm[1]];
      if (!p) return json({ message: 'not found' }, 404);
      if (m === 'PATCH') { Object.assign(p.properties, body.properties); p.last_edited_time = new Date().toISOString(); save(s); }
      return json(p);
    }
    return json({ results: [] });
  }
  if (u.startsWith('https://mockfiles.test/')) return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  if (u.startsWith('https://api.telegram.org')) {
    const method = u.split('/').pop();
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (method === 'sendMediaGroup') {
      const s = load(); const media = JSON.parse(init.body.get('media')); s.tg = s.tg || [];
      const out = media.map(x => { s.nextId = (s.nextId || 1000) + 1; s.tg.push({ id: s.nextId, text: x.caption || null, album: media.length }); return { message_id: s.nextId }; });
      save(s); return json({ ok: true, result: out });
    }
    if (!['sendMessage', 'sendPhoto'].includes(method)) return json({ ok: true, result: {} });
    const s = load();
    if (String(body.chat_id) !== String(process.env.TELEGRAM_CHANNEL_ID)) { s.tgOwner = (s.tgOwner || 0) + 1; save(s); return json({ ok: true, result: { message_id: 1 } }); }
    s.sendCalls = (s.sendCalls || 0) + 1;
    const how = (s.plan || {})[String(s.sendCalls)] || 'ok';
    const deliver = () => { s.nextId = (s.nextId || 1000) + 1; s.tg = s.tg || []; s.tg.push({ id: s.nextId, text: body.text || null }); return s.nextId; };
    if (how === 'reject') { save(s); return json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400); }
    if (how === 'timeout_no_send') { save(s); throw new TypeError('fetch failed'); }
    const id = deliver();
    save(s);
    if (how === 'timeout_after_send') throw new TypeError('fetch failed');
    if (how === 'hang_after_send') return new Promise(() => {});
    return json({ ok: true, result: { message_id: id } });
  }
  return orig(url, init);
};
