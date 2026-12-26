# WhatsApp Gateway: WAHA + Chatwoot, 5 nomor

| Komponen | Fungsi |
|---|---|
| **WAHA** | Menghubungkan 5 nomor lewat scan QR |
| **Chatwoot** | Inbox bersama untuk CS, satu inbox per nomor |
| **gateway** | API notifikasi, antrean kirim, dan chatbot |
| **Caddy** | HTTPS otomatis |

> Koneksi scan QR tidak resmi dan melanggar ketentuan WhatsApp. Nomor bisa diblokir kapan saja,
> dan pengaturan apa pun hanya mengurangi risikonya. Jangan memakai nomor yang tidak boleh hilang.

## 1. Siapkan server

- VPS Ubuntu, minimal 2 vCPU, RAM 4 GB, disk 40 GB, dengan Docker, Compose v2, dan `openssl`.
- Arahkan dua domain (A record) ke IP server, misalnya `cs.contoh.com` dan `wa-api.contoh.com`.
- Buka port 22, 80, dan 443 saja.

## 2. Pasang

Salin folder ini ke server, sesuaikan `config/numbers.json` dan `config/bot.json`, lalu:

```bash
./setup.sh
```

Skrip membuat `.env` berisi semua kunci rahasia, menjalankan layanan, serta membuat akun, 5 inbox, dan bot.

## 3. Scan QR

Dashboard WAHA bawaannya tidak dibuka ke internet. Dari komputer Anda:

```bash
ssh -L 3000:localhost:3000 user@IP_SERVER
```

Buka <http://localhost:3000/dashboard> dan masuk dengan `admin` + `WAHA_DASHBOARD_PASSWORD`. Bila diminta API key, isi `WAHA_API_KEY`.
Keduanya ada di `.env`. Untuk tiap sesi, tampilkan QR lalu scan dari HP: **WhatsApp > Perangkat Tertaut**.
Bila statusnya `FAILED` atau `STOPPED`, klik restart dulu supaya muncul QR baru.

**Lewat domain (opsional, perlu HTTPS sudah aktif):** buat A record, mis. `waha.contoh.com`, isi `WAHA_DOMAIN=waha.contoh.com` di `.env`,
lalu jalankan `docker compose up -d`. Di dashboard, ubah alamat API menjadi `https://waha.contoh.com`.
Siapa pun yang punya password dan API key-nya bisa membaca dan mengirim pesan dari nomor Anda. Kosongkan lagi untuk menutupnya.

## 4. Tambah CS

Di Chatwoot: **Settings > Agents**, lalu masukkan agen ke inbox di **Settings > Inboxes > Collaborators**.
Undangan dikirim lewat email, jadi isi bagian `SMTP_*` di `.env` lalu jalankan `docker compose up -d`.

## API notifikasi

```bash
curl -X POST https://wa-api.contoh.com/v1/messages \
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \
  -d '{"to":"081234567890","template":"tagihan","idempotency_key":"INV-001",
       "vars":{"nama":"Budi","nomor_tagihan":"INV-001","jumlah":"Rp150.000","jatuh_tempo":"31 Desember"}}'
```

| Field | Keterangan |
|---|---|
| `to` | Wajib. Format `08...`, `62...`, atau `+62...` |
| `text` atau `template` + `vars` | Isi pesan. Template ada di `config/templates.json` |
| `from` | Opsional, misalnya `notif-1`. Bila kosong, dipilih otomatis dari nomor `notification` |
| `idempotency_key` | Disarankan. Kunci yang sama tidak akan mengirim pesan dua kali |
| `send_after` | Opsional, tanggal ISO 8601 |

- `GET /v1/messages/{id}`: status pesan
- `GET /v1/status`: koneksi, jumlah terkirim, dan antrean tiap nomor

| Status | Arti |
|---|---|
| `queued` | Menunggu jeda, jam kirim, kuota, atau nomor tersambung lagi |
| `sent`, `delivered`, `read` | Terkirim, sampai, dibaca |
| `failed` | Gagal, lihat `error` |
| `uncertain` | Koneksi putus saat mengirim. Tidak diulang otomatis agar tidak dobel, cek di WhatsApp |
| `expired` | Terlalu lama di antrean |
| `cancelled` | Penerima membalas STOP |

### Aturan kirim (`.env`)

Bawaannya 100 notifikasi per nomor per hari, pukul 08.00-20.00 WIB, jeda acak 20-60 detik.
Sisanya otomatis dilanjutkan besok, dan kedaluwarsa setelah 48 jam.
Batas ini **hanya menghitung notifikasi dari API**, bukan balasan bot atau CS.
Setelah mengubah `.env`, jalankan `docker compose up -d`.

## Chatbot (`config/bot.json`)

Perubahan langsung berlaku tanpa restart. **Ganti teks cara pembayaran sebelum dipakai.**

- Percakapan baru berstatus *Pending* dan dijawab bot.
- Bot menyerahkan ke CS (status *Open*) bila pelanggan meminta, mengirim media tanpa teks, atau dua kali tidak dipahami.
- Bot juga berhenti bila CS membalas dari Chatwoot. Balasan langsung dari HP **tidak** menghentikan bot.
- Setelah CS menekan *Resolve*, pesan berikutnya dijawab bot lagi.
- `STOP` menghentikan notifikasi untuk pelanggan itu, `MULAI` mengaktifkannya lagi.
- Pesan grup diabaikan.

## Pesanan ayam lewat WhatsApp (aplikasi RPA)

1. Di aplikasi RPA: **Pengaturan > Pesanan WhatsApp & ongkir**, isi pengaturan lalu klik **Buat pengguna WAServer**.
2. Isi `.env` (tambahkan barisnya bila belum ada), lalu jalankan `docker compose up -d`:

```
RPA_URL=https://alamat-aplikasi-rpa
RPA_API_KEY=kunci dari langkah 1
```

Menu bot otomatis bertambah "4. Pesan ayam", dan pilihan 3 menampilkan status pesanan. Kata kuncinya ada di bagian `order` pada `config/bot.json`.
Produk, harga, stok, ongkir, dan jam buka selalu diambil dari aplikasi RPA.

- Pelanggan bisa menulis `1 2`, `paha 2 kg`, atau `500 gram ceker`, satu produk per baris.
- Balas `0` untuk CS dan `BATAL` untuk berhenti. Pesanan yang ditinggal 2 jam dihapus.
- Kabar dari kasir dikirim sebagai balasan percakapan, jadi tidak dibatasi `DAILY_LIMIT` atau jam kirim.
- Bila nomor pelanggan disembunyikan WhatsApp, percakapan diserahkan ke CS.

**Satu VPS dengan aplikasi RPA:** port 80/443 sudah dipakai nginx, jadi Caddy tidak bisa jalan. Saat `./setup.sh`, kosongkan domain,
lalu buka Chatwoot dari komputer Anda lewat `ssh -L 3001:localhost:3001 user@IP_SERVER` di <http://localhost:3001>.

## Menjalankan tes

Perlu Node.js 22.13 atau lebih baru, tanpa `npm install`:

```bash
cd gateway
npm test                               # semua tes
node --test test/e2e-order.test.js     # hanya alur pesanan WhatsApp
```

Tes alur pesanan memakai Chatwoot dan RPA tiruan di `127.0.0.1`. WhatsApp dan server asli tidak pernah dihubungi, dan `.env` tidak dibaca.
Bila aturan `/api/wa/` di aplikasi RPA berubah, sesuaikan `gateway/test/support/mock-rpa.js`.

## Mengurangi risiko blokir

- Nomor baru: mulai 10-20 pesan per hari (`DAILY_LIMIT`), lalu naikkan bertahap selama beberapa minggu.
- Kirim hanya ke pelanggan yang setuju dan mengenal nomor Anda. Jangan memakainya untuk promosi massal.
- Jangan memasang satu nomor di dua gateway sekaligus.

## Perawatan

```bash
docker compose ps                 # status
docker compose logs -f gateway    # log
./scripts/backup.sh               # backup; WhatsApp berhenti sebentar
```

Backup berisi sesi WhatsApp dan semua kunci, jadi simpan terenkripsi di luar server.

**Menambah atau mengganti nomor:** ubah `config/numbers.json`, lalu jalankan `./setup.sh` lagi.
Nomor yang dihapus dari file tidak ikut terhapus dari WAHA dan Chatwoot, jadi hapus manual di dashboard masing-masing.

**Update:** backup dulu, jalankan `docker compose pull && docker compose up -d --build`. Versi Chatwoot dikunci di `docker-compose.yml`.
Bila WhatsApp mengubah protokolnya dan nomor terputus, biasanya perlu versi WAHA terbaru.

**Pulihkan** ke server baru dengan folder ini (ganti `DIR`):

```bash
DIR=backups/20261224-080000
cp $DIR/env .env && cp $DIR/config/* config/
docker compose up -d --wait postgres redis
docker compose exec -T postgres pg_restore -U postgres -d chatwoot --clean --if-exists < $DIR/chatwoot.dump
docker compose run --rm -T --no-deps --entrypoint tar waha -C /app/.sessions -xzf - < $DIR/waha-sessions.tgz
docker compose build gateway
docker compose run --rm -T --no-deps --entrypoint tar gateway -C /data -xzf - < $DIR/gateway-data.tgz
docker compose run --rm -T --no-deps --entrypoint tar chatwoot-worker -C /app/storage -xzf - < $DIR/chatwoot-storage.tgz
./setup.sh
```
