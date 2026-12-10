// Справочник рубрик Telegram. Единственный источник актуальных рубрик: VII (GET /feed/rubrics).
// Здесь только получение, проверка и кэш. Встроенный список это стартовый снимок на случай, когда VII ни разу не отвечала
// и на диске нет последней копии. Пока VII_RUBRICS_URL не задан, бот работает ровно со встроенным списком, как раньше.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const BOUNDARY = 'Разграничение «Трейдинг и маржа» и «Метрики и P&L», их часто путают. «Трейдинг и маржа»: если пост в первую очередь разбирает саму механику маржи, hold%, GGR/NGR, коэффициентов, лимитов, liability как предмет анализа. «Метрики и P&L»: если пост в первую очередь про управленческую ловушку в отчетности: метрика выглядит хорошо, а бизнес по факту слабеет, и это не видно сразу без сопоставления нескольких цифр. Если пост делает и то и то, приоритет у «Трейдинг и маржа», когда точка входа в текст это разбор конкретной механики или конкретных цифр маржи и hold, а не абстрактная управленческая ловушка.';

// Те же рубрики, что были зашиты в таблице шага 1 и в списке выбора (коммит 0141136). Идентификаторы совпадают с VII.
const BUILTIN = [
  { id: 'mehanika-sportsbuka', description: 'Разбор механики', label: '⚙️ МЕХАНИКА СПОРТСБУКА', hashtag: '#механика_спортсбука' },
  { id: 'provaydery-i-kontrakty', description: 'Провайдеры и контракты', label: '🤝 ПРОВАЙДЕРЫ И КОНТРАКТЫ', hashtag: '#провайдеры_контракты' },
  { id: 'treyding-i-marzha', description: 'Trading, risk, margin', label: '📊 ТРЕЙДИНГ И МАРЖА', hashtag: '#трейдинг_маржа', hint: BOUNDARY },
  { id: 'zapusk-i-geo', description: 'Запуск и GEO', label: '🌍 ЗАПУСК И GEO', hashtag: '#запуск_geo' },
  { id: 'kazino-i-sportsbuk', description: 'Casino cross-sell', label: '🎰 КАЗИНО И СПОРТСБУК', hashtag: '#казино_спортсбук' },
  { id: 'crm-i-retention', description: 'CRM, бонусы, retention', label: '🎯 CRM И RETENTION', hashtag: '#crm_retention' },
  { id: 'metriki-i-p-l', description: 'KPI и метрики', label: '📈 МЕТРИКИ И P&L', hashtag: '#метрики_pnl' },
  { id: 'razbor-relizov', description: 'Разбор чужих фич и релизов', label: '🔍 РАЗБОР РЕЛИЗОВ', hashtag: '#разбор_релизов' },
  { id: 'novosti-iznutri', description: 'Комментарий новости', label: '🗞 НОВОСТИ ИЗНУТРИ', hashtag: '#новости_изнутри' },
  { id: 'iz-praktiki', description: 'Личные наблюдения и кейсы', label: '🧩 ИЗ ПРАКТИКИ', hashtag: '#из_практики' },
  { id: 'ai-v-operaciyah', description: 'AI и автоматизация', label: '🤖 AI В ОПЕРАЦИЯХ', hashtag: '#ai_операции' },
  { id: 'instrumenty', description: 'Инструменты и артефакты', label: '🧰 ИНСТРУМЕНТЫ', hashtag: '#инструменты' },
  { id: '100-golosov-igaming', description: 'Прямая речь героев, слова не меняются', label: '🎙 100 ГОЛОСОВ iGAMING', hashtag: '#100_голосов', verbatim: true },
];

function clean(r) {
  if (!r || typeof r !== 'object') return null;
  const id = String(r.id || '').trim().slice(0, 80);
  const label = String(r.label || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const tag = String(r.hashtag || '').replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 40);
  if (!id || !label || tag.length < 2) return null;
  const description = String(r.description || r.name || '').replace(/\s+/g, ' ').trim().slice(0, 300) || label;
  const hint = r.hint ? String(r.hint).replace(/\s+/g, ' ').trim().slice(0, 1500) : null;
  return { id, label, hashtag: '#' + tag, description, verbatim: !!r.verbatim, hint: hint || null };
}

// Только ответ, который выглядит как ответ VII. Пустой список при ok: true это нормальное состояние (все рубрики на паузе или в архиве),
// запасной справочник он не включает. Ответ с рубриками, из которых не удалось разобрать ни одной, считается сломанным.
function parseFeed(data) {
  if (!data || data.ok !== true || !Array.isArray(data.rubrics)) return null;
  const items = data.rubrics.map(clean).filter(Boolean);
  if (data.rubrics.length && !items.length) return null;
  const seen = new Set();
  return { items: items.filter(r => (seen.has(r.id) ? false : (seen.add(r.id), true))), rev: String(data.rev || '') };
}

// Таблица шага 1 для автоопределения: рубрики с прямой речью выбираются только вручную, как и раньше.
function buildTable(items) {
  return items.filter(r => !r.verbatim).map((r, i) => `${i + 1} ${r.description} — ${r.label} — ${r.hashtag}`).join('\n');
}
function buildHints(items) {
  const hints = items.filter(r => r.hint).map(r => r.hint);
  return hints.length ? '\n\nРАЗГРАНИЧЕНИЕ ПОГРАНИЧНЫХ СЛУЧАЕВ:\n' + hints.join('\n') : '';
}

function createCatalog(opts = {}) {
  const url = (opts.url || '').trim();
  const token = (opts.token || '').trim();
  const ttl = opts.ttlMs ?? 5 * 60 * 1000;
  const retry = opts.retryMs ?? 30 * 1000;
  const timeout = opts.timeoutMs ?? 3000;
  const file = opts.cacheFile || path.join(os.tmpdir(), 'vii-rubrics-cache.json');
  const fetchFn = opts.fetch || globalThis.fetch;
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  let fresh = null;       // { items, rev, at }
  let lastGood = null;    // последняя удачная копия
  let nextTry = 0;
  let inflight = null;

  const builtin = () => ({ items: BUILTIN.map(clean), source: 'builtin', rev: 'builtin', stale: false });
  function readFile() {
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      const p = parseFeed({ ok: true, rubrics: d.rubrics, rev: d.rev });
      return p ? { items: p.items, rev: p.rev, at: Number(d.at) || 0 } : null;
    } catch (e) { return null; }
  }
  function writeFile(g) {
    try { fs.writeFileSync(file, JSON.stringify({ rev: g.rev, at: g.at, rubrics: g.items })); } catch (e) { log('rubrics: не удалось сохранить копию', e.message); }
  }
  async function load() {
    const resp = await fetchFn(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
    if (!resp.ok) throw new Error('VII ответила ' + resp.status);
    const parsed = parseFeed(await resp.json());
    if (!parsed) throw new Error('неожиданный формат ответа VII');
    return parsed;
  }
  async function refresh() {
    try {
      const p = await load();
      const g = { items: p.items, rev: p.rev, at: now() };
      if (!lastGood || lastGood.rev !== g.rev) writeFile(g);
      lastGood = g; fresh = g; nextTry = 0;
    } catch (e) {
      nextTry = now() + retry;
      log('rubrics: VII недоступна, использую последнюю копию:', e.message);
    }
  }
  return {
    async get() {
      if (!url || !token) return builtin();
      if (fresh && now() - fresh.at < ttl) return { items: fresh.items, source: 'vii', rev: fresh.rev, stale: false };
      if (now() >= nextTry) {
        if (!inflight) inflight = refresh().finally(() => { inflight = null; });
        await inflight;
        if (fresh && now() - fresh.at < ttl) return { items: fresh.items, source: 'vii', rev: fresh.rev, stale: false };
      }
      const g = lastGood || (lastGood = readFile());
      if (g) return { items: g.items, source: 'last_good', rev: g.rev, stale: true };
      return { ...builtin(), stale: true };
    },
  };
}

module.exports = { BUILTIN, BOUNDARY, clean, parseFeed, buildTable, buildHints, createCatalog };
