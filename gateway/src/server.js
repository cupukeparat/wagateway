import { createApp } from './app.js';
import { createBot } from './bot.js';
import { createChatwoot } from './chatwoot.js';
import { openDb } from './db.js';
import { createNotices, createOrders, createRpa } from './order.js';
import { createQueue } from './queue.js';
import { liveJson, readJson } from './util.js';
import { createWaha } from './waha.js';

const env = (name, fallback) => {
  const value = process.env[name] || fallback;
  if (value === undefined) throw new Error(`Variabel ${name} belum diisi`);
  return value;
};
const number = (name) => {
  const value = Number(env(name));
  if (!Number.isFinite(value) || value < 0) throw new Error(`Variabel ${name} harus angka`);
  return value;
};

const dataDir = env('DATA_DIR', '/data');
const configDir = env('CONFIG_DIR', '/config');
const timezone = env('TIMEZONE');
// Ditulis oleh provision.js, jadi dibaca saat dipakai.
const credentials = () => readJson(`${dataDir}/chatwoot.json`);

const db = openDb(`${dataDir}/gateway.db`);
const waha = createWaha({ url: env('WAHA_URL'), apiKey: env('WAHA_API_KEY') });
const queue = createQueue({
  db, waha,
  numbers: readJson(`${configDir}/numbers.json`),
  templates: liveJson(`${configDir}/templates.json`),
  settings: {
    timezone, dailyLimit: number('DAILY_LIMIT'), expireHours: number('EXPIRE_HOURS'),
    sendStart: env('SEND_START'), sendEnd: env('SEND_END'),
    delayMin: number('DELAY_MIN_SECONDS'), delayMax: number('DELAY_MAX_SECONDS'),
  },
});
const chatwoot = createChatwoot({ url: env('CHATWOOT_URL'), credentials });
// Pemesanan hanya aktif bila aplikasi RPA dihubungkan.
const rpa = process.env.RPA_URL && createRpa({ url: env('RPA_URL'), apiKey: env('RPA_API_KEY') });
const orders = rpa ? createOrders({ db, rpa, chatwoot }) : null;
const bot = createBot({
  db, timezone, orders, config: liveJson(`${configDir}/bot.json`),
  chatwoot,
});
const server = createApp({
  queue, bot, waha, apiKey: env('GATEWAY_API_KEY'), wahaSecret: env('WAHA_WEBHOOK_SECRET'),
  botSecret: () => credentials().bot_secret,
});

server.listen(3000, () => console.log('Gateway siap di port 3000'));
const timer = setInterval(() => queue.tick().catch((err) => console.error(`Antrean: ${err.message}`)), 3000);
const notices = rpa && createNotices({ db, rpa, chatwoot });
const noticeTimer = rpa && setInterval(() => notices().catch((err) => console.error(`Kabar pesanan: ${err.message}`)), 5000);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    clearInterval(timer);
    clearInterval(noticeTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}
