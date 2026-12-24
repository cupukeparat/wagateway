import http from 'node:http';
import { HttpError, hmac, safeEqual } from './util.js';
import { publicMessage } from './queue.js';

const MAX_BODY = 2 * 1024 * 1024;

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Body terlalu besar');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Body bukan JSON yang valid');
  }
}

export function createApp({ queue, bot, waha, apiKey, wahaSecret, botSecret, now = Date.now }) {
  async function route(req) {
    const { pathname } = new URL(req.url, 'http://x');
    const at = `${req.method} ${pathname}`;

    if (at === 'GET /healthz') return [200, { ok: true }];

    if (at === 'POST /webhooks/waha') {
      const raw = await readBody(req);
      if (!safeEqual(req.headers['x-webhook-hmac'], hmac('sha512', wahaSecret, raw))) throw new HttpError(401, 'Tanda tangan salah');
      const event = parse(raw);
      if (event.event === 'message.ack') queue.ack(event.payload);
      if (event.event === 'session.status') console.log(`Nomor ${event.session}: ${event.payload?.status}`);
      return [200, { ok: true }];
    }

    if (at === 'POST /webhooks/chatwoot-bot') {
      const raw = await readBody(req);
      const ts = req.headers['x-chatwoot-timestamp'];
      const expected = `sha256=${hmac('sha256', botSecret(), `${ts}.${raw}`)}`;
      const fresh = Math.abs(now() / 1000 - Number(ts)) < 300;
      if (!fresh || !safeEqual(req.headers['x-chatwoot-signature'], expected)) throw new HttpError(401, 'Tanda tangan salah');
      await bot.handle(parse(raw));
      return [200, { ok: true }];
    }

    if (!pathname.startsWith('/v1/')) throw new HttpError(404, 'Tidak ditemukan');
    if (!safeEqual(req.headers.authorization, `Bearer ${apiKey}`)) throw new HttpError(401, 'API key salah');

    if (at === 'POST /v1/messages') {
      const { message, duplicate } = queue.enqueue(parse(await readBody(req)));
      return [duplicate ? 200 : 202, publicMessage(message)];
    }
    const match = /^GET \/v1\/messages\/([\w-]+)$/.exec(at);
    if (match) {
      const message = queue.get(match[1]);
      if (!message) throw new HttpError(404, 'Pesan tidak ditemukan');
      return [200, publicMessage(message)];
    }
    if (at === 'GET /v1/status') {
      const live = new Map((await waha.sessions()).map((s) => [s.name, s]));
      return [200, { numbers: queue.stats().map((n) => ({
        ...n, connection: live.get(n.session)?.status ?? 'NOT_CREATED', account: live.get(n.session)?.me?.id ?? null,
      })) }];
    }
    throw new HttpError(404, 'Tidak ditemukan');
  }

  return http.createServer(async (req, res) => {
    let status, body;
    try {
      [status, body] = await route(req);
    } catch (err) {
      // Error dari WAHA/Chatwoot juga HttpError, tetapi pesannya hanya untuk log.
      const own = err instanceof HttpError && !/ -> \d{3}: /.test(err.message);
      if (!own) console.error(err);
      status = own ? err.status : 500;
      body = { error: own ? err.message : 'Kesalahan internal' };
    }
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
}
