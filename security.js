// Защита серверных маршрутов Post Bot. Без новых сервисов и паролей: используется та же проверка Telegram
// (подпись initData по токену бота и список TELEGRAM_ALLOWED_USER_IDS), что и у публикации.
// Здесь: какие маршруты закрыты, потолки размера и частоты, фильтр кейсов Career Cases для образцов стиля.
'use strict';

// Потолок тела запроса в символах (обычный пост или тема занимает единицы тысяч). В байтах заголовок Content-Length
// проверяется с запасом на кириллицу.
const API_BODY_LIMIT = 100 * 1024;
const API_BODY_BYTES = API_BODY_LIMIT * 3;

// Маршруты, которые тратят AI-бюджет (ai) или пишут в Notion (write). Остальные закрыты своей проверкой в server.js.
const GUARDED_POST = {
  '/api/generate': 'ai',
  '/api/format-post': 'ai',
  '/api/comments': 'ai',
  '/api/rubric-format': 'ai',
  '/api/cover-plan': 'ai',
  '/api/cover-image': 'ai',
  '/api/save-draft': 'write',
};

function defaultLimits(env = process.env) {
  const ai = Number(env.AI_RATE_LIMIT_PER_HOUR);
  return { ai: ai > 0 ? ai : 60, write: 20 };
}

// Простой счётчик в памяти: не больше N запросов каждого вида на пользователя за скользящий час.
// При перезапуске сервиса счётчик обнуляется, этого хватает, чтобы остановить зациклившийся или украденный запрос.
function createRateLimiter({ limits = defaultLimits(), windowMs = 60 * 60 * 1000, now = Date.now } = {}) {
  const hits = new Map();
  return {
    take(userId, kind) {
      const max = limits[kind];
      if (!max) return { ok: true };
      const key = `${userId}:${kind}`;
      const t = now();
      const list = (hits.get(key) || []).filter(x => t - x < windowMs);
      if (list.length >= max) {
        hits.set(key, list);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (t - list[0])) / 1000)), max };
      }
      list.push(t);
      hits.set(key, list);
      if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(x => t - x < windowMs)) hits.delete(k);
      return { ok: true };
    },
  };
}

// Проверка до чтения тела запроса. Возвращает true, если запрос можно обрабатывать дальше; иначе ответ уже отправлен.
async function guardRequest(req, res, { authorizeUser, limiter, log = () => {} }) {
  const kind = req.method === 'POST' ? GUARDED_POST[req.url] : undefined;
  if (!kind) return true;
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 64);
  const deny = (status, error, headers = {}) => {
    log(`[guard] отказ ${status} ${req.url} ${ip}`);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Connection': 'close', ...headers });
    res.end(JSON.stringify({ error }));
    return false;
  };
  const auth = await authorizeUser(req);
  if (!auth.ok) return deny(auth.status, auth.error);
  const len = Number(req.headers['content-length']);
  if (Number.isFinite(len) && len > API_BODY_BYTES) return deny(413, 'Слишком большой запрос');
  const rate = limiter.take(auth.userId, kind);
  if (!rate.ok) {
    return deny(429, `Слишком много запросов: не больше ${rate.max} в час. Повтори через ${Math.ceil(rate.retryAfterSec / 60)} мин.`, { 'Retry-After': String(rate.retryAfterSec) });
  }
  return true;
}

// ── Career Cases как образцы стиля: в промпт модели попадают только кейсы, где разрешено называть компанию ──
// Правило то же, что у VII: «Не публиковать» не используется никогда, «Только обезличенно» и кейс без пометки без
// подтверждения не используются. Здесь строже и проще: всё, что не помечено явно, исключается (fail closed).
const OPEN_CONFIDENTIALITY = 'можно называть компанию';
const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

function confidentialityOf(prop) {
  if (!prop || typeof prop !== 'object') return '';
  const v = prop.select || prop.status;
  if (v && v.name) return String(v.name);
  if (Array.isArray(prop.multi_select) && prop.multi_select.length === 1) return String(prop.multi_select[0].name || '');
  return '';
}

function isOpenCase(page) {
  if (!page || page.archived || page.in_trash) return false;
  return norm(confidentialityOf((page.properties || {}).Confidentiality)) === OPEN_CONFIDENTIALITY;
}

function filterCases(results) {
  const list = Array.isArray(results) ? results : [];
  const allowed = list.filter(isOpenCase);
  return { allowed, excluded: list.length - allowed.length };
}

module.exports = { API_BODY_LIMIT, API_BODY_BYTES, GUARDED_POST, defaultLimits, createRateLimiter, guardRequest, filterCases, isOpenCase, confidentialityOf };
