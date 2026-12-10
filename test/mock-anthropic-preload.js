// Для теста: запросы к api.anthropic.com не уходят наружу. Тело запроса отправляется в тестовый сервер, а боту возвращается готовый ответ.
const orig = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.anthropic.com')) {
    await orig(process.env.MOCK_CAPTURE_URL, { method: 'POST', body: init.body });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ content: [{ text: body.messages[0].content }], stop_reason: 'end_turn' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // Notion для тестов защиты: запрос кейсов отдаёт заготовку из MOCK_NOTION_QUERY, создание страницы уходит в тестовый сервер
  if (String(url).startsWith('https://api.notion.com') && process.env.MOCK_NOTION_QUERY) {
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (/\/query$/.test(String(url))) return json(JSON.parse(process.env.MOCK_NOTION_QUERY));
    if (/\/v1\/pages$/.test(String(url)) && init && init.method === 'POST') {
      await orig(process.env.MOCK_CAPTURE_URL + 'notion-page', { method: 'POST', body: init.body });
      return json({ id: 'page-1' });
    }
    return json({ results: [] });
  }
  return orig(url, init);
};
