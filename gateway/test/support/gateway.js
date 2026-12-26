// Menjalankan gateway asli (webhook, bot, alur pesanan) dengan Chatwoot tiruan, semuanya di 127.0.0.1.
// WAHA tidak dijalankan sama sekali, jadi tidak ada pesan WhatsApp yang bisa terkirim.
import http from 'node:http';
import { once } from 'node:events';
import { createApp } from '../../src/app.js';
import { createBot } from '../../src/bot.js';
import { createChatwoot } from '../../src/chatwoot.js';
import { openDb } from '../../src/db.js';
import { createOrders, createRpa } from '../../src/order.js';
import { hmac, readJson } from '../../src/util.js';

const BOT_SECRET = 'rahasia-uji';
const config = readJson(new URL('../../../config/bot.json', import.meta.url));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

export async function startGateway({ rpaUrl, apiKey }) {
  const chat = { status: 'pending', replies: [], failReplies: 0 };
  const chatwootServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let status = 200;
    if (req.url.endsWith('/messages')) {
      if (chat.failReplies > 0) [status, chat.failReplies] = [500, chat.failReplies - 1];
      else chat.replies.push(JSON.parse(raw).content);
    }
    if (req.url.endsWith('/toggle_status')) chat.status = JSON.parse(raw).status;
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: chat.status }));
  });
  const chatwoot = createChatwoot({ url: await listen(chatwootServer), credentials: () => ({ account_id: 1, bot_token: 'uji' }) });

  const db = openDb(':memory:');
  const orders = createOrders({ db, chatwoot, rpa: createRpa({ url: rpaUrl, apiKey }) });
  const bot = createBot({ db, chatwoot, orders, config: () => config, timezone: 'Asia/Jakarta' });
  const app = createApp({ bot, queue: null, waha: null, apiKey: 'uji', wahaSecret: 'uji', botSecret: () => BOT_SECRET });
  const url = await listen(app);

  let id = 0;
  return {
    chat,
    /** Pelanggan mengirim satu pesan. Hasilnya balasan bot untuk pesan itu. */
    async say(content) {
      const from = chat.replies.length;
      const body = JSON.stringify({
        event: 'message_created', id: ++id, message_type: 'incoming', content,
        conversation: { id: 5, meta: { sender: { phone_number: '+6281234567890', custom_attributes: { waha_whatsapp_chat_id: '6281234567890@c.us' } } } },
      });
      const ts = Math.floor(Date.now() / 1000);
      const res = await fetch(`${url}/webhooks/chatwoot-bot`, {
        method: 'POST', body,
        headers: { 'x-chatwoot-timestamp': String(ts), 'x-chatwoot-signature': `sha256=${hmac('sha256', BOT_SECRET, `${ts}.${body}`)}` },
      });
      if (res.status !== 200) throw new Error(`Webhook dijawab ${res.status}`);
      return chat.replies.slice(from).join('\n---\n');
    },
    stop() {
      for (const s of [app, chatwootServer]) {
        s.closeAllConnections();
        s.close();
      }
    },
  };
}
