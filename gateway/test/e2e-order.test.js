// Pesanan dari pesan pelanggan sampai tercatat di RPA, lewat HTTP sungguhan ke layanan tiruan lokal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startGateway } from './support/gateway.js';
import { API_KEY, startRpa } from './support/mock-rpa.js';

async function setup(t, { apiKey = API_KEY } = {}) {
  const errors = t.mock.method(console, 'error', () => {});
  const rpa = await startRpa();
  const gateway = await startGateway({ rpaUrl: rpa.url, apiKey });
  t.after(async () => {
    gateway.stop();
    await rpa.stop();
  });
  const { say, chat } = gateway;
  return {
    rpa, say, chat,
    count: (route) => rpa.requests.filter((r) => r.route === route).length,
    log: () => errors.mock.calls.map((c) => String(c.arguments[0])).join('\n'),
    /** Mengisi pesanan sampai ringkasan; tinggal membalas YA. */
    async fill(items = '1 2') {
      await say('pesan');
      for (const m of [items, 'Bu Tini', 'Jl. Mawar No. 5, RT 2']) await say(m);
      await say('jam 10 pagi');
      return say('1');
    },
  };
}

test('pesan, pilih produk, YA: pesanan tercatat di RPA dengan isi yang benar', async (t) => {
  const { rpa, say, count } = await setup(t);
  const list = await say('pesan');
  assert.match(list, /1\. Paha - Rp 45\.000\/kg\n/);
  assert.match(list, /3\. Kepala & leher .*\(habis\)/);
  assert.match(await say('1 2\n2 1,5\n4 1'), /Atas nama siapa/);
  assert.match(await say('Bu Tini'), /alamat lengkap/);
  assert.match(await say('Jl. Mawar No. 5, RT 2'), /jam berapa/);
  assert.match(await say('jam 10 pagi'), /Bayar dengan apa/);
  const summary = await say('2');
  assert.match(summary, /Paha 2 kg: Rp 90\.000\n- Karkas utuh 1,5 kg: Rp 57\.000\n- Ayam pejantan 1 ekor: Rp 60\.000/);
  assert.match(summary, /Perkiraan total: Rp 207\.000/);
  assert.equal(count('POST pesanan'), 0); // Belum ada yang tercatat sebelum YA.

  assert.match(await say('YA'), /#1\*? sudah kami terima/);
  assert.deepEqual(rpa.requests.at(-1), {
    route: 'POST pesanan', status: 200,
    body: {
      kunci: 'cw-5-1', hp: '6281234567890', percakapan: 5, nama: 'Bu Tini', alamat: 'Jl. Mawar No. 5, RT 2',
      catatan: 'jam 10 pagi', metode: 'qris',
      items: [{ pid: 'paha', qty: 2 }, { pid: 'karkas', qty: 1.5 }, { pid: 'pejantan', qty: 1 }],
    },
  });
  assert.equal(rpa.orders.length, 1);

  await say('YA'); // YA kedua tidak membuat pesanan baru.
  assert.equal(rpa.orders.length, 1);
  assert.match(await say('status'), /Pesanan #1: menunggu diproses/);
});

test('stok habis sejak awal: ditolak, lalu produk lain bisa dipesan', async (t) => {
  const { rpa, say } = await setup(t);
  await say('pesan');
  assert.match(await say('3 1'), /Kepala & leher sedang habis/);
  assert.match(await say('1 11'), /Stok Paha tersisa 10 kg/);
  assert.match(await say('1 2'), /Atas nama siapa/);
  assert.equal(rpa.orders.length, 0);
});

test('stok habis saat mengisi data: daftar yang ditampilkan lagi sudah diperbarui', async (t) => {
  const { rpa, say } = await setup(t);
  await say('pesan');
  for (const m of ['1 2', 'Bu Tini', 'Jl. Mawar No. 5, RT 2', 'tidak']) await say(m);
  rpa.products[0].stok = 0;
  const reply = await say('1');
  assert.match(reply, /Paha sedang habis/);
  assert.match(reply, /1\. Paha .*\(habis\)/);
  assert.match(await say('2 1'), /Karkas utuh 1 kg/);
  await say('YA');
  assert.deepEqual(rpa.orders[0].items, [{ pid: 'karkas', qty: 1 }]);
});

test('stok habis tepat sebelum YA: tidak tercatat, dan UBAH menampilkan stok terbaru', async (t) => {
  const { rpa, say, fill } = await setup(t);
  await fill();
  rpa.products[0].stok = 0;
  assert.match(await say('YA'), /Paha sedang habis[\s\S]*UBAH/);
  assert.equal(rpa.orders.length, 0);
  assert.match(await say('ubah'), /1\. Paha .*\(habis\)/);
  await say('2 1');
  assert.match(await say('YA'), /#1/);
  assert.deepEqual(rpa.orders[0].items, [{ pid: 'karkas', qty: 1 }]);
});

test('jumlah di luar batas RPA dijelaskan, bukan disebut gangguan', async (t) => {
  const { say } = await setup(t);
  await say('pesan');
  for (const m of ['50 gram paha', '1 600']) {
    const reply = await say(m);
    assert.doesNotMatch(reply, /terganggu/, m);
    assert.match(reply, /Jumlah Paha/, m);
  }
  assert.match(await say('1 0,1'), /Atas nama siapa/);
});

test('di luar jam pesanan', async (t) => {
  const { rpa, say, count } = await setup(t);
  rpa.buka = false;
  assert.match(await say('pesan'), /pukul 07:00-16:00 WIB/);
  await say('1 2'); // Tidak dianggap pesanan.
  assert.deepEqual([count('POST hitung'), count('POST pesanan')], [0, 0]);
  rpa.aktif = false;
  assert.match(await say('pesan'), /sedang tidak dibuka/);
});

test('jam pesanan berakhir sebelum YA', async (t) => {
  const { rpa, say, fill } = await setup(t);
  await fill();
  rpa.buka = false;
  assert.match(await say('YA'), /pukul 07:00-16:00 WIB/);
  assert.equal(rpa.orders.length, 0);
});

test('kunci API salah: pelanggan diarahkan ke CS, penyebabnya ada di log', async (t) => {
  const { rpa, say, chat, log } = await setup(t, { apiKey: 'b2'.repeat(32) });
  const reply = await say('pesan');
  assert.match(reply, /terganggu[\s\S]*\*0\*/);
  assert.doesNotMatch(reply, /401|Kunci/);
  assert.match(log(), /401.*Kunci WAServer tidak berlaku/);
  assert.doesNotMatch(log(), /b2b2/); // Kunci tidak ikut tertulis di log.
  assert.equal(rpa.orders.length, 0);
  await say('0');
  assert.equal(chat.status, 'open');
});

test('RPA mati saat mulai memesan, lalu hidup lagi', async (t) => {
  const { rpa, say } = await setup(t);
  await rpa.stop();
  assert.match(await say('pesan'), /terganggu/);
  await rpa.start();
  assert.match(await say('pesan'), /1\. Paha/);
});

test('RPA mati saat YA: data tidak hilang, YA berikutnya mencatat satu pesanan', async (t) => {
  const { rpa, say, fill } = await setup(t);
  await fill();
  await rpa.stop();
  assert.match(await say('YA'), /terganggu/);
  await rpa.start();
  assert.match(await say('YA'), /#1/);
  assert.equal(rpa.orders.length, 1);
});

test('jawaban RPA hilang setelah pesanan tercatat: YA lagi tidak menggandakan', async (t) => {
  const { rpa, say, fill } = await setup(t);
  await fill();
  rpa.loseReply = 'POST pesanan';
  assert.match(await say('YA'), /terganggu/);
  rpa.loseReply = null;
  assert.match(await say('YA'), /#1/);
  assert.equal(rpa.orders.length, 1);
});

for (const word of ['UBAH', 'BATAL']) {
  test(`jawaban RPA hilang lalu ${word}: pelanggan diberi tahu pesanannya sudah tercatat`, async (t) => {
    const { rpa, say, fill } = await setup(t);
    await fill();
    rpa.loseReply = 'POST pesanan';
    await say('YA');
    rpa.loseReply = null;
    await rpa.stop();
    assert.match(await say(word), /terganggu/); // Belum bisa dipastikan, jadi jangan menjanjikan apa pun.
    await rpa.start();
    assert.match(await say(word), /#1.*sudah tercatat/);
    await say('batal');
    assert.match(await say('ya'), /#1 dibatalkan/);
    assert.equal(rpa.orders[0].status, 'batal');
  });
}

test('RPA mati saat YA lalu BATAL: tidak ada yang tercatat', async (t) => {
  const { rpa, say, fill } = await setup(t);
  await fill();
  await rpa.stop();
  await say('YA');
  await rpa.start();
  assert.match(await say('BATAL'), /tidak dilanjutkan/);
  assert.equal(rpa.orders.length, 0);
});

test('RPA mati saat membatalkan: YA berikutnya tetap membatalkan', async (t) => {
  const { rpa, say, fill } = await setup(t);
  await fill();
  await say('YA');
  await say('batal');
  await rpa.stop();
  assert.match(await say('YA'), /terganggu/);
  assert.equal(rpa.orders[0].status, 'baru');
  await rpa.start();
  assert.match(await say('YA'), /#1 dibatalkan/);
  assert.equal(rpa.orders[0].status, 'batal');
});

test('konfirmasi gagal terkirim ke Chatwoot: YA lagi memberi nomor pesanan', async (t) => {
  const { rpa, say, chat, fill } = await setup(t);
  await fill();
  chat.failReplies = 1;
  assert.match(await say('YA'), /terganggu/);
  assert.match(await say('YA'), /#1/);
  assert.equal(rpa.orders.length, 1);
});

test('konfirmasi gagal terkirim lalu BATAL: pesanan yang tercatat tidak disangkal', async (t) => {
  const { say, chat, fill } = await setup(t);
  await fill();
  chat.failReplies = 1;
  await say('YA');
  assert.match(await say('BATAL'), /#1.*sudah tercatat/);
});
