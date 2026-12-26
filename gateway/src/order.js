// Alur pemesanan lewat chat. Harga, stok, ongkir, dan jam buka seluruhnya diputuskan aplikasi RPA.
import { HttpError, request } from './util.js';

const EXPIRE_MS = 2 * 3600e3; // Pesanan yang ditinggal lebih dari 2 jam dianggap batal.
const [MIN_QTY, MAX_QTY] = [0.1, 500]; // Sama dengan batas di RPA (wa_hitung), yang menolaknya dengan kode 400.
const METHODS = { 1: 'tunai', 2: 'qris', 3: 'transfer', tunai: 'tunai', cash: 'tunai', cod: 'tunai', qris: 'qris', transfer: 'transfer' };
const METHOD_LABEL = { tunai: 'Tunai', qris: 'QRIS', transfer: 'Transfer' };
const YES = ['ya', 'y', 'iya', 'yes', 'ok', 'oke', 'betul', 'benar', 'setuju'];
const NO = ['tidak', 'tdk', 'gak', 'ga', 'nggak', 'enggak', 'lewati', 'tidak ada'];
const CANCEL = ['batal', 'cancel', 'batalkan', 'tidak jadi', 'ga jadi', 'gak jadi'];

const rupiah = (n) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;
const qtyText = (n) => String(n).replace('.', ',');
const words = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function createRpa({ url, apiKey }) {
  const call = (path, body) => request(`${url.replace(/\/+$/, '')}/api/wa/${path}`, {
    body, headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 3000,
  });
  return {
    info: (hp) => call(`info?hp=${encodeURIComponent(hp)}`),
    quote: (body) => call('hitung', body),
    create: (body) => call('pesanan', body),
    cancel: (body) => call('batal', body),
    notices: () => call('kabar'),
    noticesDone: (ids) => call('kabar', { ids }),
  };
}

// Penolakan yang memang untuk dibaca pelanggan (stok habis, di luar jam, dan sebagainya) berkode 422.
function customerMessage(err) {
  if (!(err instanceof HttpError) || err.status !== 422) return null;
  try {
    return JSON.parse(err.message.slice(err.message.indexOf('{'))).error;
  } catch {
    return null;
  }
}

/** "1 2" / "1=2kg" (nomor daftar lalu jumlah), "2 kg paha", atau "paha 2 kg". */
export function parseItems(text, products) {
  const items = new Map();
  const parts = String(text).split(/\n|;|\s\+\s|,\s+|\s+dan\s+/i).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return { error: 'Pesanan belum terbaca.' };
  for (const part of parts) {
    const s = part.toLowerCase().replace(/^[-*•]\s*/, '');
    const NUM = '(\\d+(?:[.,]\\d+)?)';
    const UNIT = '(kg|kilo|kilogram|gram|gr|g|ons|ekor|pak|pack)?';
    let m, product, qty, unit;
    if ((m = new RegExp(`^(\\d{1,2})\\s*(?:[=:x.)]\\s*|\\s)${NUM}\\s*${UNIT}$`).exec(s))) {
      product = products[Number(m[1]) - 1];
      [, , qty, unit] = m;
      if (!product) return { error: `Nomor ${m[1]} tidak ada di daftar.` };
    } else {
      let name;
      if ((m = new RegExp(`^${NUM}\\s*${UNIT}\\s+(\\p{L}.*)$`, 'u').exec(s))) [, qty, unit, name] = m;
      else if ((m = new RegExp(`^(\\p{L}.*?)\\s*[=:x]?\\s*${NUM}\\s*${UNIT}$`, 'u').exec(s))) [, name, qty, unit] = m;
      else return { error: `"${part.slice(0, 60)}" belum terbaca.` };
      const asked = words(name).split(' ');
      const hits = products.filter((p) => {
        const have = words(p.nama).split(' ');
        return asked.every((w) => have.includes(w));
      });
      if (hits.length !== 1) return { error: hits.length ? `"${name}" cocok dengan beberapa produk. Pakai nomornya saja.` : `"${name.slice(0, 60)}" tidak ada di daftar.` };
      [product] = hits;
    }
    let n = Number(qty.replace(',', '.'));
    if (unit) {
      if (/^(gram|gr|g)$/.test(unit)) [n, unit] = [n / 1000, 'kg'];
      else if (unit === 'ons') [n, unit] = [n / 10, 'kg'];
      else if (unit.startsWith('kilo')) unit = 'kg';
      else if (unit === 'pack') unit = 'pak';
      // "2 ekor" tidak boleh diam-diam dicatat sebagai 2 kg.
      if (unit !== product.satuan) return { error: `${product.nama} dijual per ${product.satuan}, bukan per ${unit}.` };
    }
    if (!(n > 0)) return { error: `Jumlah ${product.nama} harus lebih dari 0.` };
    if (n < MIN_QTY || n > MAX_QTY) return { error: `Jumlah ${product.nama} harus ${qtyText(MIN_QTY)} sampai ${MAX_QTY} ${product.satuan}.` };
    items.set(product.id, Math.round(((items.get(product.id) ?? 0) + n) * 1000) / 1000);
  }
  return { items: [...items].map(([pid, q]) => ({ pid, qty: q })) };
}

export function parseLocation(text) {
  const m = /maps\S*?[?&]q=(-?\d{1,2}(?:\.\d+)?)(?:,|%2C)\s*(-?\d{1,3}(?:\.\d+)?)/i.exec(text ?? '');
  return m && { lat: Number(m[1]), lng: Number(m[2]) };
}

export function createOrders({ db, rpa, chatwoot, now = Date.now }) {
  const load = (id) => {
    db.prepare('DELETE FROM order_state WHERE last_at < ?').run(now() - EXPIRE_MS);
    const row = db.prepare('SELECT data FROM order_state WHERE conversation_id = ?').get(id);
    return row && JSON.parse(row.data);
  };
  const save = (id, state) => db.prepare('INSERT OR REPLACE INTO order_state VALUES (?, ?, ?)').run(id, JSON.stringify(state), now());
  const clear = (id) => db.prepare('DELETE FROM order_state WHERE conversation_id = ?').run(id);
  const say = (id, text) => chatwoot.reply(id, text);

  const productList = (products) => products.map((p, i) =>
    `${i + 1}. ${p.nama} - ${rupiah(p.harga)}/${p.satuan}${p.stok === 0 ? ' (habis)' : ''}`).join('\n');
  const HOW = 'Balas nomor dan jumlahnya. Contoh: *1 2* untuk 2 kg produk nomor 1.\nLebih dari satu produk, tulis per baris.';

  const PROMPT = {
    items: (s) => `Mau pesan apa?\n\n${productList(s.products)}\n\n${HOW}\nBalas *BATAL* untuk berhenti.`,
    name: () => 'Atas nama siapa pesanannya?',
    address: (s) => (s.knownAddress
      ? `Diantar ke alamat ini?\n${s.knownAddress}\n\nBalas *YA*, atau tulis alamat baru.`
      : 'Tulis alamat lengkap untuk pengantaran (jalan, nomor rumah, RT/RW, patokan).'),
    location: () => 'Bagikan lokasi Anda untuk menghitung ongkir: ketuk tanda lampiran di WhatsApp, pilih *Lokasi*, lalu kirim.\nBalas *LEWATI* bila tidak bisa, ongkir akan dihitung kasir.',
    note: () => 'Mau diantar jam berapa, atau ada catatan lain? Balas *TIDAK* bila tidak ada.',
    method: () => 'Bayar dengan apa saat pesanan tiba?\n1. Tunai\n2. QRIS\n3. Transfer',
    confirm: (s) => s.summary,
    cancel: (s) => `Batalkan pesanan #${s.number}? Balas *YA* untuk membatalkan.`,
  };
  const ask = async (id, state, step, before = '') => {
    state.step = step;
    await say(id, (before ? `${before}\n\n` : '') + PROMPT[step](state));
    save(id, state);
  };
  const quote = (s) => rpa.quote({ hp: s.phone, items: s.items, lat: s.lat, lng: s.lng });

  function next(s) {
    if (!s.items) return 'items';
    if (!s.name) return 'name';
    if (!s.address) return 'address';
    if (s.needLocation && s.lat === undefined) return 'location';
    if (s.note === undefined) return 'note';
    return s.method ? 'confirm' : 'method';
  }

  // Stok dan harga bisa berubah selama pelanggan mengisi data, jadi daftarnya diambil ulang.
  async function reselect(id, s, before) {
    s.products = (await rpa.info(s.phone)).produk;
    delete s.items;
    return ask(id, s, 'items', before);
  }

  // Bila jawaban RPA atas YA hilang, pesanannya mungkin sudah tercatat. Periksa dulu sebelum diubah atau dibatalkan.
  async function alreadyPlaced(id, s) {
    if (!s.unsure) return false;
    const placed = (await rpa.info(s.phone)).pesanan.find((o) => !s.earlier?.includes(o.nomor));
    if (!placed) {
      delete s.unsure;
      return false;
    }
    await say(id, `Pesanan *#${placed.nomor}* ternyata sudah tercatat. Balas *BATAL* untuk membatalkannya, atau *0* untuk mengubahnya lewat CS.`);
    clear(id);
    return true;
  }

  async function advance(id, s, before) {
    const step = next(s);
    if (step === 'confirm') {
      let q;
      try {
        q = await quote(s);
      } catch (err) {
        const text = customerMessage(err);
        if (!text) throw err;
        return reselect(id, s, text);
      }
      const lines = q.items.map((i) => `- ${i.nama} ${qtyText(i.qty)} ${i.satuan}: ${rupiah(i.subtotal)}`);
      s.summary = `Pesanan Anda:\n${lines.join('\n')}\n`
        + `Ongkir: ${q.ongkir === null ? 'dihitung kasir' : q.ongkir === 0 ? 'gratis' : rupiah(q.ongkir)}\n`
        + `*Perkiraan total: ${rupiah(q.subtotal + (q.ongkir ?? 0))}*${q.ongkir === null ? ' (belum termasuk ongkir)' : ''}\n\n`
        + `Nama: ${s.name}\nAlamat: ${s.address}\n${s.note ? `Catatan: ${s.note}\n` : ''}Bayar: ${METHOD_LABEL[s.method]}\n\n`
        + 'Total akhir mengikuti hasil timbang.\nBalas *YA* untuk memesan, *UBAH* untuk mengganti produk, atau *BATAL*.';
    }
    return ask(id, s, step, before);
  }

  const STEPS = {
    async items(id, s, raw) {
      const { items, error } = parseItems(raw, s.products);
      if (error) return say(id, `${error}\n\n${HOW}`);
      try {
        await rpa.quote({ hp: s.phone, items });
      } catch (err) {
        const text = customerMessage(err);
        if (!text) throw err;
        return say(id, `${text}\n\nSilakan kirim ulang pesanannya.`);
      }
      s.items = items;
      return advance(id, s);
    },
    name(id, s, raw) {
      s.name = raw.slice(0, 100);
      return advance(id, s);
    },
    address(id, s, raw, text) {
      if (s.knownAddress && YES.includes(text)) s.address = s.knownAddress;
      else if (raw.length < 10) return say(id, 'Alamatnya terlalu singkat. Tulis jalan, nomor rumah, dan patokannya.');
      else s.address = raw.replace(/\s+/g, ' ').slice(0, 255);
      return advance(id, s);
    },
    location(id, s, raw, text) {
      if (!NO.includes(text)) return say(id, PROMPT.location());
      s.lat = null;
      s.lng = null;
      return advance(id, s);
    },
    note(id, s, raw, text) {
      s.note = NO.includes(text) ? '' : raw.slice(0, 255);
      return advance(id, s);
    },
    method(id, s, raw, text) {
      if (!METHODS[text]) return say(id, PROMPT.method());
      s.method = METHODS[text];
      return advance(id, s);
    },
    async confirm(id, s, raw, text) {
      if (text === 'ubah') {
        if (await alreadyPlaced(id, s)) return;
        return reselect(id, s);
      }
      if (!YES.includes(text)) return say(id, 'Balas *YA* untuk memesan, *UBAH* untuk mengganti produk, atau *BATAL*.');
      let order;
      s.unsure = true;
      save(id, s);
      try {
        order = await rpa.create({
          kunci: s.key, hp: s.phone, percakapan: id, items: s.items, nama: s.name, alamat: s.address,
          catatan: s.note, metode: s.method, lat: s.lat, lng: s.lng,
        });
      } catch (err) {
        const message = customerMessage(err);
        // Ditolak dengan jelas (4xx) berarti tidak tercatat. Selain itu belum pasti.
        if (err instanceof HttpError && err.status < 500) {
          delete s.unsure;
          save(id, s);
        }
        if (!message) throw err;
        return say(id, `${message}\n\nBalas *UBAH* untuk mengganti produk, *BATAL* untuk berhenti, atau *0* untuk bicara dengan CS.`);
      }
      // Dihapus setelah terkirim: bila Chatwoot gagal, pelanggan bisa membalas YA lagi dan mendapat nomor yang sama.
      await say(id, `Terima kasih! Pesanan *#${order.nomor}* sudah kami terima.\nKami timbang dulu, lalu total akhirnya kami kirim ke sini.`);
      clear(id);
    },
    async cancel(id, s, raw, text) {
      let reply = `Baik, pesanan #${s.number} tetap diproses.`;
      if (YES.includes(text)) {
        try {
          await rpa.cancel({ hp: s.phone, id: s.orderId });
          reply = `Pesanan #${s.number} dibatalkan.`;
        } catch (err) {
          reply = customerMessage(err);
          if (!reply) throw err;
        }
      }
      await say(id, reply);
      clear(id);
    },
  };

  // Bila RPA tidak bisa dihubungi, percakapan tetap di langkah yang sama supaya pelanggan bisa mengulang.
  // Mengulang YA aman: RPA mengenali kunci pesanan yang sama.
  const guard = async (id, fn) => {
    try {
      await fn();
    } catch (err) {
      console.error(`Pesanan (percakapan ${id}): ${err.message}`);
      await say(id, 'Maaf, sistem pesanan sedang terganggu. Coba kirim lagi sebentar lagi, atau balas *0* untuk bicara dengan CS.');
    }
  };

  return {
    clear,
    active: (id) => Boolean(load(id)),

    /** Melanjutkan pesanan yang sedang diisi. */
    resume: (id, content) => guard(id, async () => {
      const s = load(id);
      const raw = String(content ?? '').trim();
      const text = words(raw);
      if (CANCEL.includes(text) && s.step !== 'cancel') {
        if (await alreadyPlaced(id, s)) return;
        clear(id);
        return say(id, 'Baik, pesanan tidak dilanjutkan. Balas *PESAN* bila ingin memesan lagi.');
      }
      const location = parseLocation(raw);
      if (location && s.step !== 'cancel') {
        if (s.items) {
          try {
            await quote({ ...s, ...location });
          } catch (err) {
            const message = customerMessage(err);
            if (!message) throw err;
            return say(id, `${message}\n\nKirim lokasi lain, atau balas *0* untuk bicara dengan CS.`);
          }
        }
        Object.assign(s, location);
        return advance(id, s, 'Lokasi sudah kami terima.');
      }
      if (!text) return say(id, PROMPT[s.step](s));
      return STEPS[s.step](id, s, raw, text);
    }),

    start: (id, phone, key) => guard(id, async () => {
      const info = await rpa.info(phone);
      if (!info.aktif) return say(id, 'Maaf, pemesanan lewat WhatsApp sedang tidak dibuka. Balas *0* untuk bicara dengan CS.');
      if (!info.buka) return say(id, `Pesanan antar dilayani pukul ${info.jamBuka}-${info.jamTutup} WIB. Silakan pesan lagi di jam tersebut.`);
      if (!info.produk.length) return say(id, 'Maaf, belum ada produk yang bisa dipesan. Balas *0* untuk bicara dengan CS.');
      return ask(id, {
        key, phone, products: info.produk, name: info.pelanggan.nama, knownAddress: info.pelanggan.alamat, needLocation: info.mintaLokasi,
        earlier: info.pesanan.map((o) => o.nomor),
      }, 'items');
    }),

    status: (id, phone) => guard(id, async () => {
      const { pesanan } = await rpa.info(phone);
      return say(id, pesanan.length
        ? pesanan.map((o) => `Pesanan #${o.nomor}: ${o.status}.`).join('\n')
        : 'Tidak ada pesanan yang sedang berjalan. Balas *PESAN* untuk memesan.');
    }),

    cancel: (id, phone) => guard(id, async () => {
      const { pesanan } = await rpa.info(phone);
      const o = pesanan.findLast((x) => x.bisaBatal);
      if (o) return ask(id, { phone, orderId: o.id, number: o.nomor }, 'cancel');
      return say(id, pesanan.length
        ? 'Pesanan Anda sudah diproses sehingga tidak bisa dibatalkan otomatis. Balas *0* untuk bicara dengan CS.'
        : 'Tidak ada pesanan yang sedang berjalan.');
    }),
  };
}

/** Meneruskan kabar dari kasir (total akhir, diantar, selesai) ke percakapan pelanggan. */
export function createNotices({ db, rpa, chatwoot, now = Date.now }) {
  let busy = false;
  return async function tick() {
    if (busy) return;
    busy = true;
    try {
      const { items } = await rpa.notices();
      const done = [];
      try {
        for (const n of items) {
          // Dicatat di sini juga, supaya tidak terkirim dua kali bila laporan ke RPA gagal.
          if (!db.prepare('SELECT 1 FROM order_notices WHERE id = ?').get(n.id)) {
            try {
              await chatwoot.reply(n.percakapan, n.teks);
            } catch (err) {
              if (err.status !== 404) throw err;
              console.error(`Kabar pesanan ${n.id} dilewati: percakapan ${n.percakapan} sudah tidak ada`);
            }
            db.prepare('INSERT INTO order_notices VALUES (?, ?)').run(n.id, now());
          }
          done.push(n.id);
        }
      } finally {
        if (done.length) await rpa.noticesDone(done);
      }
      db.prepare('DELETE FROM order_notices WHERE at < ?').run(now() - 30 * 86400e3);
    } finally {
      busy = false;
    }
  };
}
