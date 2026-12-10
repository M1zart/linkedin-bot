// Для теста: запросы к api.anthropic.com не уходят наружу. Тело запроса отправляется в тестовый сервер, а боту возвращается готовый ответ.
const orig = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.anthropic.com')) {
    await orig(process.env.MOCK_CAPTURE_URL, { method: 'POST', body: init.body });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ content: [{ text: body.messages[0].content }], stop_reason: 'end_turn' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return orig(url, init);
};
