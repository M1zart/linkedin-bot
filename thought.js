'use strict';
// Quick Thoughts: быстрая мысль в существующем боте. Команда /thought открывает короткую сессию, следующее текстовое или голосовое
// сообщение этого пользователя считается мыслью. Расшифровка голоса, постановка, окна и правка это уже существующие функции Post Bot
// (geminiTranscribe, tgDownload, vii-api schedule/slot/edit). Ни нового бота, ни новой очереди, ни второй расшифровки здесь нет.
// Подключается из server.js: require('./thought')(deps). Callback-префикс «th:».
// Платных вызовов без явного нажатия нет: текст «как есть» не вызывает модель, расшифровка идёт только после /thought и голосового,
// правка моделью только по кнопке (один вызов, суточный предел на пользователя). Публикация сейчас и постановка только после подтверждения.
const crypto = require('crypto');
const slots = require('./slots');

const SIGNATURE = '// D.S. //';
const BUTTON_TEXT = '💭 Быстрая мысль';       // текст постоянной кнопки клавиатуры бота (запускает тот же сценарий, что /thought)
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_VOICE_BYTES = 20 * 1024 * 1024;       // предел getFile у Telegram
const MAX_TEXT = 3800;                           // запас до лимита Telegram 4096 (подпись и разметка)
const DRAFT_STATUS = 'thought_draft';            // отдельный статус: планировщик, /scheduled, окна и Threads его не читают
const MODES = {
  fix: 'Исправить ошибки',
  edit: 'Отредактировать',
  expand: 'Развить',
  sharper: 'Острее',
  voice: 'Очистить речь',
};
const AI_NOTE = {
  fix: 'ошибки исправлены',
  edit: 'текст отредактирован',
  expand: 'мысль развита',
  sharper: 'текст стал острее',
  voice: 'речь очищена',
};

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
const money = v => '≈' + (v < 0.01 ? v.toFixed(3) : v.toFixed(2)).replace('.', ',') + ' $';
const _nums = t => new Set((String(t).match(/\d[\d\s.,]*\d|\d/g) || []).map(x => x.replace(/\s/g, '')));

// ── Чистые функции (тестируются отдельно) ──

// Подпись ровно один раз и в самом конце, даже если автор или модель уже написали её
function withSignature(body) {
  const clean = String(body || '').replace(/\r\n/g, '\n').split('\n').filter(l => l.trim() !== SIGNATURE).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return clean ? `${clean}\n\n${SIGNATURE}` : '';
}

function stripSignature(text) {
  return String(text || '').replace(/\r\n/g, '\n').split('\n').filter(l => l.trim() !== SIGNATURE).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Ввод времени: «ДД.ММ ЧЧ:ММ» (год необязателен), «завтра ЧЧ:ММ», «сегодня ЧЧ:ММ». Варшава. Возвращает { ms } или { error }
function parseManualTime(input, nowMs = Date.now(), tz = 'Europe/Warsaw') {
  const t = String(input || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
  const today = slots.tzParts(nowMs, tz);
  let y, mo, d, h, mi, m;
  if ((m = /^(сегодня|завтра|послезавтра)\s+(\d{1,2})[:.](\d{2})$/.exec(t))) {
    const add = m[1] === 'сегодня' ? 0 : m[1] === 'завтра' ? 1 : 2;
    const base = new Date(Date.UTC(today.y, today.mo - 1, today.d + add));
    y = base.getUTCFullYear(); mo = base.getUTCMonth() + 1; d = base.getUTCDate(); h = +m[2]; mi = +m[3];
  } else if ((m = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\s+(\d{1,2})[:.](\d{2})$/.exec(t))) {
    d = +m[1]; mo = +m[2]; y = m[3] ? +m[3] : today.y; h = +m[4]; mi = +m[5];
  } else {
    return { error: 'Не понял время. Формат: 12.12 14:30 или «завтра 14:30» (Варшава).' };
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return { error: 'Такого времени не бывает. Формат: 12.12 14:30 или «завтра 14:30».' };
  let ms = slots.zonedToUtcMs(y, mo, d, h, mi, tz);
  // Без года: дата раньше сегодняшней значит следующий год (05.01 в декабре); сегодняшняя дата с прошедшим временем остаётся ошибкой «прошло»
  if (!m[3] && /^\d/.test(t) && (mo < today.mo || (mo === today.mo && d < today.d))) ms = slots.zonedToUtcMs(y + 1, mo, d, h, mi, tz);
  const back = slots.tzParts(ms, tz);
  if (back.d !== d || back.mo !== mo) return { error: 'Такой даты нет в календаре.' };
  if (back.h !== h) return { error: 'В этот час в Варшаве часы переводятся, такого времени нет. Выбери другое.' };
  if (ms < nowMs + 60000) return { error: 'Это время уже прошло или наступит меньше чем через минуту.' };
  if (ms > nowMs + 366 * 24 * 3600 * 1000) return { error: 'Можно планировать не дальше чем на год вперёд.' };
  return { ms };
}

function createThought(deps) {
  const d = deps;
  const now = d.now || (() => Date.now());
  const log = d.log || (() => {});
  const aiLimit = () => (Number(d.env.THOUGHT_AI_DAILY_LIMIT) > 0 ? Math.floor(Number(d.env.THOUGHT_AI_DAILY_LIMIT)) : 20);
  const priceIn = () => Number(d.env.THOUGHT_PRICE_IN) || 3;
  const priceOut = () => Number(d.env.THOUGHT_PRICE_OUT) || 15;
  const audioPrice = () => Number(d.env.THOUGHT_AUDIO_PRICE_IN) || 0.3;   // $ за миллион входных токенов Gemini (3.5 Flash-Lite: 0,30 для всех видов входа), 25 токенов на секунду звука
  const audioPriceOut = () => Number(d.env.THOUGHT_AUDIO_PRICE_OUT) || 2.5; // $ за миллион выходных токенов (текст расшифровки, оценка по длине)

  const sessions = new Map();   // userId -> сессия (в памяти: после перезапуска открывается заново, текст сохранённых черновиков в Notion)
  // Учёт по суткам (Варшава), правки и расшифровка раздельно. В памяти: сбрасывается при перезапуске
  const usage = new Map();
  const dayKey = () => { const p = slots.tzParts(now(), 'Europe/Warsaw'); return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
  function dayStats() {
    const k = dayKey();
    for (const key of usage.keys()) if (key !== k) usage.delete(key);
    if (!usage.has(k)) usage.set(k, { edits: {}, editTokensIn: 0, editTokensOut: 0, editCostUsd: 0, transcriptions: 0, transcribedSeconds: 0, transcribeCostUsd: 0 });
    return usage.get(k);
  }
  const editsToday = userId => dayStats().edits[userId] || 0;

  function getUsage() {
    const s = dayStats();
    return { day: dayKey(), aiDailyLimit: aiLimit(), edits: { ...s.edits }, editsTotal: Object.values(s.edits).reduce((a, b) => a + b, 0), editTokensIn: s.editTokensIn, editTokensOut: s.editTokensOut,
      editCostUsd: +s.editCostUsd.toFixed(4), transcriptions: s.transcriptions, transcribedSeconds: s.transcribedSeconds, transcribeCostUsd: +s.transcribeCostUsd.toFixed(4) };
  }

  // ── Telegram ──
  const kb = rows => ({ inline_keyboard: rows });
  const cb = (text, act, s, arg) => ({ text, callback_data: `th:${act}${arg !== undefined ? ':' + arg : ''}:${s.sid}` });
  const html = text => d.toHtml(text);
  const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function reviewText(s, note) {
    const final = withSignature(s.text);
    let shown = final;
    if (shown.length > 3500) shown = shown.slice(0, 3500) + '\n… (показан не весь текст)';
    const src = s.source === 'voice' ? 'Расшифровка голосового (дословно, без AI-правки)' : 'Мысль (текст как есть, без AI)';
    return `${note ? esc(note) + '\n\n' : ''}${src}, ${stripSignature(s.text).length} знаков. Так она выйдет в канале:\n\n${html(shown)}`;
  }

  function reviewKb(s) {
    const left = aiLimit() - editsToday(s.userId);
    const ai = [cb(MODES.fix, 'a', s, 'fix'), cb(MODES.edit, 'a', s, 'edit')];
    const ai2 = [cb(MODES.expand, 'a', s, 'expand'), cb(MODES.sharper, 'a', s, 'sharper')];
    if (s.source === 'voice') ai.push(cb(MODES.voice, 'a', s, 'voice'));
    const rows = [
      [cb('Опубликовать сейчас', 'np', s), cb('В ближайшее окно', 'nq', s)],
      [cb('Время вручную', 'mt', s), cb('Править текст', 'ed', s)],
      ai, ai2,
    ];
    if (s.prev !== null && s.prev !== undefined) rows.push([cb('Вернуть прежний текст', 'u', s)]);
    rows.push([cb(s.draftId ? 'Обновить черновик' : 'Сохранить черновик', 'sv', s), cb('Отменить', 'cx', s)]);
    s.hintLeft = left;
    return kb(rows);
  }

  async function send(s, text, markup, extra = {}) {
    const m = await d.tgApi('sendMessage', { chat_id: s.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup, ...extra });
    s.messageId = m && m.message_id;
    return m;
  }

  async function show(s, text, markup, ctx) {
    // Прежнее сообщение сессии обновляется, а не плодит новые; если нельзя (давно, удалено), приходит новое
    if (ctx && ctx.message_id) {
      try { await d.tgApi('editMessageText', { chat_id: s.chatId, message_id: ctx.message_id, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup }); s.messageId = ctx.message_id; return; }
      catch (e) { if (/not modified/i.test(String(e.message))) return; }
    }
    await send(s, text, markup);
  }

  const showReview = (s, note, ctx) => { s.step = 'review'; s.pending = null; return show(s, reviewText(s, note) + `\n\nПравок моделью сегодня: ${editsToday(s.userId)} из ${aiLimit()}.`, reviewKb(s), ctx); };

  function touch(s) { s.expires = now() + SESSION_TTL_MS; }

  function liveSession(userId) {
    const s = sessions.get(String(userId));
    if (s && s.expires < now()) { sessions.delete(String(userId)); return null; }
    return s || null;
  }

  // ── Черновики в очереди Notion (статус thought_draft; окон не занимают) ──
  const ownerNum = s => Number(s.userId);
  async function saveDraft(s) {
    await d.vii.ensureProps();
    const text = stripSignature(s.text);
    if (s.draftId) { await d.schedUpdate(s.draftId, { text }); return s.draftId; }
    const key = `vii-thoughtdraft-${s.sid}`;
    const page = await d.notionReq('POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: d.scheduleDsId },
      properties: {
        Name: { title: [{ type: 'text', text: { content: ('Мысль: ' + text).slice(0, 80) } }] },
        Text: { rich_text: d.toRichText(text) },
        Status: { select: { name: DRAFT_STATUS } },
        Owner: { number: ownerNum(s) },
        'Ключ VII': { rich_text: [{ type: 'text', text: { content: key } }] },
        'Данные VII': { rich_text: [{ type: 'text', text: { content: JSON.stringify({ kind: 'thought', draft: true, src: s.source }) } }] },
      },
    });
    s.draftId = page.id;
    return page.id;
  }
  // Черновик, ставший публикацией или отменённый автором, убирается в корзину Notion (восстановимо), в очереди он не нужен
  async function dropDraft(s) {
    if (!s.draftId) return;
    try { await d.notionReq('PATCH', `/v1/pages/${encodeURIComponent(s.draftId)}`, { archived: true }); s.draftId = null; }
    catch (e) { log('thought: не убрал черновик', d.scrub ? d.scrub(e.message) : e.message); }
  }
  async function listDrafts(userId) {
    const rows = await d.schedQuery({ and: [d.statusIs(DRAFT_STATUS), { property: 'Owner', number: { equals: Number(userId) } }] }, 10);
    return rows.filter(r => d.rowOwnerOk ? d.rowOwnerOk(r) : true);
  }

  // ── Сессия ──
  async function start(msg) {
    const userId = String(msg.from.id);
    const s = { sid: crypto.randomBytes(3).toString('hex'), userId, chatId: msg.chat.id, step: 'wait', text: '', source: 'text', draftId: null, prev: null, pending: null, busy: false, done: false, expires: now() + SESSION_TTL_MS, drafts: [] };
    sessions.set(userId, s);
    let drafts = [];
    try { drafts = await listDrafts(userId); } catch (e) { log('thought: черновики недоступны', d.scrub ? d.scrub(e.message) : e.message); }
    s.drafts = drafts.map(r => ({ id: r.id, text: r.text }));
    const rows = [];
    if (s.drafts.length) rows.push([cb(`Сохранённые черновики (${s.drafts.length})`, 'dl', s)]);
    rows.push([cb('Отмена', 'cx', s)]);
    await send(s, 'Слушаю. Пришли мысль текстом или голосовым в течение 30 минут.\nТекст пойдёт как есть, без AI. Расшифровка голоса стоит около 0,002 $ за минуту, правка моделью только по кнопке.', kb(rows));
    if (d.installKeyboard) await d.installKeyboard(s.chatId).catch(() => {});   // постоянная кнопка внизу чата, один раз за запуск бота
    return true;
  }

  async function cancel(s, ctx, silent) {
    sessions.delete(s.userId);
    if (s.draftId) await dropDraft(s);
    if (!silent) await show(s, 'Отменено. Ничего не опубликовано и не поставлено в очередь.', undefined, ctx);
  }

  // Голос: скачать, расшифровать (после /thought и голосового; без автоматической AI-очистки)
  async function intakeVoice(s, msg, media) {
    if (media.size && media.size > MAX_VOICE_BYTES) { await d.botSend(s.chatId, 'Файл больше 20 МБ, Telegram не отдаёт такие боту. Пришли покороче.'); return true; }
    s.busy = true;
    try {
      await d.botSend(s.chatId, 'Расшифровываю голосовое…');
      let text;
      try {
        const buf = await d.tgDownload(media.fileId);
        text = await d.transcribe(buf, media.mime);
      } catch (e) {
        const why = (d.scrub ? d.scrub(e.message) : e.message).slice(0, 250);
        if (e.transcribeKind) {   // модель или ключ недоступны: повторять голосовое бессмысленно, остаётся текст
          await d.botSend(s.chatId, 'Расшифровка голоса сейчас недоступна: ' + why + '\nГолосовые повторять не нужно. Пришли мысль текстом: она пойдёт как есть.');
          return true;
        }
        s.voiceFails = (s.voiceFails || 0) + 1;
        await d.botSend(s.chatId, 'Не получилось расшифровать: ' + why + (s.voiceFails >= 2 ? '\nЭто уже второй раз подряд. Пришли мысль текстом: она пойдёт как есть.' : '\nСессия открыта: пришли голосовое ещё раз или напиши текстом.'));
        return true;
      }
      s.voiceFails = 0;
      const sec = Number(media.duration) || Math.round((media.size || 0) / 4000);
      const st = dayStats();
      text = String(text || '').trim();
      st.transcriptions += 1; st.transcribedSeconds += sec; st.transcribeCostUsd += sec * 25 / 1e6 * audioPrice() + Math.ceil(text.length / 3) / 1e6 * audioPriceOut();
      if (!text) { await d.botSend(s.chatId, 'В голосовом ничего не расслышал. Пришли ещё раз.'); return true; }
      if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
      s.text = text; s.source = 'voice'; s.prev = null; touch(s);
      try { await saveDraft(s); } catch (e) { log('thought: черновик расшифровки не сохранён', d.scrub ? d.scrub(e.message) : e.message); }
      await showReview(s, s.draftId ? 'Расшифровка сохранена в черновиках: не потеряется при перезапуске.' : '');
    } finally { s.busy = false; }
    return true;
  }

  async function handleMessage(msg) {
    const userId = String(msg.from.id);
    const text = String(msg.text || '').trim();
    const cmd = text.split(/\s|@/)[0].toLowerCase();
    if (cmd === '/thought' || text.replace(/\uFE0F/g, '') === BUTTON_TEXT) return start(msg);   // команда или постоянная кнопка клавиатуры бота
    const s = liveSession(userId);
    if (!s) return false;
    if (cmd === '/cancel') { await cancel(s, null, false); return true; }
    if (text.startsWith('/')) return false;                  // остальные команды работают как всегда, сессия остаётся
    if (s.busy) { await d.botSend(s.chatId, 'Подожди секунду, обрабатываю предыдущее.'); return true; }
    touch(s);
    const media = d.voiceMedia(msg);
    if (s.step === 'wait') {
      if (media) return intakeVoice(s, msg, media);
      if (!text) return false;
      if (text.length > MAX_TEXT) { await d.botSend(s.chatId, `Слишком длинно для быстрой мысли: ${text.length} из ${MAX_TEXT} знаков. Для длинного текста есть обычный путь.`); return true; }
      s.text = text; s.source = 'text'; s.prev = null;
      await showReview(s, 'Принял.');
      return true;
    }
    if (s.step === 'edit') {
      if (!text) { await d.botSend(s.chatId, 'Пришли исправленный текст сообщением.'); return true; }
      if (text.length > MAX_TEXT) { await d.botSend(s.chatId, `Слишком длинно: ${text.length} из ${MAX_TEXT} знаков.`); return true; }
      s.prev = s.text; s.text = text;
      if (s.draftId) await d.schedUpdate(s.draftId, { text: stripSignature(text) }).catch(e => log('thought: правка черновика', e.message));
      await showReview(s, 'Текст заменён. Это твоя правка, AI не вызывался.');
      return true;
    }
    if (s.step === 'time') {
      const r = parseManualTime(text, now());
      if (r.error) { await d.botSend(s.chatId, r.error); return true; }
      await askConfirm(s, 'manual', r.ms);
      return true;
    }
    await d.botSend(s.chatId, 'Сейчас открыта мысль: нажми кнопку под ней. Чтобы заменить текст, нажми «Править текст». Новая мысль: /thought.');
    return true;
  }

  // ── Подтверждение времени и публикации ──
  async function askConfirm(s, kind, ms, ctx) {
    s.step = 'confirm';
    if (kind === 'now') {
      s.pending = { kind: 'now' };
      return show(s, `Опубликовать в канал прямо сейчас?\n\n${html(withSignature(s.text))}`, kb([[cb('Да, публикую', 'ok', s)], [cb('Назад', 'bk', s)]]), ctx);
    }
    let local, extra = '';
    if (kind === 'auto') {
      let r;
      try { r = await d.vii.slot({ count: 1 }); } catch (e) { s.step = 'review'; return show(s, 'Не получилось найти окно: ' + esc((d.scrub ? d.scrub(e.message) : e.message).slice(0, 200)) + '\nМожно указать время вручную.', reviewKb(s), ctx); }
      const first = (r.slots || [])[0];
      if (!first) { s.step = 'review'; return show(s, 'В ближайшие 14 дней нет свободного окна. Укажи время вручную.', reviewKb(s), ctx); }
      s.pending = { kind: 'auto', iso: first.iso };
      local = first.local;
      extra = 'Время подобрано без пересечений: интервал не меньше 120 минут, окно 09:00-20:00. Оно может сдвинуться, если окно успеют занять.';
    } else {
      let busy = [];
      try { busy = await d.vii.busyTimes([]); } catch (e) { log('thought: занятое время недоступно', e.message); }
      const rules = d.vii.rules();
      const conf = slots.conflictsAt(ms, busy, rules.intervalMin);
      const inWin = slots.inWindow(ms, rules);
      s.pending = { kind: 'manual', iso: new Date(ms).toISOString(), conflicts: conf.length };
      local = d.formatWarsaw(new Date(ms).toISOString());
      if (conf.length) extra += `Внимание: рядом уже есть публикация (${conf.slice(0, 3).map(x => d.formatWarsaw(new Date(x).toISOString())).join('; ')}), интервал меньше ${rules.intervalMin} минут. Другие публикации не переносятся.\n`;
      if (!inWin) extra += 'Время вне окна 09:00-20:00, ручное время всё равно принимается.\n';
      if (!extra) extra = 'Конфликтов с другими публикациями нет.';
    }
    return show(s, `Поставить в очередь на ${local} (Варшава)?\n${extra}\n\n${html(withSignature(s.text))}`, kb([[cb('Поставить', 'ok', s)], [cb('Другое время', 'mt', s), cb('Назад', 'bk', s)]]), ctx);
  }

  async function commit(s, ctx) {
    const p = s.pending;
    if (!p || s.done) return;
    const final = withSignature(s.text);
    d.assertPostText(final);
    const key = `vii-thought-${s.sid}-${sha(final)}-${p.kind}${p.iso ? '-' + sha(p.iso) : ''}`;
    const when = p.kind === 'now' ? 'now' : p.kind === 'auto' ? 'auto' : p.iso;
    const res = await d.vii.schedule({ key, text: final, when, kind: 'thought' });
    if (p.kind === 'now' && res.status && res.status !== 'published') {
      throw Object.assign(new Error(res.error || ('Публикация не прошла: ' + res.status)), { keepSession: true });
    }
    s.done = true;
    await dropDraft(s);
    sessions.delete(s.userId);
    if (p.kind === 'now') return show(s, 'Опубликовано.' + (res.link ? '\n' + res.link : ''), undefined, ctx);
    return show(s, `Поставлено на ${res.local} (Варшава).` + (res.duplicate ? '\nЭта постановка уже была сделана, второй записи нет.' : '') +
      (res.conflicts && res.conflicts.length ? '\nРядом есть другие публикации, они не тронуты.' : '') + '\nУправлять: /scheduled', undefined, ctx);
  }

  // ── Правка моделью ──
  async function runAi(s, mode, ctx, answer) {
    if (!MODES[mode]) return answer('Неизвестный режим');
    if (editsToday(s.userId) >= aiLimit()) return answer(`Суточный предел правок исчерпан: ${aiLimit()}. Текст можно править руками.`, true);
    if (typeof d.aiConfigured === 'function' && !d.aiConfigured()) return answer('Правка моделью не настроена: нет ключа Anthropic.', true);
    s.busy = true;
    await answer(`Правлю: ${MODES[mode]}…`);
    await show(s, `Правлю моделью (${MODES[mode]}), около 10-20 секунд…\n\n${html(withSignature(s.text))}`, undefined, ctx);
    try {
      const out = await d.vii.edit({ text: stripSignature(s.text), mode });
      const u = out.usage || {};
      const st = dayStats();
      st.edits[s.userId] = (st.edits[s.userId] || 0) + 1;
      const cost = ((u.input_tokens || 0) * priceIn() + (u.output_tokens || 0) * priceOut()) / 1e6;
      st.editTokensIn += u.input_tokens || 0; st.editTokensOut += u.output_tokens || 0; st.editCostUsd += cost;
      const before = stripSignature(s.text);
      const after = stripSignature(out.text);
      const warns = [];
      const added = [..._nums(after)].filter(x => !_nums(before).has(x));
      if (added.length) warns.push('Модель добавила числа, которых не было: ' + added.join(', ') + '. Проверь или верни прежний текст.');
      s.prev = s.text; s.text = after;
      if (s.draftId) await d.schedUpdate(s.draftId, { text: after }).catch(e => log('thought: правка черновика', e.message));
      await showReview(s, `Готово: ${AI_NOTE[mode]} (${money(cost)}).${warns.length ? '\n' + warns.join('\n') : ''}`, ctx);
    } catch (e) {
      await show(s, 'Правка не выполнена: ' + esc((d.scrub ? d.scrub(e.message) : e.message).slice(0, 250)) + '\nТекст не изменён, расход не списан.\n\n' + html(withSignature(s.text)), reviewKb(s), ctx);
      s.step = 'review';
    } finally { s.busy = false; }
  }

  // ── Кнопки ──
  async function handleCallback(q) {
    const answer = (text, alert = false) => d.tgApi('answerCallbackQuery', { callback_query_id: q.id, text, show_alert: alert }).catch(() => {});
    const userId = String(q.from.id);
    if (!d.allowed().includes(userId)) return answer('Нет доступа', true);
    const parts = String(q.data || '').split(':');            // th:<act>[:arg]:<sid>
    const sid = parts[parts.length - 1];
    const act = parts[1];
    const arg = parts.length === 4 ? parts[2] : undefined;
    const s = liveSession(userId);
    const ctx = q.message ? { message_id: q.message.message_id } : null;
    if (!s || s.sid !== sid) return answer('Сессия закрыта или устарела. Начни заново: /thought', true);
    if (s.done) return answer('Это уже сделано.');
    if (s.busy) return answer('Уже выполняю, подожди секунду.');
    touch(s);
    try {
      switch (act) {
        case 'cx': await answer('Отменяю…'); return cancel(s, ctx, false);
        case 'bk': await answer('Назад'); return showReview(s, '', ctx);
        case 'u': { if (s.prev === null || s.prev === undefined) return answer('Нечего возвращать'); const cur = s.text; s.text = s.prev; s.prev = cur; if (s.draftId) await d.schedUpdate(s.draftId, { text: stripSignature(s.text) }).catch(() => {}); await answer('Вернул'); return showReview(s, 'Вернул прежний текст.', ctx); }
        case 'ed': await answer('Жду текст'); s.step = 'edit'; return show(s, 'Пришли исправленный текст одним сообщением, он заменит этот. Подпись добавится сама.\n\n' + html(withSignature(s.text)), kb([[cb('Назад', 'bk', s)]]), ctx);
        case 'mt': await answer('Жду время'); s.step = 'time'; return show(s, 'Напиши время публикации: 12.12 14:30 или «завтра 14:30» (Варшава).', kb([[cb('Назад', 'bk', s)]]), ctx);
        case 'np': await answer('Проверь и подтверди'); return askConfirm(s, 'now', null, ctx);
        case 'nq': s.busy = true; try { await answer('Ищу окно…'); return await askConfirm(s, 'auto', null, ctx); } finally { s.busy = false; }
        case 'a': return runAi(s, arg, ctx, answer);
        case 'sv': {
          s.busy = true;
          try { await answer('Сохраняю…'); await saveDraft(s); } finally { s.busy = false; }
          return showReview(s, 'Черновик сохранён. Он не занимает окон и не в очереди. Открыть позже: /thought → «Сохранённые черновики».', ctx);
        }
        case 'dl': {
          await answer('Открываю');
          if (!s.drafts.length) return show(s, 'Сохранённых черновиков нет.', kb([[cb('Отмена', 'cx', s)]]), ctx);
          const rows = s.drafts.slice(0, 8).map((x, i) => [cb(`${i + 1}. ${String(x.text).replace(/\s+/g, ' ').slice(0, 45)}`, 'o', s, i)]);
          rows.push([cb('Отмена', 'cx', s)]);
          return show(s, 'Сохранённые черновики. Выбери, какой открыть:', kb(rows), ctx);
        }
        case 'o': {
          const x = s.drafts[Number(arg)];
          if (!x) return answer('Черновик не найден', true);
          s.text = x.text; s.source = 'text'; s.draftId = x.id; s.prev = null;
          await answer('Открыл'); return showReview(s, 'Черновик открыт.', ctx);
        }
        case 'ok': {
          s.busy = true;                                     // до первого await: второе нажатие уже видит занятость
          try { await answer('Выполняю…'); await commit(s, ctx); }
          catch (e) {
            const msg = (d.scrub ? d.scrub(e.message) : e.message).slice(0, 300);
            s.step = 'review'; s.pending = null;
            await show(s, `Не получилось: ${esc(msg)}\nТекст сохранён в сессии, повтор безопасен: дубля не будет.\n\n${html(withSignature(s.text))}`, reviewKb(s), ctx);
          } finally { s.busy = false; }
          return;
        }
        default: return answer('Неизвестное действие');
      }
    } catch (e) {
      log('thought callback', d.scrub ? d.scrub(e.message) : e.message);
      return answer('Не получилось: ' + String(d.scrub ? d.scrub(e.message) : e.message).slice(0, 150), true);
    }
  }

  return { handleMessage, handleCallback, usage: getUsage, _state: { sessions, usage } };
}

module.exports = createThought;
module.exports.withSignature = withSignature;
module.exports.stripSignature = stripSignature;
module.exports.parseManualTime = parseManualTime;
module.exports.SIGNATURE = SIGNATURE;
module.exports.BUTTON_TEXT = BUTTON_TEXT;
module.exports.DRAFT_STATUS = DRAFT_STATUS;
