// Разметка постов Telegram (одна на Post Bot и на предпросмотр Студии VII; текст функций один и тот же, различия ломают тест паритета).
// Синтаксис в тексте поста:
//   **жирный**  *курсив* или _курсив_  __подчёркнутый__  ~~зачёркнутый~~  [текст](https://адрес)
//   строки с «> » в начале: цитата; строки с «- », «* », «+ » в начале: маркированный список (в Telegram разметки списка нет, строка получает «• »)
// Всё остальное экранируется, чтобы <, > и & в посте не ломали разметку. Эмодзи и абзацы проходят как есть.

// Гиперссылка в тексте поста: [текст](https://адрес). Адрес только http(s) или tg://, без пробелов и кавычек
const MD_LINK_RE = /\[([^\[\]\n]+?)\]\(\s*((?:https?:\/\/|tg:\/\/)[^\s()"<>]+(?:\([^\s()"<>]*\)[^\s()"<>]*)*)\s*\)/g;

// Внутри курсива допускаются только целые пары тегов, чтобы вложение не получилось перекошенным
const INNER = '(?:[^*_\\n<>]|<(b|u|s)>[^<]*<\\/\\2>|\\u0001\\d+\\u0002[^<]*<\\/a>)';

function inline(line) {
  const escaped = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Ссылки первыми: после экранирования & в адресе уже &amp;, это то, что нужно внутри href. Открывающий тег прячем,
  // чтобы разметка не срабатывала внутри адреса.
  const hrefs = [];
  let s = escaped.replace(MD_LINK_RE, (_, label, url) => {
    hrefs.push(`<a href="${url}">`);
    return `\u0001${hrefs.length - 1}\u0002${label}</a>`;
  });
  s = s
    .replace(/\*\*([^\n]+?)\*\*/g, '<b>$1</b>')
    .replace(/~~(?!\s)([^\n]+?)(?<!\s)~~/g, '<s>$1</s>')
    .replace(/(?<![\w_])__(?!\s)([^\n_]+?)(?<!\s)__(?![\w_])/g, '<u>$1</u>')
    .replace(new RegExp('(?<![*\\w])\\*(?![\\s*])(' + INNER + '+?)(?<!\\s)\\*(?![*\\w])', 'g'), '<i>$1</i>')
    .replace(new RegExp('(?<![\\w_])_(?![\\s_])(' + INNER + '+?)(?<!\\s)_(?![\\w_])', 'g'), '<i>$1</i>');
  const restore = t => t.replace(/\u0001(\d+)\u0002/g, (_, i) => hrefs[Number(i)]);
  const html = restore(s);
  if (balanced(html)) return html;
  // Разметка пересеклась (например, **a ~~b** c~~): оставляем только ссылки, маркеры остаются буквами, но Telegram текст примет
  return restore(escaped.replace(MD_LINK_RE, (_, label, url) => `<a href="${url}">${label}</a>`));
}

function balanced(html) {
  const stack = [];
  for (const m of html.matchAll(/<(\/?)(b|i|u|s|a)(?: href="[^"]*")?>/g)) {
    if (!m[1]) stack.push(m[2]);
    else if (stack.pop() !== m[2]) return false;
  }
  return stack.length === 0;
}

function bullet(line) {
  return line.replace(/^(\s*)[-*+•]\s+(?=\S)/, '$1• ');
}

// Жирный, курсив, подчёркивание, зачёркивание, цитаты, списки и ссылки в HTML-теги Telegram
function toTelegramHtml(md) {
  const out = [];
  let quote = [];
  const flush = () => {
    if (quote.length) out.push('<blockquote>' + quote.join('\n') + '</blockquote>');
    quote = [];
  };
  for (const ln of String(md).replace(/\r\n/g, '\n').split('\n')) {
    const m = /^\s*>\s?(.*)$/.exec(ln);
    if (m) { quote.push(inline(bullet(m[1]))); continue; }
    flush();
    out.push(inline(bullet(ln)));
  }
  flush();
  return out.join('\n');
}

// Текст без разметки: на случай, если Telegram разметку не принял, и для площадок без разметки (LinkedIn).
// Ссылка остаётся видимой: «текст (адрес)».
function stripPostMarkup(text) {
  return String(text).replace(/\r\n/g, '\n').split('\n').map(ln => bullet(ln.replace(/^\s*>\s?/, '')))
    .join('\n')
    .replace(MD_LINK_RE, '$1 ($2)')
    .replace(/\*\*([^\n]+?)\*\*/g, '$1')
    .replace(/~~(?!\s)([^\n]+?)(?<!\s)~~/g, '$1')
    .replace(/(?<![\w_])__(?!\s)([^\n_]+?)(?<!\s)__(?![\w_])/g, '$1')
    .replace(/(?<![*\w])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?![*\w])/g, '$1')
    .replace(/(?<![\w_])_(?![\s_])([^_\n]+?)(?<!\s)_(?![\w_])/g, '$1');
}

// Длина текста, которую считает Telegram (после разбора разметки)
function visibleLength(html) {
  return html.replace(/<\/?(?:b|i|u|s|a|blockquote)(?: href="[^"]*")?>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').length;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { MD_LINK_RE, toTelegramHtml, stripPostMarkup, visibleLength };
