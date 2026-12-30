// Заявки из формы на сайте voiceofigaming.com: проверяем поля и присылаем владельцу сообщением в Telegram.
// Ничего не сохраняем: заявка живет только в переписке с ботом.
'use strict';

const ORIGINS = (process.env.LEAD_ALLOWED_ORIGINS || 'https://voiceofigaming.com,https://www.voiceofigaming.com')
  .split(',').map(s => s.trim()).filter(Boolean);
const BODY_LIMIT = 16 * 1024;
const WINDOW_MS = 60 * 60 * 1000;
const PER_IP = 5;
const TOTAL = 30;
const FIELDS = { name: 100, email: 200, company: 150, position: 150, message: 2000 };
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

function parseLead(raw) {
  const out = {};
  for (const [key, max] of Object.entries(FIELDS)) {
    let v = String((raw && raw[key]) || '').trim().slice(0, max);
    if (key !== 'message') v = v.replace(/\s+/g, ' ');
    out[key] = v;
  }
  if (!out.name || !EMAIL_RE.test(out.email)) return null;
  return out;
}

function leadText(lead) {
  const lines = ['Заявка с сайта', '', `Имя: ${lead.name}`, `Email: ${lead.email}`];
  if (lead.company) lines.push(`Компания: ${lead.company}`);
  if (lead.position) lines.push(`Должность: ${lead.position}`);
  if (lead.message) lines.push('', lead.message);
  return lines.join('\n');
}

function createLeadRoute({ send, chatId, now = Date.now, log = console.error }) {
  const hits = new Map();
  const allow = (key, max) => {
    const t = now();
    const list = (hits.get(key) || []).filter(x => t - x < WINDOW_MS);
    const ok = list.length < max;
    if (ok) list.push(t);
    hits.set(key, list);
    return ok;
  };

  // Возвращает true, если запрос относится к форме и уже обрабатывается
  return function leadRoute(req, res) {
    if (req.method !== 'POST' || req.url !== '/api/lead') return false;
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!ORIGINS.includes(String(req.headers.origin || ''))) { reply(403, { ok: false }); return true; }

    let body = '';
    req.on('data', c => { body += c; if (body.length > BODY_LIMIT) req.destroy(); });
    req.on('end', async () => {
      let raw;
      try { raw = JSON.parse(body); } catch { return reply(400, { ok: false }); }
      // Скрытое поле заполняют только роботы: отвечаем «принято» и ничего не шлем
      if (raw && raw.website) return reply(200, { ok: true });
      const lead = parseLead(raw);
      if (!lead) return reply(400, { ok: false });
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 64);
      if (!allow('ip:' + ip, PER_IP) || !allow('all', TOTAL)) return reply(429, { ok: false });
      if (!chatId) { log('[lead] не задан получатель заявок'); return reply(503, { ok: false }); }
      try {
        await send('sendMessage', { chat_id: chatId, text: leadText(lead), link_preview_options: { is_disabled: true } });
        reply(200, { ok: true });
      } catch (e) {
        log('[lead] не отправлено:', String(e.message || e).replace(/bot\d+:[\w-]+/g, 'bot***'));
        reply(502, { ok: false });
      }
    });
    return true;
  };
}

module.exports = { createLeadRoute, parseLead, leadText };
