import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createBot } from '../src/bot.js';
import { createNotices, createOrders, parseItems, parseLocation } from '../src/order.js';
import { HttpError, readJson } from '../src/util.js';

const config = readJson(new URL('../../config/bot.json', import.meta.url));
const products = [
  { id: 'paha', nama: 'Paha', satuan: 'kg', harga: 45000, stok: 10 },
  { id: 'karkas', nama: 'Karkas utuh', satuan: 'kg', harga: 38000, stok: 10 },
  { id: 'kepala', nama: 'Kepala & leher', satuan: 'kg', harga: 14000, stok: 0 },
  { id: 'pejantan', nama: 'Ayam pejantan', satuan: 'ekor', harga: 60000, stok: 5 },
];
const reject = (error, status = 422) => new HttpError(status, `POST /api/wa/x -> ${status}: ${JSON.stringify({ error })}`);

function setup({ info = {}, rpa = {}, phone = '+6281234567890' } = {}) {
  const db = openDb(':memory:');
  const clock = { t: Date.parse('2026-12-24T03:00:00Z') };
  const replies = [];
  const created = [];
  const state = { status: 'pending' };
  const chatwoot = {
    conversation: async () => state,
    reply: async (id, text) => void replies.push(text),
    open: async () => void (state.status = 'open'),
  };
  const api = {
    info: async () => ({
      aktif: true, buka: true, jamBuka: '07:00', jamTutup: '16:00', mintaLokasi: false, produk: products,
      pelanggan: { nama: '', alamat: '' }, pesanan: [], ...info,
    }),
    quote: async (b) => {
      const items = b.items.map((i) => {
        const p = products.find((x) => x.id === i.pid);
        return { ...p, pid: p.id, qty: i.qty, subtotal: i.qty * p.harga };
      });
      return { items, subtotal: items.reduce((n, i) => n + i.subtotal, 0), ongkir: b.lat ? 12000 : null };
    },
    create: async (b) => (created.push(b), { nomor: 7 }),
    cancel: async () => ({ nomor: 7 }),
    ...rpa,
  };
  const orders = createOrders({ db, rpa: api, chatwoot, now: () => clock.t });
  const bot = createBot({ db, chatwoot, orders, config: () => config, timezone: 'Asia/Jakarta', now: () => clock.t });
  let n = 0;
  const say = async (content) => {
    const from = replies.length;
    await bot.handle({
      event: 'message_created', id: ++n, message_type: 'incoming', content,
      conversation: { id: 5, meta: { sender: { phone_number: phone, custom_attributes: { waha_whatsapp_chat_id: 'x@c.us' } } } },
    });
    return replies.slice(from).join('\n---\n');
  };
  return { db, clock, state, created, chatwoot, api, say };
}

test('jumlah pesanan terbaca dari berbagai cara menulis', () => {
  const ok = (t, expected) => assert.deepEqual(parseItems(t, products).items, expected.map(([pid, qty]) => ({ pid, qty })), t);
  ok('1 2', [['paha', 2]]);
  ok('1=1,5kg\n2 = 3', [['paha', 1.5], ['karkas', 3]]);
  ok('2 kg paha, 500 gram karkas dan 2 ekor ayam pejantan', [['paha', 2], ['karkas', 0.5], ['pejantan', 2]]);
  ok('Paha 5 ons', [['paha', 0.5]]);
  ok('1. 2 kg', [['paha', 2]]);
  ok('1 2\n1 1', [['paha', 3]]);
});

test('jumlah yang meragukan ditolak, tidak ditebak', () => {
  for (const t of ['', '2', '2 kg', '9 1', '2 ekor karkas', '4 2 kg', 'paha', '1 0', 'sapi 2 kg', '1 2 tolong cepat']) {
    assert.ok(parseItems(t, products).error, t);
  }
});

test('lokasi WhatsApp terbaca dari pesan Chatwoot', () => {
  assert.deepEqual(parseLocation('📍 **Lokasi**\n🔗 https://www.google.com/maps?q=-6.98312,110.40921\n'), { lat: -6.98312, lng: 110.40921 });
  assert.equal(parseLocation('Jl. Mawar 5'), null);
});

test('pesanan dari awal sampai tercatat', async () => {
  const { say, created } = setup();
  assert.match(await say('halo'), /4\. Pesan ayam/);
  assert.match(await say('mau pesan dong'), /1\. Paha - Rp 45\.000\/kg[\s\S]*habis/);
  assert.match(await say('1 2'), /Atas nama siapa/);
  assert.match(await say('Bu Tini'), /alamat lengkap/);
  assert.match(await say('Jl. Admin Raya No. 5, RT 2'), /jam berapa/); // "admin" di alamat tidak memanggil CS
  assert.match(await say('jam 10 pagi'), /Bayar dengan apa/);
  assert.match(await say('1'), /Perkiraan total: Rp 90\.000\*[\s\S]*Bu Tini[\s\S]*jam 10 pagi/);
  assert.match(await say('YA'), /#7/);
  assert.deepEqual(created, [{
    kunci: 'cw-5-2', hp: '6281234567890', percakapan: 5, items: [{ pid: 'paha', qty: 2 }], nama: 'Bu Tini',
    alamat: 'Jl. Admin Raya No. 5, RT 2', catatan: 'jam 10 pagi', metode: 'tunai', lat: undefined, lng: undefined,
  }]);
  assert.equal(await say('ok'), ''); // Ucapan terima kasih tidak dibalas "belum mengerti".
});

test('pelanggan lama cukup mengonfirmasi alamat, dan ongkir per jarak meminta lokasi', async () => {
  const { say, created } = setup({ info: { mintaLokasi: true, pelanggan: { nama: 'Bu Tini', alamat: 'Jl. Mawar 5' } } });
  await say('pesan');
  assert.match(await say('paha 1 kg'), /Jl\. Mawar 5/);
  assert.match(await say('ya'), /Bagikan lokasi/);
  assert.match(await say('https://www.google.com/maps?q=-6.9,110.4'), /Lokasi sudah kami terima/);
  await say('tidak');
  assert.match(await say('qris'), /Ongkir: Rp 12\.000[\s\S]*Rp 57\.000/);
  await say('ya');
  assert.equal(created[0].lat, -6.9);
  assert.equal(created[0].alamat, 'Jl. Mawar 5');
});

test('RPA terputus saat YA: bisa diulang dengan kunci yang sama', async () => {
  const keys = [];
  const { say } = setup({
    info: { pelanggan: { nama: 'A', alamat: 'Jl. Mawar 5' } },
    rpa: { create: async (b) => { keys.push(b.kunci); if (keys.length === 1) throw new TypeError('fetch failed'); return { nomor: 8 }; } },
  });
  for (const t of ['pesan', '1 1', 'ya', 'tidak', '1']) await say(t);
  assert.match(await say('ya'), /terganggu/);
  assert.match(await say('ya'), /#8/);
  assert.equal(keys[0], keys[1]);
});

test('penolakan RPA disampaikan ke pelanggan', async () => {
  const { say } = setup({ rpa: { quote: async () => { throw reject('Stok Paha tersisa 1 kg.'); } } });
  await say('pesan');
  assert.match(await say('1 5'), /tersisa 1 kg/);
  assert.match(await say('batal'), /tidak dilanjutkan/);
});

test('di luar jam, CS mengambil alih, dan pesanan yang ditinggal', async () => {
  assert.match(await setup({ info: { buka: false } }).say('pesan'), /07:00-16:00/);
  const a = setup();
  await a.say('pesan');
  await a.say('0');
  assert.equal(a.state.status, 'open');
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM order_state').get().n, 0);
  const b = setup();
  await b.say('pesan');
  b.clock.t += 3 * 3600e3;
  assert.match(await b.say('1 2'), /belum mengerti/);
  const c = setup({ phone: null });
  await c.say('pesan'); // Nomor tersembunyi
  assert.equal(c.state.status, 'open');
});

test('status dan pembatalan', async () => {
  let cancelled;
  const { say } = setup({
    info: { pesanan: [{ id: 'wa-1', nomor: 7, status: 'menunggu diproses', bisaBatal: true }] },
    rpa: { cancel: async (b) => { cancelled = b; } },
  });
  assert.match(await say('status pesanan'), /#7: menunggu diproses/);
  assert.match(await say('batal'), /Batalkan pesanan #7/);
  assert.match(await say('ya'), /dibatalkan/);
  assert.deepEqual(cancelled, { hp: '6281234567890', id: 'wa-1' });
});

test('kabar terkirim sekali walau laporan ke RPA gagal', async () => {
  const sent = [];
  const done = [];
  let fail = true;
  const rpa = {
    notices: async () => ({ items: [{ id: 1, percakapan: 5, teks: 'a' }, { id: 2, percakapan: 6, teks: 'b' }] }),
    noticesDone: async (ids) => { if (fail) throw new Error('putus'); done.push(...ids); },
  };
  const chatwoot = { reply: async (id, t) => { if (id === 6) throw new HttpError(404, 'hilang'); sent.push(t); } };
  const tick = createNotices({ db: openDb(':memory:'), rpa, chatwoot });
  await assert.rejects(tick());
  fail = false;
  await tick();
  assert.deepEqual([sent, done], [['a'], [1, 2]]);
});
