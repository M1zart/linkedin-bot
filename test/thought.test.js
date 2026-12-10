'use strict';
const test = require('node:test');
const assert = require('node:assert');
const createThought = require('../thought');
const { withSignature, stripSignature, parseManualTime, SIGNATURE } = createThought;

const NOW = Date.parse('2026-12-10T15:00:00Z'); // 16:00 по Варшаве
const U = '111';

function makeEnv(over = {}) {
  const env = { calls: [], sent: [], notion: [], pages: [], updates: [], scheduled: [], aiCalls: 0, clock: NOW, env: {}, ...over };
  let n = 0;
  const deps = {
    env: env.env, now: () => env.clock,
    tgApi: async (method, p) => { env.calls.push([method, p]); return { message_id: ++n }; },
    botSend: async (chat, text) => { env.sent.push(text); return { message_id: ++n }; },
    toHtml: t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    tgDownload: async () => Buffer.from('audio'),
    transcribe: async () => env.voiceText ?? 'ну это вот линия двигается двигается и маржа падает',
    voiceMedia: msg => (msg.voice ? { fileId: 'f', mime: 'audio/ogg', size: 20000, duration: 10 } : null),
    notionReq: async (method, path, body) => { env.notion.push([method, path, body]); if (env.failNotion) throw new Error('Notion 500'); if (method === 'POST') { const id = 'page' + env.pages.length; env.pages.push({ id, body }); return { id }; } return {}; },
    scheduleDsId: 'ds',
    toRichText: t => [{ type: 'text', text: { content: t } }],
    schedQuery: async () => env.drafts || [],
    schedUpdate: async (id, p) => { env.updates.push([id, p]); },
    statusIs: s => ({ property: 'Status', select: { equals: s } }),
    formatWarsaw: iso => 'W:' + iso,
    assertPostText: t => { if (t.length > 4096) throw new Error('длинно'); },
    scrub: m => String(m).replace(/secret/g, '***'),
    allowed: () => [U],
    aiConfigured: () => true,
    vii: {
      ensureProps: async () => {},
      rules: () => ({ intervalMin: 120, windowStart: '09:00', windowEnd: '20:00', tz: 'Europe/Warsaw' }),
      busyTimes: async () => env.busy || [],
      slot: async () => ({ slots: [{ iso: '2026-12-11T09:00:00.000Z', local: '11.12 10:00' }] }),
      schedule: async b => { env.scheduled.push(b); if (env.failSchedule) { env.failSchedule--; throw new Error('Post Bot 502'); } return { ok: true, status: b.when === 'now' ? 'published' : 'scheduled', local: '11.12 10:00', link: 'https://t.me/x/1', conflicts: [], duplicate: env.scheduled.filter(x => x.key === b.key).length > 1 }; },
      edit: async b => { env.aiCalls++; if (env.failEdit) throw new Error('модель упала secret'); return { ok: true, text: env.editOut ?? (b.text + ' (правка)'), usage: { input_tokens: 1000, output_tokens: 500 } }; },
    },
    log: () => {},
  };
  return { env, deps };
}
const msg = (text, extra = {}) => ({ from: { id: Number(U) }, chat: { id: 5 }, text, ...extra });
const q = (data, mid = 9) => ({ id: 'q1', from: { id: Number(U) }, data, message: { message_id: mid } });
async function open(h, text = 'Линия двигается быстрее, чем маржа.') {
  await h.handleMessage(msg('/thought'));
  await h.handleMessage(msg(text));
  const s = [...h._state.sessions.values()][0];
  return s;
}
const cbd = (act, s, arg) => `th:${act}${arg !== undefined ? ':' + arg : ''}:${s.sid}`;
const lastText = env => { const c = env.calls.filter(x => x[0] === 'editMessageText' || x[0] === 'sendMessage').pop(); return c ? c[1].text : ''; };

test('подпись ровно один раз в конце, дубли убираются', () => {
  assert.equal(withSignature('Текст'), `Текст\n\n${SIGNATURE}`);
  assert.equal(withSignature(`Текст\n\n${SIGNATURE}\n${SIGNATURE}`), `Текст\n\n${SIGNATURE}`);
  assert.equal(stripSignature(withSignature('А')), 'А');
  assert.equal(withSignature('   '), '');
});

test('ручное время: форматы, прошлое, несуществующая дата, переход на следующий год', () => {
  assert.ok(parseManualTime('12.12 14:30', NOW).ms > NOW);
  assert.ok(parseManualTime('завтра 09:05', NOW).ms > NOW);
  assert.ok(parseManualTime('Завтра 9.05', NOW).ms > NOW);
  assert.match(parseManualTime('вчера 10:00', NOW).error, /Не понял/);
  assert.match(parseManualTime('10.12 10:00', NOW).error, /прошло/);
  assert.match(parseManualTime('31.02 10:00', NOW).error, /нет в календаре/);
  assert.match(parseManualTime('12.12 25:00', NOW).error, /не бывает/);
  const jan = parseManualTime('05.01 10:00', NOW);
  assert.equal(new Date(jan.ms).getUTCFullYear(), 2027);
  assert.match(parseManualTime('11.12 10:00 лишнее', NOW).error, /Не понял/);
});

test('текст как есть: AI не вызывается, подпись в предпросмотре один раз', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  const s = await open(h);
  assert.equal(env.aiCalls, 0);
  assert.equal(s.source, 'text');
  const t = lastText(env);
  assert.equal(t.split(SIGNATURE).length - 1, 1);
  assert.match(t, /без AI/);
  assert.equal(env.pages.length, 0, 'текст без «Сохранить» нигде не хранится');
});

test('голос: расшифровка после /thought, автосохранение черновика, AI-очистки автоматически нет', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  await h.handleMessage(msg('/thought'));
  await h.handleMessage(msg(undefined, { text: undefined, voice: { file_id: 'f' } }));
  const s = [...h._state.sessions.values()][0];
  assert.equal(s.source, 'voice');
  assert.equal(env.aiCalls, 0);
  assert.equal(env.pages.length, 1);
  const props = env.pages[0].body.properties;
  assert.equal(props.Status.select.name, 'thought_draft');
  assert.equal(props.Owner.number, 111);
  assert.match(props['Данные VII'].rich_text[0].text.content, /"kind":"thought"/);
  const u = h.usage();
  assert.equal(u.transcriptions, 1);
  assert.ok(u.transcribeCostUsd > 0);
  assert.equal(u.editsTotal, 0);
  assert.equal(u.editCostUsd, 0);
});

test('голос вне сессии /thought не перехватывается', async () => {
  const { deps } = makeEnv();
  const h = createThought(deps);
  assert.equal(await h.handleMessage(msg(undefined, { text: undefined, voice: { file_id: 'f' } })), false);
  assert.equal(await h.handleMessage(msg('просто текст')), false);
});

test('AI-правка: один вызов, счётчик, предупреждение о новых числах, возврат прежнего', async () => {
  const { env, deps } = makeEnv({ editOut: 'Линия двигается быстрее, чем маржа в 3 раза.' });
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('a', s, 'sharper')));
  assert.equal(env.aiCalls, 1);
  assert.equal(h.usage().edits[U], 1);
  assert.ok(h.usage().editCostUsd > 0);
  assert.match(lastText(env), /добавила числа/);
  await h.handleCallback(q(cbd('u', s)));
  assert.equal(s.text, 'Линия двигается быстрее, чем маржа.');
});

test('суточный предел правок: 21-я не выполняется, лимит настраивается', async () => {
  const { env, deps } = makeEnv({ env: { THOUGHT_AI_DAILY_LIMIT: '2' } });
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('a', s, 'fix')));
  await h.handleCallback(q(cbd('a', s, 'edit')));
  await h.handleCallback(q(cbd('a', s, 'expand')));
  assert.equal(env.aiCalls, 2);
  assert.equal(h.usage().aiDailyLimit, 2);
  // новые сутки (Варшава) обнуляют счётчик
  env.clock += 24 * 3600 * 1000;
  const s2 = await open(h);
  await h.handleCallback(q(cbd('a', s2, 'fix')));
  assert.equal(env.aiCalls, 3);
});

test('сбой модели: текст не меняется, расход не списывается', async () => {
  const { env, deps } = makeEnv({ failEdit: true });
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('a', s, 'fix')));
  assert.equal(h.usage().editsTotal, 0);
  assert.match(lastText(env), /расход не списан/);
  assert.ok(!lastText(env).includes('secret'));
  assert.equal(s.busy, false);
});

test('ручная правка текста не вызывает AI', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('ed', s)));
  await h.handleMessage(msg('Новая версия моей мысли.'));
  assert.equal(s.text, 'Новая версия моей мысли.');
  assert.equal(env.aiCalls, 0);
});

test('публикация сейчас только после подтверждения, подпись один раз, ключ идемпотентности', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('np', s)));
  assert.equal(env.scheduled.length, 0, 'до подтверждения ничего не отправлено');
  await h.handleCallback(q(cbd('ok', s)));
  assert.equal(env.scheduled.length, 1);
  const b = env.scheduled[0];
  assert.equal(b.when, 'now');
  assert.equal(b.kind, 'thought');
  assert.equal(b.text.split(SIGNATURE).length - 1, 1);
  assert.match(b.key, /^vii-thought-[0-9a-f]{6}-[0-9a-f]{12}-now$/);
  assert.match(lastText(env), /Опубликовано/);
  assert.equal(h._state.sessions.size, 0);
});

test('двойное нажатие «Поставить»: вторая попытка отсекается, дубля нет', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('nq', s)));
  await Promise.all([h.handleCallback(q(cbd('ok', s))), h.handleCallback(q(cbd('ok', s)))]);
  assert.equal(env.scheduled.length, 1);
  await h.handleCallback(q(cbd('ok', s)));        // уже после завершения
  assert.equal(env.scheduled.length, 1);
});

test('сбой постановки: сессия жива, повтор использует тот же ключ', async () => {
  const { env, deps } = makeEnv({ failSchedule: 1 });
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('nq', s)));
  await h.handleCallback(q(cbd('ok', s)));
  assert.match(lastText(env), /повтор безопасен/);
  await h.handleCallback(q(cbd('nq', s)));
  await h.handleCallback(q(cbd('ok', s)));
  assert.equal(env.scheduled.length, 2);
  assert.equal(env.scheduled[0].key, env.scheduled[1].key);
  assert.match(lastText(env), /Поставлено/);
});

test('ручное время: конфликт и выход за окно показываются, чужие публикации не трогаются', async () => {
  const { env, deps } = makeEnv({ busy: [Date.parse('2026-12-12T13:00:00Z')] });
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('mt', s)));
  await h.handleMessage(msg('12.12 14:30'));      // 13:30 UTC, в 30 минутах от занятого
  assert.match(lastText(env), /рядом уже есть публикация/);
  assert.equal(env.scheduled.length, 0, 'без подтверждения не ставится');
  await h.handleCallback(q(cbd('mt', s)));
  await h.handleMessage(msg('13.12 23:00'));
  assert.match(lastText(env), /вне окна/);
  await h.handleCallback(q(cbd('ok', s)));
  assert.equal(env.scheduled.length, 1);
  assert.match(env.scheduled[0].when, /^2026-12-13T22:00:00/);
});

test('черновик: сохранение, отсутствие следов в очереди, открытие после перезапуска, уборка после постановки', async () => {
  const { env, deps } = makeEnv();
  let h = createThought(deps);
  let s = await open(h);
  await h.handleCallback(q(cbd('sv', s)));
  assert.equal(env.pages.length, 1);
  assert.equal(env.pages[0].body.properties.Status.select.name, 'thought_draft');
  // «перезапуск»: новая фабрика, черновик приходит из Notion
  env.drafts = [{ id: 'page0', text: 'Линия двигается быстрее, чем маржа.', owner: 111 }];
  h = createThought(deps);
  await h.handleMessage(msg('/thought'));
  s = [...h._state.sessions.values()][0];
  assert.equal(s.drafts.length, 1);
  await h.handleCallback(q(cbd('o', s, 0)));
  assert.equal(s.draftId, 'page0');
  await h.handleCallback(q(cbd('nq', s)));
  await h.handleCallback(q(cbd('ok', s)));
  const arch = env.notion.find(x => x[0] === 'PATCH' && x[2] && x[2].archived === true);
  assert.ok(arch, 'черновик убран после постановки');
});

test('отмена убирает сохранённый черновик, ничего не публикуется', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback(q(cbd('sv', s)));
  await h.handleCallback(q(cbd('cx', s)));
  assert.equal(env.scheduled.length, 0);
  assert.ok(env.notion.some(x => x[0] === 'PATCH' && x[2].archived === true));
  assert.equal(h._state.sessions.size, 0);
});

test('доступ: неразрешённый пользователь и чужая/устаревшая сессия', async () => {
  const { env, deps } = makeEnv();
  const h = createThought(deps);
  const s = await open(h);
  await h.handleCallback({ ...q(cbd('ok', s)), from: { id: 999 } });
  assert.equal(env.scheduled.length, 0);
  await h.handleCallback(q('th:ok:ffffff'));
  assert.equal(env.scheduled.length, 0);
  env.clock += 31 * 60 * 1000;
  assert.equal(await h.handleMessage(msg('текст после таймаута')), false);
});

test('другие команды не ломаются, /cancel закрывает сессию', async () => {
  const { deps } = makeEnv();
  const h = createThought(deps);
  await open(h);
  assert.equal(await h.handleMessage(msg('/menu')), false);
  assert.equal(h._state.sessions.size, 1);
  assert.equal(await h.handleMessage(msg('/cancel')), true);
  assert.equal(h._state.sessions.size, 0);
});

test('режимы expand и voice есть в правке и запрещают выдумывать', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'vii-api.js'), 'utf8');
  assert.match(src, /expand: 'РАЗВИТЬ[^']*Не выдумывать ни фактов, ни чисел/);
  assert.match(src, /voice: 'ОЧИСТИТЬ РЕЧЬ[^']*ничего не добавлять/);
});

// ── Патч после production-приёмки: кнопка клавиатуры и недоступная модель расшифровки ──

test('постоянная кнопка «💭 Быстрая мысль» запускает тот же сценарий, что /thought, и ставится в клавиатуру один раз', async () => {
  const installed = [];
  const { env, deps } = makeEnv();
  const h = createThought({ ...deps, installKeyboard: async chat => { installed.push(chat); } });
  assert.equal(createThought.BUTTON_TEXT, '💭 Быстрая мысль');
  assert.equal(await h.handleMessage(msg('💭 Быстрая мысль')), true);
  assert.equal(h._state.sessions.size, 1);
  assert.match(lastText(env), /Слушаю/);
  assert.deepEqual(installed, [5]);
  // вариант с селектором эмодзи (Telegram иногда присылает 💭 с U+FE0F) и повторное нажатие при открытой сессии
  assert.equal(await h.handleMessage(msg('💭️ Быстрая мысль')), true);
  assert.equal(h._state.sessions.size, 1);
  // обычный текст без кнопки и без сессии не перехватывается
  const h2 = createThought(makeEnv().deps);
  assert.equal(await h2.handleMessage(msg('просто текст')), false);
});

test('модель расшифровки недоступна: повторять голосовое не предлагается, остаётся текст, сессия жива', async () => {
  const { env, deps } = makeEnv();
  deps.transcribe = async () => { const e = new Error('Модель расшифровки «gemini-2.5-flash» недоступна. Повтор не поможет: смени переменную GEMINI_TRANSCRIBE_MODEL в Railway. (HTTP 404)'); e.transcribeKind = 'model'; throw e; };
  const h = createThought(deps);
  await h.handleMessage(msg('/thought'));
  await h.handleMessage(msg(undefined, { text: undefined, voice: { file_id: 'f' } }));
  const last = env.sent[env.sent.length - 1];
  assert.match(last, /недоступна/);
  assert.doesNotMatch(last, /пришли голосовое ещё раз/i);
  assert.match(last, /текстом/);
  assert.equal(h._state.sessions.size, 1, 'сессия открыта: текст принимается');
  await h.handleMessage(msg('Мысль текстом.'));
  assert.equal([...h._state.sessions.values()][0].text, 'Мысль текстом.');
  assert.equal(h.usage().transcriptions, 0, 'неудачная расшифровка в расходы не попадает');
});

test('временная ошибка расшифровки: один повтор допустим, на втором подряд предлагается текст', async () => {
  const { env, deps } = makeEnv();
  deps.transcribe = async () => { throw new Error('Gemini не расшифровал голосовое: HTTP 503'); };
  const h = createThought(deps);
  await h.handleMessage(msg('/thought'));
  await h.handleMessage(msg(undefined, { text: undefined, voice: { file_id: 'f' } }));
  assert.match(env.sent[env.sent.length - 1], /ещё раз или напиши текстом/);
  await h.handleMessage(msg(undefined, { text: undefined, voice: { file_id: 'f' } }));
  assert.match(env.sent[env.sent.length - 1], /второй раз подряд/);
  assert.doesNotMatch(env.sent[env.sent.length - 1], /пришли голосовое ещё раз/i);
});

test('стоимость расшифровки: Gemini 3.5 Flash-Lite, 0,30 $ за млн входных (25 токенов в секунду) и 2,50 $ за млн выходных', async () => {
  const { env, deps } = makeEnv();
  deps.voiceMedia = msg => (msg.voice ? { fileId: 'f', mime: 'audio/ogg', size: 480000, duration: 60 } : null);
  deps.transcribe = async () => 'а'.repeat(1200);          // около 400 токенов текста
  const h = createThought(deps);
  await h.handleMessage(msg('/thought'));
  await h.handleMessage(msg(undefined, { text: undefined, voice: { file_id: 'f' } }));
  const u = h.usage();
  assert.equal(u.transcriptions, 1);
  assert.equal(u.transcribedSeconds, 60);
  // минута: 1500 токенов * 0,30 / 1e6 = 0,00045; 400 выходных * 2,50 / 1e6 = 0,001; итого около 0,0015 $
  assert.ok(Math.abs(u.transcribeCostUsd - 0.00145) < 0.00011, String(u.transcribeCostUsd));
  void env;
});
