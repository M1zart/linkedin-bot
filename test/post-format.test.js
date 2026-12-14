const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const f = require('../post-format');

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'format-cases.json'), 'utf8'));

test('toTelegramHtml: общие примеры (тот же файл проверяет предпросмотр Студии VII)', () => {
  for (const c of cases) assert.strictEqual(f.toTelegramHtml(c.md), c.html, c.md);
});

test('stripPostMarkup: чистый текст без служебных маркеров', () => {
  for (const c of cases) assert.strictEqual(f.stripPostMarkup(c.md), c.plain, c.md);
});

test('visibleLength не считает теги и раскрывает сущности', () => {
  assert.strictEqual(f.visibleLength(f.toTelegramHtml('**ab** <c> & _d_')), 'ab <c> & d'.length);
  assert.strictEqual(f.visibleLength(f.toTelegramHtml('> цитата\nконец')), 'цитата\nконец'.length);
});

test('результат не содержит перекошенных тегов', () => {
  for (const md of ['**a *b** c*', '*a __b* c__', '~~a **b~~ c**', '> *a\n> b*']) {
    const html = f.toTelegramHtml(md);
    const stack = [];
    for (const m of html.matchAll(/<(\/?)(b|i|u|s|a|blockquote)(?: href="[^"]*")?>/g)) {
      if (!m[1]) stack.push(m[2]);
      else assert.strictEqual(stack.pop(), m[2], md + ' -> ' + html);
    }
    assert.strictEqual(stack.length, 0, md + ' -> ' + html);
  }
});
