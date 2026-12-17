'use strict';
// Длинная публикация из нескольких сообщений. VII присылает текст частями, разделёнными строкой-маркером PART_MARK.
// Запись очереди остаётся одна: одно время, одна запись в календаре. Части уходят по очереди; прогресс (id отправленных сообщений)
// сохраняется после каждой части, поэтому при сбое повтор продолжает с неотправленной части и уже вышедшие не дублирует.
// Модуль без обращений к Telegram и Notion: отправку и запись прогресса передаёт вызывающий код.

const PART_MARK = '%%PART%%';
const PART_LIMIT = 4096;   // знаков в одном сообщении Telegram после разбора разметки
const MAX_PARTS = 12;
const MARK_RE = new RegExp('\\r?\\n[ \\t]*' + PART_MARK + '[ \\t]*\\r?\\n');

// Части текста. Без маркера это одна часть: прежнее поведение публикации не меняется.
function splitParts(text) {
  const t = String(text == null ? '' : text);
  if (!t.includes(PART_MARK)) return [t];
  return t.split(MARK_RE).map(s => s.replace(/^\s*\n/, '').replace(/\s+$/, ''));
}

function joinParts(parts) {
  return parts.join('\n\n' + PART_MARK + '\n\n');
}

// Проверка частей: не пусты, не больше MAX_PARTS, каждая помещается в сообщение. lengthOf(часть) даёт длину после разбора разметки.
// Возвращает длину самой длинной части; ошибки бросает через mkError(status, message).
function assertParts(parts, lengthOf, mkError) {
  if (parts.length > MAX_PARTS) throw mkError(400, `Частей больше ${MAX_PARTS}: ${parts.length}`);
  let max = 0;
  parts.forEach((p, i) => {
    if (!p.trim()) throw mkError(400, parts.length > 1 ? `Часть ${i + 1} пуста` : 'Пустой текст поста');
    const len = lengthOf(p);
    if (len > PART_LIMIT) {
      throw mkError(400, parts.length > 1
        ? `Часть ${i + 1} длиннее лимита Telegram: ${len} из ${PART_LIMIT} символов`
        : `Пост длиннее лимита Telegram: ${len} из ${PART_LIMIT} символов`);
    }
    if (len > max) max = len;
  });
  return max;
}

// Прогресс из записи очереди: { sent: [[id, ...], ...], photoOnly }. Нет данных: ничего не отправлено.
function progressOf(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const sent = Array.isArray(m.sent) ? m.sent.map(a => (Array.isArray(a) ? a.map(Number).filter(Number.isFinite) : [])) : [];
  return { sent, photoOnly: !!m.photoOnly };
}

function hasProgress(meta) {
  return progressOf(meta).sent.some(a => a.length > 0);
}

// Все id сообщений по порядку отправки
function flatIds(progress) {
  return progress.sent.flat();
}

// Отправка частей по очереди с продолжением.
//   parts: массив текстов; progress: { sent, photoOnly } из прошлой попытки;
//   photo: картинка (нужна только пока первая часть не ушла);
//   sendFirst(text, photo): отправляет первую часть по обычным правилам (подпись к фото, одно сообщение с картинкой сверху или фото и текст);
//     при сбое после фото должен бросить ошибку с полем sentIds (id уже вышедших сообщений);
//   sendText(text, askButton): отправляет текстовую часть, возвращает id;
//   sendRest(text): текст первой части после уже вышедшей картинки (продолжение при photoOnly);
//   onProgress(progress): записывает прогресс; вызывается после каждого сообщения, ждёт завершения.
// Бросает ошибку с полем partial = { sent, photoOnly, total }, если не вышли все части.
async function publishParts({ parts, progress, photo, askButton, sendFirst, sendText, sendRest, onProgress }) {
  const total = parts.length;
  const sent = (progress && progress.sent ? progress.sent : []).map(a => a.slice());
  let photoOnly = !!(progress && progress.photoOnly);
  const fail = (e, note) => {
    const err = Object.assign(new Error(note), { httpStatus: 502, cause: e });
    err.partial = { sent, photoOnly, total, done: sent.filter((a, i) => !(i === 0 && photoOnly)).length };
    throw err;
  };
  const save = async () => {
    if (!onProgress) return;
    try { await onProgress({ sent, photoOnly, total }); }
    catch (e) {
      // Сообщение уже в канале, а запись о нём не сохранилась: дальше не отправляем, чтобы не плодить дубли
      fail(e, `Часть опубликована, но прогресс не записан (id сообщений: ${sent.flat().join(', ')}). Отправка остановлена, чтобы не создать дубль`);
    }
  };
  if (sent.length === 0) {
    try {
      const ids = await sendFirst(parts[0], photo);
      sent.push(ids);
    } catch (e) {
      if (Array.isArray(e.sentIds) && e.sentIds.length) {   // фото вышло, текст первой части нет
        sent.push(e.sentIds.slice());
        photoOnly = true;
        await save();
        fail(e, e.message);
      }
      throw e;                                             // ничего не вышло: обычная ошибка, повтор безопасен
    }
    await save();
  } else if (photoOnly) {
    try {
      const ids = await sendRest(parts[0]);
      sent[0] = sent[0].concat(ids);
      photoOnly = false;
    } catch (e) { fail(e, e.message); }
    await save();
  }
  for (let i = sent.length; i < total; i++) {
    const last = i === total - 1;
    try {
      sent.push([await sendText(parts[i], !!askButton && last)]);
    } catch (e) { fail(e, e.message); }
    await save();
  }
  return { ok: true, sent, parts: total, messageIds: sent.flat() };
}

module.exports = { PART_MARK, PART_LIMIT, MAX_PARTS, splitParts, joinParts, assertParts, progressOf, hasProgress, flatIds, publishParts };
