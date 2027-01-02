'use strict';
// Закрытый API для VII: постановка материалов в существующую очередь Post Bot, поиск свободного окна, просмотр и действия над очередью.
// Своей очереди и своего планировщика здесь нет: строки лежат в той же базе Notion, публикует тот же schedulerTick.
// Доступ только по заголовку Authorization: Bearer VII_API_SECRET (отдельный секрет, не токен бота и не секрет голосов).
const crypto = require('crypto');
const slots = require('./slots');
const queuePlan = require('./queue-plan');
const postParts = require('./post-parts');

const KEY_RE = /^[A-Za-z0-9:_.\-]{8,120}$/;
const KINDS = ['news', 'thought', 'author', 'other'];
const BODY_LIMIT = 30 * 1024 * 1024; // альбом до 10 фото в base64 плюс текст
const RECENT_TTL_MS = 10 * 60 * 1000;
const RESERVE_TTL_MS = 3 * 60 * 1000;

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

// Оборванная запись из нескольких частей продолжается всегда: если прогресс не записался, повтор отправит первую часть, а записанные части не дублируются
function resumableParts(row, m) {
  return postParts.hasProgress(m) || postParts.splitParts(String(row.text || '')).length > 1;
}

function createViiApi(deps) {
  const d = deps;
  const now = d.now || (() => Date.now());
  const log = d.log || (() => {});

  // Очередность постановок: одна за другой, чтобы два материала не получили одно окно
  let chain = Promise.resolve();
  const locked = fn => { const run = chain.then(fn, fn); chain = run.then(() => {}, () => {}); return run; };
  // Те же ключи, что уже обрабатываются: параллельный повтор ждёт первый запрос и получает тот же ответ
  const inflight = new Map();
  // Недавно созданные строки (ключ -> ответ): Notion после создания может не сразу отдать строку в запросе
  const recent = new Map();
  // Только что занятое время: пока Notion не отдаёт новую строку, окно всё равно считается занятым
  const reserved = [];
  // Моменты фактических публикаций в канал, виденные этим процессом (любым путём: очередь, «сразу», /thought)
  const posted = [];
  // Применённые планы переноса (planId -> результат): повторное применение того же плана не меняет очередь второй раз
  const appliedPlans = new Map();
  const APPLIED_TTL_MS = 30 * 60 * 1000;

  const rules = () => ({
    intervalMin: Number(d.env.VII_SLOT_INTERVAL_MIN) > 0 ? Number(d.env.VII_SLOT_INTERVAL_MIN) : 120,
    windowStart: d.env.VII_WINDOW_START || '09:00',
    windowEnd: d.env.VII_WINDOW_END || '20:00',
    tz: 'Europe/Warsaw',
  });

  function noteChannelPost(ms = now()) { posted.push(ms); if (posted.length > 50) posted.shift(); }

  function gc() {
    const t = now();
    for (const [k, v] of recent) if (t - v.at > RECENT_TTL_MS) recent.delete(k);
    for (let i = reserved.length - 1; i >= 0; i--) if (t - reserved[i].at > RESERVE_TTL_MS) reserved.splice(i, 1);
    for (const [k, v] of appliedPlans) if (t - v.at > APPLIED_TTL_MS) appliedPlans.delete(k);
  }

  let propsOk = false;
  async function ensureProps() {
    if (propsOk) return;
    await d.notionReq('PATCH', `/v1/data_sources/${d.scheduleDsId}`, { properties: { 'Ключ VII': { rich_text: {} }, 'Данные VII': { rich_text: {} } } });
    propsOk = true;
  }

  const metaOf = row => { try { return JSON.parse(row.viiMeta || '{}') || {}; } catch { return {}; } };

  async function findByKey(key) {
    const rows = await d.schedQuery({ property: 'Ключ VII', rich_text: { equals: key } }, 5);
    return rows[0] || null;
  }

  // Занятое время: очередь Notion (запланированные, публикуются, недавно вышедшие), свежие резервы, публикации этого процесса, внешнее от VII
  // Длинная публикация из нескольких частей: сколько частей, сколько вышло и id всех вышедших сообщений (VII по ним связывает части в аналитике)
  function partsView(row, m) {
    const total = row.text ? postParts.splitParts(row.text).length : 0;
    if (total < 2) return {};
    const prog = postParts.progressOf(m);
    return { parts: total, partsSent: prog.sent.filter((a, i) => a.length && !(i === 0 && prog.photoOnly)).length, messageIds: postParts.flatIds(prog), partMessages: prog.sent, uncertainPart: prog.pending === null ? null : prog.pending + 1 };
  }

  async function busyTimes(extra) {
    const r = rules();
    const since = new Date(now() - r.intervalMin * 60000).toISOString();
    const rows = await d.schedQuery({ or: [
      d.statusIs('scheduled'), d.statusIs('publishing'),
      { and: [d.statusIs('published'), { property: 'Publish At', date: { on_or_after: since } }] },
    ] }, 100);
    gc();
    const busy = rows.filter(x => x.publishAt).map(x => Date.parse(x.publishAt));
    for (const x of reserved) busy.push(x.ms);
    for (const ms of posted) busy.push(ms);
    for (const e of (extra || [])) { const ms = Date.parse(e); if (Number.isFinite(ms)) busy.push(ms); }
    return busy;
  }

  const extraOf = body => (Array.isArray(body.extraBusy) ? body.extraBusy.slice(0, 500) : []);

  function view(row, extra = {}) {
    const m = metaOf(row);
    const c = queuePlan.classify(row, { inFlight: d.schedInFlight });
    return {
      id: row.id, status: row.status, publishAt: row.publishAt, local: row.publishAt ? d.formatWarsaw(row.publishAt) : '', created: row.created || null,
      kind: m.kind || null, auto: !!m.auto, key: row.viiKey || null, link: row.link || null, error: row.error || '',
      ...partsView(row, m),
      priority: c.priority, movable: c.movable, protectedReason: c.protectedReason,
      ...extra,
    };
  }

  // ── Постановка ──
  async function schedule(body) {
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw d.httpError(400, 'Ключ постановки: 8-120 знаков, буквы, цифры и : _ . -');
    const text = String(body.text || '');
    d.assertPostText(text);
    const kind = KINDS.includes(body.kind) ? body.kind : 'other';
    const when = body.when === undefined ? 'auto' : body.when;
    if (when !== 'auto' && when !== 'now' && !Number.isFinite(Date.parse(when))) throw d.httpError(400, 'when: auto, now или время в формате ISO');
    const hash = sha(text);
    // Кнопки под постом: до 6 штук, только https. Хранятся в «Данные VII» вместе с остальными данными записи
    const buttons = (Array.isArray(body.buttons) ? body.buttons : []).map(b => ({ text: String((b && b.text) || '').trim().slice(0, 60), url: String((b && b.url) || '').trim() }));
    if (buttons.length > 6 || buttons.some(b => !b.text || !/^https?:\/\/\S+$/.test(b.url) || b.url.length > 200)) throw d.httpError(400, 'Кнопки: не больше 6, у каждой подпись и ссылка https');

    const prior = inflight.get(key);
    if (prior) { const r = await prior; return { ...r, duplicate: true }; }

    const job = (async () => {
      const lockedResult = await locked(async () => {
        gc();
        // Свойства «Ключ VII» и «Данные VII» должны существовать до поиска по ключу: фильтр по отсутствующему свойству Notion отклоняет (400)
        await ensureProps();
        const cached = recent.get(key);
        let found = cached ? cached.row : await findByKey(key); // сбой чтения очереди: ошибка, не повторное создание
        // Запись из памяти могла уже измениться (отменена, опубликована): показываем её фактическое состояние
        if (cached) found = await d.schedGet(found.id).catch(() => found);
        if (found) {
          const m = metaOf(found);
          if (m.h && m.h !== hash) throw d.httpError(409, 'Этот ключ уже использован для другого текста. Нужен новый ключ.');
          // Длинная публикация оборвалась на середине: тот же ключ продолжает с неотправленной части, вышедшие не дублируются
          return { row: found, duplicate: true, resume: found.status === 'failed' && resumableParts(found, m) && postParts.progressOf(m).pending === null };
        }
        const r = rules();
        let ms, conflicts = [];
        if (when === 'now') ms = now();
        else if (when === 'auto') {
          const s = slots.nextSlot({ ...r, nowMs: now(), busy: await busyTimes(extraOf(body)) });
          if (!s) throw d.httpError(409, 'В ближайшие 14 дней нет свободного окна. Укажи время вручную.');
          ms = s.ms;
        } else {
          ms = Date.parse(when);
          if (ms < now() + 60000) throw d.httpError(400, 'Время уже прошло или наступит меньше чем через минуту');
          if (ms > now() + 366 * 24 * 3600 * 1000) throw d.httpError(400, 'Можно планировать не дальше чем на год вперёд');
          conflicts = slots.conflictsAt(ms, await busyTimes(extraOf(body)), r.intervalMin).map(x => new Date(x).toISOString());
        }
        const owner = d.ownerId();
        if (!owner) throw d.httpError(503, 'Нет TELEGRAM_ALLOWED_USER_IDS: некому быть владельцем записи');
        const extraProps = {
          'Ключ VII': { rich_text: [{ type: 'text', text: { content: key } }] },
          'Данные VII': { rich_text: [{ type: 'text', text: { content: JSON.stringify({ kind, auto: when === 'auto' || body.auto === true, h: hash, ...(buttons.length ? { buttons } : {}) }) } }] },
        };
        const row = await d.schedCreate(text, new Date(ms).toISOString(), owner, body.askButton === true, body.imageDataUrls || body.imageDataUrl || null, extraProps);
        reserved.push({ ms, at: now() });
        recent.set(key, { row, at: now() });
        return { row, duplicate: false, conflicts, immediate: when === 'now' };
      });
      let { row } = lockedResult;
      let out = view(row, { duplicate: lockedResult.duplicate, conflicts: lockedResult.conflicts || [] });
      // После публикации длинной записи перечитываем её: в ответе нужны id вышедших сообщений и число частей
      const withParts = async (o) => { const fresh = await d.schedGet(row.id).catch(() => null); return fresh ? { ...o, ...partsView(fresh, metaOf(fresh)) } : o; };
      if (lockedResult.immediate && !lockedResult.duplicate) {
        const r = await d.runScheduledPost(row, { checkStale: false, notify: false });
        out = await withParts({ ...out, status: r.status, link: r.link || null, error: r.error || '' });
      } else if (lockedResult.resume && !d.schedInFlight.has(row.id)) {
        const r = await d.runScheduledPost(row, { checkStale: false, notify: false });
        out = await withParts({ ...out, status: r.status, link: r.link || null, error: r.error || '' });
      } else if (lockedResult.duplicate && row.status === 'scheduled' && when === 'now' && Date.parse(row.publishAt) <= now() + 60000 && !d.schedInFlight.has(row.id)) {
        // Повтор «сейчас» после обрыва: запись создана, публикация могла не начаться. Если метка осталась scheduled, довести до конца
        const r = await d.runScheduledPost(row, { checkStale: false, notify: false });
        out = { ...out, status: r.status, link: r.link || null, error: r.error || '' };
      }
      return { ok: true, ...out };
    })();

    inflight.set(key, job);
    try { return await job; } finally { inflight.delete(key); }
  }

  // ── План переноса при конфликтах (только чтение, ничего не меняет) ──
  // Двигаются только автоматические новости и мысли; ручное время, авторские материалы и записи не из VII остаются на месте.
  async function planState(body) {
    const r = rules();
    const since = new Date(now() - r.intervalMin * 60000).toISOString();
    const rows = await d.schedQuery({ or: [
      d.statusIs('scheduled'), d.statusIs('publishing'),
      { and: [d.statusIs('published'), { property: 'Publish At', date: { on_or_after: since } }] },
    ] }, 100);
    gc();
    const fixed = [];
    for (const x of rows) if (x.publishAt && (x.status === 'publishing' || x.status === 'published')) fixed.push({ ms: Date.parse(x.publishAt), source: x.status });
    for (const x of reserved) fixed.push({ ms: x.ms, source: 'recent' });
    for (const ms of posted) fixed.push({ ms, source: 'recent' });
    for (const e of extraOf(body)) { const ms = Date.parse(e); if (Number.isFinite(ms)) fixed.push({ ms, source: 'channel' }); }
    return queuePlan.buildPlan(rows, fixed, { nowMs: now(), rules: r, inFlight: d.schedInFlight, formatLocal: d.formatWarsaw });
  }

  async function plan(body) { return { ok: true, ...(await planState(body || {})) }; }

  // Применение плана переноса. Только то, что автор увидел и подтвердил: перед записью план считается заново, и если очередь
  // с тех пор изменилась (другое время, новая запись, отмена), ничего не применяется. Повтор того же плана ничего не меняет.
  async function planApply(body) {
    const planId = String(body.planId || '');
    if (!/^[0-9a-f]{16}$/.test(planId)) throw d.httpError(400, 'planId: идентификатор плана из предпросмотра');
    const moves = Array.isArray(body.moves) ? body.moves : [];
    if (!moves.length) throw d.httpError(400, 'Нет переносов для применения');
    if (moves.length > 50) throw d.httpError(400, 'Слишком много переносов за раз');
    const norm = moves.map(m => {
      const from = Date.parse(m && m.from), to = Date.parse(m && m.to);
      if (!m || !/^[0-9a-f-]{32,40}$/i.test(String(m.id || '')) || !Number.isFinite(from) || !Number.isFinite(to)) throw d.httpError(400, 'Некорректный перенос: нужны id, from и to');
      if (new Set(moves.map(x => x.id)).size !== moves.length) throw d.httpError(400, 'Одна запись дважды в плане');
      return { id: String(m.id), from, to };
    });
    return locked(async () => {
      gc();
      const prev = appliedPlans.get(planId);
      if (prev) return { ok: true, duplicate: true, results: prev.results };
      const rows = [];
      for (const m of norm) {
        let row;
        try { row = await d.schedGet(m.id); } catch { throw d.httpError(404, 'Запись плана не найдена или очередь недоступна'); }
        rows.push(row);
      }
      const view1 = (m, row) => ({ id: m.id, from: new Date(m.from).toISOString(), to: new Date(m.to).toISOString(), fromLocal: d.formatWarsaw(new Date(m.from).toISOString()), toLocal: d.formatWarsaw(new Date(m.to).toISOString()), kind: metaOf(row).kind || null });
      // Уже применён (повтор после перезапуска или спустя время): все записи стоят на новых местах
      if (rows.every((row, i) => row.status === 'scheduled' && Date.parse(row.publishAt) === norm[i].to)) {
        return { ok: true, duplicate: true, results: norm.map((m, i) => view1(m, rows[i])) };
      }
      const fresh = await planState(body);
      const key = m => `${m.id}|${m.from}|${m.to}`;
      const freshKeys = new Set(fresh.moves.map(m => `${m.id}|${Date.parse(m.from)}|${Date.parse(m.to)}`));
      const same = fresh.planId === planId && norm.length === fresh.moves.length && norm.every(m => freshKeys.has(key(m)));
      if (!same) throw d.httpError(409, 'Очередь изменилась с момента предпросмотра. Ничего не перенесено: обнови план и подтверди заново.');
      for (let i = 0; i < norm.length; i++) {
        const row = rows[i], m = norm[i];
        if (String(row.owner) !== String(d.ownerId())) throw d.httpError(403, 'Запись принадлежит не владельцу канала');
        if (row.status !== 'scheduled' || Date.parse(row.publishAt) !== m.from) throw d.httpError(409, 'Запись уже изменилась. Ничего не перенесено: обнови план.');
        if (d.schedInFlight.has(row.id)) throw d.httpError(409, 'Запись публикуется прямо сейчас. Ничего не перенесено: обнови план.');
        if (!queuePlan.classify(row, { inFlight: d.schedInFlight }).movable) throw d.httpError(409, 'Эту запись автоматически переносить нельзя (ручное время, авторский материал или запись не из VII).');
      }
      const done = [];
      try {
        for (let i = 0; i < norm.length; i++) {
          await d.schedUpdate(rows[i].id, { publishAt: new Date(norm[i].to).toISOString() });
          done.push(i);
          reserved.push({ ms: norm[i].to, at: now() });
        }
      } catch (e) {
        for (const i of done) { try { await d.schedUpdate(rows[i].id, { publishAt: new Date(norm[i].from).toISOString() }); } catch { /* вернуть не вышло: покажется в плане как конфликт */ } }
        throw d.httpError(502, 'Перенос не завершён, прежнее время возвращено: ' + (d.scrub ? d.scrub(e.message) : e.message));
      }
      const results = norm.map((m, i) => view1(m, rows[i]));
      appliedPlans.set(planId, { at: now(), results });
      return { ok: true, duplicate: false, results };
    });
  }

  async function slot(body) {
    const r = rules();
    const count = Math.min(Math.max(Number(body.count) || 1, 1), 3);
    const busy = await busyTimes(extraOf(body));
    const out = slots.nextSlots({ ...r, nowMs: now(), busy }, count);
    return { ok: true, rules: r, slots: out.map(s => ({ iso: s.iso, local: d.formatWarsaw(s.iso) })) };
  }

  async function queue() {
    const cutoff = now() - 7 * 24 * 3600 * 1000;
    const rows = await d.schedQuery({ or: [d.statusIs('scheduled'), d.statusIs('publishing'), d.statusIs('failed'), d.statusIs('missed'), d.statusIs('published')] }, 100);
    const items = rows
      .filter(x => x.status === 'scheduled' || x.status === 'publishing' || (x.publishAt && Date.parse(x.publishAt) >= cutoff))
      .map(x => view(x, { text: x.text, askButton: x.askButton, hasImage: !!x.imageUrl, imageUrl: x.imageUrl || null, type: x.type || null }));
    return { ok: true, rules: rules(), items };
  }

  async function queueAction(body) {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{32,40}$/i.test(id)) throw d.httpError(400, 'Некорректный id');
    const action = body.action;
    if (!['cancel', 'reschedule', 'publish', 'edit'].includes(action)) throw d.httpError(400, 'Неизвестное действие');
    let row;
    try { row = await d.schedGet(id); } catch { throw d.httpError(404, 'Запись не найдена или очередь недоступна'); }
    if (String(row.owner) !== String(d.ownerId())) throw d.httpError(403, 'Запись принадлежит не владельцу канала');
    const resumable = action === 'publish' && row.status === 'failed' && resumableParts(row, metaOf(row));
    if (row.status !== 'scheduled' && !resumable) throw d.httpError(409, `Запись уже не в очереди: ${row.status}`);
    if (d.schedInFlight.has(row.id)) throw d.httpError(409, 'Запись публикуется прямо сейчас');
    if (action === 'cancel') { await d.schedUpdate(row.id, { status: 'cancelled' }); return { ok: true, status: 'cancelled' }; }
    if (action === 'edit') { d.assertPostText(body.text); await d.schedUpdate(row.id, { text: body.text }); return { ok: true, status: 'scheduled' }; }
    if (action === 'publish') {
      // Результат отправки одной из частей неизвестен: вслепую не повторяем, нужно решение автора после проверки канала
      const prog = postParts.progressOf(metaOf(row));
      if (row.status === 'failed' && prog.pending !== null) {
        const n = prog.pending + 1;
        if (body.resolve !== 'not_sent' && body.resolve !== 'sent') {
          throw d.httpError(409, `Результат отправки части ${n} неизвестен: она могла выйти в канал. Проверь канал и подтверди: resolve = not_sent (части в канале нет) или sent с messageId (часть вышла)`);
        }
        const m = { ...metaOf(row), pending: null };
        if (body.resolve === 'sent') {
          const mid = Number(body.messageId);
          if (!Number.isInteger(mid) || mid <= 0) throw d.httpError(400, 'Для sent нужен messageId сообщения в канале');
          const sent = prog.sent.map(a => a.slice());
          if (prog.photoOnly && sent.length) { sent[0].push(mid); m.photoOnly = false; }
          else sent[prog.pending] = [mid];
          m.sent = sent;
        }
        const j = JSON.stringify(m);
        if (j.length > 1800) throw d.httpError(400, 'Прогресс не помещается в запись очереди');
        await d.schedUpdate(row.id, { viiMeta: j });
        row.viiMeta = j;
      }
      const r = await d.runScheduledPost(row, { checkStale: false, notify: false });
      if (r.status === 'busy') throw d.httpError(409, 'Запись уже публикуется');
      if (r.status !== 'published') throw d.httpError(502, `Не удалось опубликовать: ${r.error}`);
      return { ok: true, status: 'published', link: r.link || null };
    }
    // reschedule: время вручную или ближайшее окно (сама запись не считается занятой)
    return locked(async () => {
      const r = rules();
      let ms;
      if (body.when === 'auto') {
        const busy = (await busyTimes(extraOf(body))).filter(x => x !== Date.parse(row.publishAt));
        const s = slots.nextSlot({ ...r, nowMs: now(), busy });
        if (!s) throw d.httpError(409, 'В ближайшие 14 дней нет свободного окна');
        ms = s.ms;
      } else {
        ms = Date.parse(body.when);
        if (!Number.isFinite(ms) || ms < now() + 60000 || ms > now() + 366 * 24 * 3600 * 1000) throw d.httpError(400, 'Некорректное время');
      }
      // Время, выбранное вручную, защищает запись от автоматического переноса
      const upd = { publishAt: new Date(ms).toISOString() };
      if (row.viiKey && body.when !== 'auto') upd.viiMeta = JSON.stringify({ ...metaOf(row), auto: false });
      await d.schedUpdate(row.id, upd);
      reserved.push({ ms, at: now() });
      return { ok: true, status: 'scheduled', publishAt: new Date(ms).toISOString(), local: d.formatWarsaw(new Date(ms).toISOString()) };
    });
  }

  // ── Правка текста моделью (по кнопке, один вызов) ──
  // Платная операция. Модель получает готовый текст и режим, возвращает текст и фактический расход токенов (его учитывает AI Cost Control в VII).
  const EDIT_MODES = {
    fix: 'ИСПРАВИТЬ ОШИБКИ: только орфография, пунктуация, опечатки и явные грамматические ошибки. Формулировки, порядок и смысл не менять.',
    edit: 'ОТРЕДАКТИРОВАТЬ: убрать повторы и воду, выровнять ритм. Смысл, факты и позицию автора не менять, новых утверждений не добавлять.',
    sharper: 'СДЕЛАТЬ ОСТРЕЕ: формулировки точнее и жёстче. Позицию автора не усиливать сверх сказанного, новых фактов и утверждений не добавлять.',
    expand: 'РАЗВИТЬ: продолжить мысль автора ещё на два или три предложения глубже, опираясь только на то, что уже сказано в тексте: следствие, механика, возражение к самой себе. Не выдумывать ни фактов, ни чисел, ни имён, ни историй, ни личного опыта, ни примеров из практики. Если опереться не на что, оставить текст почти без изменений. Без вывода-морали и вопроса к читателям.',
    format: 'ОФОРМИТЬ ПОСТ: менять только визуальную структуру. Расставить абзацы (пустая строка между абзацами), выделить **жирным** главную мысль и ключевые слова или фразы (не больше пяти или шести выделений на весь пост), длинную цитату оформить строками с ">" в начале. Слова, числа, факты, порядок предложений, формулировки и знаки препинания автора не менять, ничего не добавлять и не удалять. Прямую речь не трогать.',
    voice: 'ОЧИСТИТЬ РЕЧЬ: это расшифровка голосового. Убрать слова-паразиты, повторы, оговорки и оборванные фразы, расставить знаки препинания и абзацы. Лексику, интонацию и порядок мыслей автора сохранить, смысл не менять, ничего не добавлять.',
  };
  const EDIT_RULES = `Ты редактор Telegram-постов Дмитрия Скакунова (iGaming, sportsbook). Ты получаешь готовый пост и один режим правки. Верни ТОЛЬКО текст поста, без пояснений и вариантов.
Жёсткие правила:
- Не добавляй фактов, чисел, имён, цитат, сроков и личного опыта, которых нет в тексте. Если чего-то не хватает, оставь как есть.
- Служебные строки не трогать: лейбл рубрики (первая строка с эмодзи), хэштег, подпись // D.S. //, пустые строки вокруг них.
- Ссылки вида [текст](адрес) переноси символ в символ.
- Жирный **...** оставляй на тех же фразах, если они не правятся.
- Без тире как знака препинания, без маркированных списков, процент знаком %, без буквы «ё».
- Профессиональные термины и английские сокращения (GGR, NGR, ARPU, LTV, CPA и подобные) не исправляй и не переводи.
- Не добавляй вступлений, выводов, вопросов к читателям и призывов подписаться.`;

  async function edit(body) {
    const text = String(body.text || '');
    if (!text.trim()) throw d.httpError(400, 'Пустой текст');
    if (text.length > 8000) throw d.httpError(400, 'Текст длиннее 8000 знаков');
    const mode = String(body.mode || '');
    if (!EDIT_MODES[mode]) throw d.httpError(400, 'mode: fix, edit, sharper, expand, format или voice');
    if (typeof d.aiEdit !== 'function') throw d.httpError(503, 'Правка моделью не настроена: нет ключа Anthropic');
    const r = await d.aiEdit(`${EDIT_RULES}\n\nРЕЖИМ: ${EDIT_MODES[mode]}`, text, 3000);
    if (!r || !r.text) throw d.httpError(502, 'Модель не вернула текст');
    return { ok: true, text: String(r.text).trim(), mode, usage: r.usage || null };
  }

  // ── Threads: та же база расписания (статусы t_*), публикует тот же threadsTick ──
  const TH_STATUSES = ['t_scheduled', 't_publishing', 't_published', 't_failed', 't_missed', 't_cancelled'];
  const TH_DAYS = 14;
  const threads = () => {
    if (!d.threads) throw d.httpError(503, 'Threads в Post Bot не подключен');
    return d.threads;
  };
  const thView = row => ({
    id: row.id, text: row.text, status: String(row.status).replace(/^t_/, ''), publishAt: row.publishAt,
    link: row.link || null, error: row.error || '', vii: !!row.viiKey,
  });
  const thTime = when => {
    if (when === 'now') return new Date(now()).toISOString();
    const ms = Date.parse(String(when || ''));
    if (!Number.isFinite(ms)) throw d.httpError(400, 'Время в формате ISO или now');
    if (ms < now() - 60 * 1000) throw d.httpError(400, 'Время уже прошло');
    return new Date(ms).toISOString();
  };

  async function threadsQueue() {
    threads();
    const since = new Date(now() - TH_DAYS * 24 * 3600 * 1000).toISOString();
    const rows = await d.schedQuery({ and: [
      { property: 'Publish At', date: { on_or_after: since } },
      { or: TH_STATUSES.map(s => d.statusIs(s)) },
    ] }, 100);
    return { ok: true, items: rows.filter(r => String(r.owner) === String(d.ownerId())).map(thView) };
  }

  async function threadsSchedule(body) {
    const t = threads();
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw d.httpError(400, 'Ключ постановки: 8-120 знаков, буквы, цифры и : _ . -');
    const text = String(body.text || '').trim();
    if (!text) throw d.httpError(400, 'Пустой текст');
    const len = t.length(text);
    if (len > t.max) throw d.httpError(400, `Пост для Threads длиннее предела: ${len} из ${t.max}`);
    const iso = thTime(body.when);
    return locked(async () => {
      if (!t.configured()) throw d.httpError(503, 'Threads не настроен: задай THREADS_ACCESS_TOKEN в переменных Railway');
      await ensureProps();
      gc();
      const seen = recent.get(key);
      const known = seen ? await d.schedGet(seen.value.id) : await findByKey(key);
      // повтор того же запроса второй записи не создает; отмененную можно поставить заново
      if (known && known.status !== 't_cancelled') return { ok: true, duplicate: true, id: known.id };
      const owner = d.ownerId();
      if (!owner) throw d.httpError(503, 'Нет TELEGRAM_ALLOWED_USER_IDS: некому быть владельцем записи');
      const row = await t.create(text, iso, owner, { 'Ключ VII': { rich_text: [{ type: 'text', text: { content: key } }] } }, body.imageDataUrl || null);
      recent.set(key, { at: now(), value: { id: row.id } });
      return { ok: true, id: row.id };
    });
  }

  async function threadsAction(body) {
    threads();
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{32,40}$/i.test(id)) throw d.httpError(400, 'Некорректный id');
    if (!['cancel', 'reschedule'].includes(body.action)) throw d.httpError(400, 'Неизвестное действие');
    let row;
    try { row = await d.schedGet(id); } catch { throw d.httpError(404, 'Пост не найден или очередь недоступна'); }
    if (String(row.owner) !== String(d.ownerId())) throw d.httpError(403, 'Запись принадлежит не владельцу канала');
    if (!['t_scheduled', 't_missed', 't_failed'].includes(row.status)) throw d.httpError(409, `Пост уже не в очереди: ${String(row.status).replace(/^t_/, '')}`);
    if (d.schedInFlight.has(row.id)) throw d.httpError(409, 'Пост публикуется прямо сейчас');
    if (body.action === 'cancel') await d.schedUpdate(row.id, { status: 't_cancelled' });
    else await d.schedUpdate(row.id, { publishAt: thTime(body.when), status: 't_scheduled', error: '' });
    return { ok: true, id: row.id };
  }

  // ── HTTP ──
  function route(req, res) {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/vii/')) return false;
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const auth = String(req.headers.authorization || '');
    if (!d.secret || !d.safeEqual(auth, 'Bearer ' + d.secret)) { send(403, { ok: false, error: 'forbidden' }); return true; }
    if (url !== '/api/vii/edit' && !d.scheduleConfigured()) { send(503, { ok: false, error: 'Расписание не настроено: нужен NOTION_API_KEY' }); return true; }
    const handlers = {
      'POST /api/vii/edit': edit,
      'POST /api/vii/schedule': schedule,
      'POST /api/vii/slot': slot,
      'POST /api/vii/plan': plan,
      'POST /api/vii/plan-apply': planApply,
      'GET /api/vii/queue': () => queue(),
      'POST /api/vii/queue-action': queueAction,
      'GET /api/vii/threads': () => threadsQueue(),
      'POST /api/vii/threads-schedule': threadsSchedule,
      'POST /api/vii/threads-action': threadsAction,
      'GET /api/vii/thought-usage': () => ({ ok: true, ...(typeof d.thoughtUsage === 'function' ? d.thoughtUsage() : {}) }),
    };
    const h = handlers[req.method + ' ' + url];
    if (!h) { send(404, { ok: false, error: 'not found' }); return true; }
    let raw = '', tooBig = false;
    req.on('data', c => { raw += c; if (raw.length > BODY_LIMIT) { tooBig = true; req.destroy(); } });
    req.on('end', async () => {
      if (tooBig) return;
      try {
        const body = raw ? JSON.parse(raw) : {};
        send(200, await h(body));
      } catch (e) {
        const status = e.httpStatus || (e instanceof SyntaxError ? 400 : 500);
        log('vii-api', url, status, d.scrub ? d.scrub(e.message) : e.message);
        send(status, { ok: false, error: d.scrub ? d.scrub(e.message) : e.message });
      }
    });
    return true;
  }

  // Для /thought в самом боте: те же постановка, окна и правка, без похода через HTTP
  return { route, noteChannelPost, schedule, slot, plan, planApply, edit, ensureProps, busyTimes, rules, editModes: Object.keys(EDIT_MODES), _state: { inflight, recent, reserved, posted } };
}

module.exports = { createViiApi };
