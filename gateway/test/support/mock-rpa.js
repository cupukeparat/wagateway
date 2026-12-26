// Tiruan /api/wa/ aplikasi RPA lewat HTTP sungguhan, hanya di 127.0.0.1.
// Aturan dan teks penolakannya mengikuti app/src/pesanan.php di repo cupukeparat/rpa. Bila berkas itu berubah, sesuaikan di sini.
import http from 'node:http';
import { once } from 'node:events';

export const API_KEY = 'a1'.repeat(32); // RPA hanya menerima kunci 64 karakter heksadesimal.

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const number = (v, label, min, max) => {
  if (typeof v !== 'number') throw new ApiError(400, `${label} harus berupa angka.`);
  if (v < min) throw new ApiError(400, `${label} minimal ${min}.`);
  if (v > max) throw new ApiError(400, `${label} maksimal ${max}.`);
  return v;
};
const text = (v, max, label, required = true) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s && required) throw new ApiError(400, `${label} wajib diisi.`);
  if ([...s].length > max) throw new ApiError(400, `${label} terlalu panjang (maks. ${max} karakter).`);
  return s || null;
};
const phone = (v) => {
  const digits = text(v, 25, 'Nomor HP').replace(/\D/g, '').replace(/^62/, '0').replace(/^8/, '08');
  if (!/^\d{9,15}$/.test(digits)) throw new ApiError(400, 'Nomor HP tidak valid.');
  return digits;
};

export async function startRpa() {
  const rpa = {
    aktif: true,
    buka: true,
    products: [
      { id: 'paha', nama: 'Paha', satuan: 'kg', harga: 45000, stok: 10 },
      { id: 'karkas', nama: 'Karkas utuh', satuan: 'kg', harga: 38000, stok: 10 },
      { id: 'kepala', nama: 'Kepala & leher', satuan: 'kg', harga: 14000, stok: 0 },
      { id: 'pejantan', nama: 'Ayam pejantan', satuan: 'ekor', harga: 60000, stok: 5 },
    ],
    orders: [], // Pesanan yang benar-benar tercatat.
    requests: [], // Semua permintaan yang sampai: { route, body, status }.
    loseReply: null, // Mis. 'POST pesanan': permintaan diproses, tetapi jawabannya hilang.
  };
  const stock = (p) => rpa.orders.filter((o) => o.status === 'baru')
    .reduce((n, o) => n - (o.items.find((i) => i.pid === p.id)?.qty ?? 0), p.stok);
  const active = (hp) => rpa.orders.filter((o) => o.hp === hp && o.status === 'baru');

  function hitung(b) {
    phone(b.hp);
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) throw new ApiError(400, 'Pesanan harus berisi 1 sampai 30 produk.');
    const items = b.items.map(({ pid, qty }) => {
      const p = rpa.products.find((x) => x.id === pid);
      if (!p) throw new ApiError(422, 'Ada produk yang sudah tidak dijual. Silakan ulangi pesanan.');
      number(qty, `Jumlah ${p.nama}`, 0.1, 500);
      if (p.satuan !== 'kg' && qty % 1) throw new ApiError(422, `${p.nama} dijual per ${p.satuan}, jumlahnya harus bilangan bulat.`);
      const left = stock(p);
      if (qty > left) throw new ApiError(422, left > 0 ? `Stok ${p.nama} tersisa ${String(left).replace('.', ',')} ${p.satuan}.` : `Maaf, ${p.nama} sedang habis.`);
      return { pid, nama: p.nama, satuan: p.satuan, qty, harga: p.harga, normal: p.harga, subtotal: Math.round(qty * p.harga) };
    });
    return { items, subtotal: items.reduce((n, i) => n + i.subtotal, 0), ongkir: null, jarakKm: null, lat: b.lat ?? null, lng: b.lng ?? null };
  }

  const routes = {
    'GET info': (b, query) => {
      const hp = phone(query.get('hp'));
      const last = rpa.orders.findLast((o) => o.hp === hp);
      return {
        aktif: rpa.aktif, buka: rpa.aktif && rpa.buka, jamBuka: '07:00', jamTutup: '16:00', mintaLokasi: false,
        produk: rpa.products.map((p) => ({ ...p, stok: Math.max(0, stock(p)) })),
        pelanggan: { nama: last?.nama ?? '', alamat: last?.alamat ?? '' },
        pesanan: active(hp).map((o) => ({ id: o.id, nomor: o.nomor, status: 'menunggu diproses', bisaBatal: true })),
      };
    },
    'POST hitung': hitung,
    'POST pesanan': (b) => {
      const kunci = text(b.kunci, 80, 'Kunci pesanan');
      const hp = phone(b.hp);
      const order = {
        nama: text(b.nama, 120, 'Nama'), alamat: text(b.alamat, 255, 'Alamat'), catatan: text(b.catatan, 255, 'Catatan', false),
        metode: b.metode, percakapan: number(b.percakapan, 'Percakapan', 1, Infinity),
      };
      if (!['tunai', 'qris', 'transfer'].includes(b.metode)) throw new ApiError(400, 'Cara bayar tidak valid.');
      const same = rpa.orders.find((o) => o.kunci === kunci);
      if (same) return { nomor: same.nomor };
      if (!rpa.aktif) throw new ApiError(422, 'Maaf, pesanan antar lewat WhatsApp sedang tidak dilayani.');
      if (!rpa.buka) throw new ApiError(422, 'Maaf, pesanan antar dilayani pukul 07:00-16:00 WIB.');
      if (active(hp).length >= 3) throw new ApiError(422, `Anda masih punya ${active(hp).length} pesanan yang belum selesai. Balas CS bila ingin menambah.`);
      const items = hitung(b).items.map(({ pid, qty }) => ({ pid, qty }));
      const nomor = rpa.orders.length + 1;
      rpa.orders.push({ id: `wa-${nomor}`, nomor, kunci, hp, status: 'baru', ...order, items });
      return { nomor };
    },
    'POST batal': (b) => {
      const hp = phone(b.hp);
      const order = rpa.orders.find((o) => o.id === b.id && o.hp === hp);
      if (!order) throw new ApiError(404, 'Pesanan tidak ditemukan.');
      order.status = 'batal';
      return { nomor: order.nomor };
    },
  };

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname.replace(/^\/api\/wa\//, '')}`;
    const body = raw ? JSON.parse(raw) : undefined;
    let status = 200;
    let out;
    try {
      if (req.headers.authorization !== `Bearer ${API_KEY}`) throw new ApiError(401, 'Kunci WAServer tidak berlaku.');
      if (!routes[route]) throw new ApiError(404, 'Alamat API tidak dikenal.');
      out = routes[route](body, url.searchParams);
    } catch (err) {
      status = err.status ?? 500;
      out = { error: err.message };
    }
    rpa.requests.push({ route, body, status });
    if (rpa.loseReply === route) return void req.socket.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
  });

  let port = 0;
  rpa.start = async () => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    ({ port } = server.address());
    rpa.url = `http://127.0.0.1:${port}`;
  };
  rpa.stop = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  };
  await rpa.start();
  return rpa;
}
