'use strict';
// Подписанные данные запуска Mini App так, как их формирует Telegram (по токену бота), для тестов защиты.
const crypto = require('crypto');

const BOT_TOKEN = '123456:TEST-token-for-tests';
const USER_ID = '111';

function signInitData({ token = BOT_TOKEN, userId = USER_ID, authDate = Math.floor(Date.now() / 1000) } = {}) {
  const p = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAHtest', user: JSON.stringify({ id: Number(userId), first_name: 'Test' }) });
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
  return p.toString();
}

module.exports = { BOT_TOKEN, USER_ID, signInitData };
