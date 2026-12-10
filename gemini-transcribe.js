'use strict';
// Настройки и классификация ошибок расшифровки голоса Gemini (100 голосов и быстрая мысль). Без сети: чистые функции, чтобы их можно было проверить тестами.

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';   // gemini-2.5-flash закрыт для новых проектов (HTTP 404)

// Модель берётся из переменной Railway GEMINI_TRANSCRIBE_MODEL, пустая строка считается «не задано»
function modelFromEnv(env) {
  return String((env && env.GEMINI_TRANSCRIBE_MODEL) || '').trim() || DEFAULT_MODEL;
}

// У Gemini 3 рекомендуемая температура по умолчанию (1.0): свою задаём только явной переменной
function temperatureFromEnv(env) {
  const v = env && env.GEMINI_TRANSCRIBE_TEMPERATURE;
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : null;
}

// 'model': модель закрыта или не найдена; 'auth': ключ или права; null: временная ошибка (429, 5xx, сеть), повтор допустим
function classifyFailure(status, apiMessage) {
  const m = String(apiMessage || '');
  if (status === 404 || (status === 400 && /model|no longer available|not found|not supported|deprecat/i.test(m))) return 'model';
  if (status === 401 || status === 403 || /api key|permission|unauthori[sz]ed/i.test(m)) return 'auth';
  return null;
}

function unavailableText(kind, model) {
  return kind === 'auth'
    ? 'Gemini не принял ключ или права (GEMINI_API_KEY). Повтор не поможет, пока это не исправлено в Railway.'
    : `Модель расшифровки «${model}» недоступна. Повтор не поможет: смени переменную GEMINI_TRANSCRIBE_MODEL в Railway.`;
}

function typedError(kind, message) { const e = new Error(message); e.transcribeKind = kind; return e; }

const PROMPT = 'Расшифруй это голосовое сообщение дословно, на языке оригинала (русский или украинский). Ничего не исправляй, не пересказывай и не добавляй. Верни только текст расшифровки, без пояснений и таймкодов.';
// Если модель или ключ отвергнуты (404, нет доступа), повторы бессмысленны: следующие голосовые в течение DOWN_MS сразу получают тот же ответ
// без обращения к Gemini. Состояние в памяти, сбрасывается перезапуском (после смены переменной Railway).
const DOWN_MS = 10 * 60 * 1000;

function createTranscriber(c) {
  const now = c.now || Date.now;
  const sleep = c.sleep || (ms => new Promise(res => setTimeout(res, ms)));
  const down = { until: 0, kind: null, message: '' };
  async function transcribe(buf, mime) {
    if (!c.apiKey()) throw typedError('auth', 'GEMINI_API_KEY не задан в переменных Railway');
    if (down.until > now()) throw typedError(down.kind, down.message);
    const m = /ogg|opus/i.test(mime) ? 'audio/ogg' : mime;
    const part = buf.length <= c.inlineMax
      ? { inline_data: { mime_type: m, data: buf.toString('base64') } }
      : (f => ({ file_data: { mime_type: m, file_uri: f.uri } }))(await c.upload(buf, m));
    const body = { contents: [{ parts: [part, { text: PROMPT }] }], ...(c.temperature !== null && c.temperature !== undefined ? { generationConfig: { temperature: c.temperature } } : {}) };
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await c.post(c.model, body);
      if (r.resp.ok) {
        const text = (((r.data || {}).candidates || [])[0] || {}).content;
        const out = text && (text.parts || []).map(p => p.text || '').join('').trim();
        if (out) return out;
        last = 'пустой ответ';
      } else {
        const apiMsg = ((r.data && r.data.error && r.data.error.message) || r.raw || '').slice(0, 200);
        last = `HTTP ${r.resp.status}: ${apiMsg}`;
        const kind = classifyFailure(r.resp.status, apiMsg);
        if (kind) {
          const msg = `${unavailableText(kind, c.model)} (${last.slice(0, 160)})`;
          Object.assign(down, { until: now() + DOWN_MS, kind, message: msg });
          throw typedError(kind, msg);
        }
        if (r.resp.status < 429 && r.resp.status !== 408) break;   // остальные 4xx: повтор не поможет
      }
      await sleep(2000 * (attempt + 1));
    }
    throw new Error('Gemini не расшифровал голосовое: ' + last);
  }
  return { transcribe, _down: down };
}

module.exports = { createTranscriber, DOWN_MS,  DEFAULT_MODEL, modelFromEnv, temperatureFromEnv, classifyFailure, unavailableText, typedError };
