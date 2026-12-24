import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createQueue } from '../src/queue.js';
import { createBot } from '../src/bot.js';
import { createApp } from '../src/app.js';
import { HttpError, hmac, inWindow, localTime, normalizePhone, readJson } from '../src/util.js';
import { messageKey } from '../src/waha.js';

const NOON = Date.parse('2026-12-23T05:00:00Z'); // Rabu 12.00 WIB
const numbers = readJson(new URL('../../config/numbers.json', import.meta.url));
const templates = readJson(new URL('../../config/templates.json', import.meta.url));
const botConfig = readJson(new URL('../../config/bot.json', import.meta.url));

function setup(over = {}) {
  const clock = { t: NOON };
  const sent = [];
  const waha = {
    sessions: async () => numbers.map((n) => ({ name: n.session, status: 'WORKING' })),
    checkExists: async (s, phone) => ({ numberExists: true, chatId: `${phone}@c.us` }),
    sendText: async (session, chatId, text) => (sent.push({ session, chatId, text }), { id: `true_${chatId}_ID${sent.length}` }),
    ...over.waha,
  };
  const db = openDb(':memory:');
  const make = () => createQueue({
    db, waha, numbers, templates: () => templates, now: () => clock.t, random: () => 0,
    settings: { timezone: 'Asia/Jakarta', dailyLimit: 100, expireHours: 48, sendStart: '08:00', sendEnd: '20:00', delayMin: 20, delayMax: 60, ...over.settings },
  });
  return { clock, sent, db, waha, queue: make(), make };
}

test('nomor telepon dinormalkan', () => {
  for (const n of ['081234567890', '+62 812-3456-7890', '6281234567890']) assert.equal(normalizePhone(n), '6281234567890');
  for (const n of ['', null, 'abc', '123', '0812x4567890', '62812@c.us']) assert.equal(normalizePhone(n), null);
});

test('waktu lokal dan jam kirim', () => {
  assert.deepEqual(localTime(Date.parse('2026-12-23T17:30:00Z'), 'Asia/Jakarta'), { day: '2026-12-24', time: '00:30', weekday: 4 });
  assert.equal(inWindow('20:00', '08:00', '20:00'), false);
  assert.equal(inWindow('23:00', '20:00', '06:00'), true);
});

test('kirim template, lalu status mengikuti ack dan tidak mundur', async () => {
  const { queue, sent } = setup();
  const { message } = queue.enqueue({ to: '081234567890', template: 'pengingat', vars: { nama: 'Budi', acara: 'servis', waktu: 'besok' } });
  await queue.tick();
  assert.equal(sent[0].text, 'Halo Budi, kami mengingatkan servis pada besok.');
  assert.equal(queue.get(message.id).status, 'sent');
  queue.ack({ id: 'true_999@lid_ID1', ack: 3 });
  queue.ack({ id: 'true_999@lid_ID1', ack: 2 });
  assert.equal(queue.get(message.id).status, 'read');
});

test('input salah ditolak', () => {
  const { queue } = setup();
  const bad = [null, {}, { to: 'x', text: 'a' }, { to: '081234567890' }, { to: '081234567890', template: 'constructor' },
    { to: '081234567890', template: 'pengingat', vars: {} }, { to: '081234567890', text: 'a', from: 'tidak-ada' }, { to: '081234567890', text: 'a', send_after: 'besok' }];
  for (const b of bad) assert.throws(() => queue.enqueue(b), (e) => e.status === 400, JSON.stringify(b));
});

test('idempotency key mencegah pesan ganda', async () => {
  const { queue, sent, clock } = setup();
  const a = queue.enqueue({ to: '081234567890', text: 'a', idempotency_key: 'k' });
  const b = queue.enqueue({ to: '081234567890', text: 'a', idempotency_key: 'k' });
  assert.equal(b.duplicate, true);
  assert.equal(a.message.id, b.message.id);
  await queue.tick(); clock.t += 60e3; await queue.tick();
  assert.equal(sent.length, 1);
});

test('jeda antar pesan dan batas harian, lanjut besok', async () => {
  const { queue, sent, clock } = setup({ settings: { dailyLimit: 2, expireHours: 48 } });
  for (let i = 0; i < 3; i++) queue.enqueue({ to: `08123456789${i}`, text: 'x', from: 'cs-1' });
  await queue.tick(); await queue.tick();
  assert.equal(sent.length, 1);
  for (let i = 0; i < 5; i++) { clock.t += 20e3; await queue.tick(); }
  assert.equal(sent.length, 2);
  clock.t += 86400e3; await queue.tick();
  assert.equal(sent.length, 3);
});

test('di luar jam kirim pesan menunggu, dan kedaluwarsa', async () => {
  const { queue, sent, clock } = setup();
  clock.t = Date.parse('2026-12-23T15:00:00Z');
  const { message } = queue.enqueue({ to: '081234567890', text: 'x' });
  await queue.tick();
  assert.equal(sent.length, 0);
  clock.t += 49 * 3600e3; await queue.tick();
  assert.equal(queue.get(message.id).status, 'expired');
});

test('beban dibagi, penerima sama memakai nomor sama', () => {
  const { queue } = setup();
  const s = ['081111111111', '082222222222', '081111111111'].map((to) => queue.enqueue({ to, text: 'x' }).message.session);
  assert.deepEqual(s, ['notif-1', 'notif-2', 'notif-1']);
});

test('nomor terputus: pesan tetap di antrean', async () => {
  const { queue, sent } = setup({ waha: { sessions: async () => [{ name: 'notif-1', status: 'SCAN_QR_CODE' }] } });
  const { message } = queue.enqueue({ to: '081234567890', text: 'x' });
  await queue.tick();
  assert.equal(sent.length, 0);
  assert.equal(queue.get(message.id).status, 'queued');
});

test('kegagalan: 4xx diulang, timeout tidak, nomor tak terdaftar gagal', async () => {
  const result = async (waha) => {
    const { queue } = setup({ waha });
    const { message } = queue.enqueue({ to: '081234567890', text: 'x' });
    await queue.tick();
    return queue.get(message.id).status;
  };
  assert.equal(await result({ sendText: async () => { throw new HttpError(422, 'x'); } }), 'queued');
  assert.equal(await result({ sendText: async () => { throw new Error('timeout'); } }), 'uncertain');
  assert.equal(await result({ sendText: async () => { throw new HttpError(500, 'x'); } }), 'uncertain');
  assert.equal(await result({ checkExists: async () => { throw new Error('putus'); } }), 'queued');
  assert.equal(await result({ checkExists: async () => ({ numberExists: false }) }), 'failed');
});

test('restart saat mengirim tidak mengirim ulang', async () => {
  const { queue, make, db, sent } = setup();
  const { message } = queue.enqueue({ to: '081234567890', text: 'x' });
  db.prepare(`UPDATE messages SET status = 'sending'`).run();
  const after = make();
  await after.tick();
  assert.equal(sent.length, 0);
  assert.equal(after.get(message.id).status, 'uncertain');
});

function botSetup() {
  const db = openDb(':memory:');
  const clock = { t: NOON };
  const log = [];
  const conv = { status: 'pending' };
  let fail = false, id = 0;
  const chatwoot = {
    conversation: async () => conv,
    reply: async (_, c) => { if (fail) throw new Error('down'); log.push(c); },
    open: async () => { conv.status = 'open'; },
  };
  const bot = createBot({ db, chatwoot, config: () => botConfig, timezone: 'Asia/Jakarta', now: () => clock.t });
  const event = (content, extra = {}) => ({ event: 'message_created', id: ++id, message_type: 'incoming', content,
    conversation: { id: 7, meta: { sender: { phone_number: '+6281234567890', custom_attributes: { waha_whatsapp_chat_id: '1@lid', ...extra.attrs } } } }, ...extra });
  return { db, clock, log, conv, event, say: (c, x) => bot.handle(event(c, x)), handle: bot.handle, setFail: (v) => { fail = v; } };
}

test('bot: sapaan, menu, fallback, lalu ke CS dan diam', async () => {
  const b = botSetup();
  await b.say('Halo'); await b.say('1'); await b.say('asdf'); await b.say('qwer'); await b.say('1');
  assert.deepEqual(b.log, [botConfig.greeting, botConfig.rules[0].reply, botConfig.fallback, botConfig.handoffMessage]);
  assert.equal(b.conv.status, 'open');
});

test('bot: angka menu tidak cocok di dalam kalimat', async () => {
  const b = botSetup();
  await b.say('saya beli 2 barang');
  assert.deepEqual(b.log, [botConfig.greeting]);
});

test('bot: di luar jam kerja, media tanpa teks ke CS', async () => {
  const b = botSetup();
  b.clock.t = Date.parse('2026-12-27T05:00:00Z'); // Minggu
  await b.say(null);
  assert.deepEqual(b.log, [botConfig.handoffMessageClosed]);
});

test('bot: kontak sistem dan grup tidak dibalas', async () => {
  for (const id of ['whatsapp.integration', '123@g.us']) {
    const b = botSetup();
    await b.say('QR', { attrs: { waha_whatsapp_chat_id: id } });
    assert.deepEqual(b.log, []);
    assert.equal(b.conv.status, 'open');
  }
});

test('bot: balasan CS mengambil alih, gema notifikasi tidak', async () => {
  const b = botSetup();
  const out = { message_type: 'outgoing', sender: { type: 'user' } };
  await b.say('notif', { ...out, content_attributes: { external_echo: true } });
  assert.equal(b.conv.status, 'pending');
  await b.say('Halo dari CS', out);
  assert.equal(b.conv.status, 'open');
});

test('STOP memblokir notifikasi, MULAI mengaktifkan lagi', async () => {
  const b = botSetup();
  const queue = createQueue({ db: b.db, waha: {}, numbers, templates: () => templates, now: () => NOON, settings: { timezone: 'Asia/Jakarta', expireHours: 1 } });
  await b.say('STOP');
  assert.throws(() => queue.enqueue({ to: '081234567890', text: 'x' }), (e) => e.status === 409);
  await b.say('mulai');
  queue.enqueue({ to: '081234567890', text: 'x' });
});

test('bot: pesan dobel diproses sekali, gagal boleh diulang', async () => {
  const b = botSetup();
  const e = b.event('halo');
  b.setFail(true); await assert.rejects(b.handle(e));
  b.setFail(false); await Promise.all([b.handle(e), b.handle(e)]);
  assert.equal(b.log.length, 1);
});

test('HTTP: autentikasi API dan tanda tangan webhook', async (t) => {
  const { queue, waha } = setup();
  const seen = [];
  const server = createApp({ queue, waha, bot: { handle: async (e) => seen.push(e) }, apiKey: 'key', wahaSecret: 'w', botSecret: () => 'b' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const post = async (path, body, headers) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', body, headers })).status;
  const msg = '{"to":"081234567890","text":"x"}';
  assert.equal(await post('/v1/messages', msg), 401);
  assert.equal(await post('/v1/messages', msg, { authorization: 'Bearer key' }), 202);
  assert.equal(await post('/v1/messages', '{', { authorization: 'Bearer key' }), 400);
  assert.equal(await post('/webhooks/waha', '{}'), 401);
  assert.equal(await post('/webhooks/waha', '{}', { 'x-webhook-hmac': hmac('sha512', 'w', '{}') }), 200);
  const sign = (ts) => ({ 'x-chatwoot-timestamp': String(ts), 'x-chatwoot-signature': `sha256=${hmac('sha256', 'b', `${ts}.{}`)}` });
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await post('/webhooks/chatwoot-bot', '{}', sign(now)), 200);
  assert.equal(await post('/webhooks/chatwoot-bot', '{}', sign(now - 999)), 401);
  assert.equal(await post('/webhooks/chatwoot-bot', '{}'), 401);
  assert.equal(seen.length, 1);
});

test('messageKey menerima berbagai bentuk ID', () => {
  assert.equal(messageKey({ id: 'true_62@c.us_ABC' }), 'ABC');
  assert.equal(messageKey({ id: { _serialized: 'true_62@lid_ABC' } }), 'ABC');
  assert.equal(messageKey({ key: { id: 'ABC' } }), 'ABC');
});
