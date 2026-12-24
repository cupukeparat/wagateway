#!/usr/bin/env bash
# Pemasangan pertama, dan dijalankan lagi setelah mengubah config/numbers.json.
set -euo pipefail
cd "$(dirname "$0")"
umask 077

command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || { echo "Docker dan Docker Compose v2 belum terpasang."; exit 1; }
command -v openssl >/dev/null || { echo "openssl belum terpasang."; exit 1; }

ask() { # ask VARIABEL "pertanyaan"
  if [ -z "${!1+x}" ]; then read -rp "$2: " "$1"; fi
}

if [ ! -f .env ]; then
  ask ADMIN_EMAIL "Email admin Chatwoot"
  ask COMPANY_NAME "Nama usaha"
  ask CHATWOOT_DOMAIN "Domain Chatwoot, mis. cs.contoh.com (kosongkan untuk uji coba lokal)"
  if [ -n "$CHATWOOT_DOMAIN" ]; then ask API_DOMAIN "Domain API notifikasi, mis. wa-api.contoh.com"; else API_DOMAIN=; fi
  case "$ADMIN_EMAIL" in *@*.*) ;; *) echo "Email admin tidak valid."; exit 1;; esac
  if [ -n "$CHATWOOT_DOMAIN" ] && [ -z "$API_DOMAIN" ]; then echo "Domain API wajib diisi."; exit 1; fi
  COMPANY_NAME=$(printf '%s' "$COMPANY_NAME" | tr -d "'\n")
  secret() { openssl rand -hex "$1"; }
  cat > .env <<ENV
COMPANY_NAME='${COMPANY_NAME:-Usaha Saya}'
ADMIN_EMAIL=$ADMIN_EMAIL
ADMIN_PASSWORD=Aa1!$(secret 10)
CHATWOOT_DOMAIN=$CHATWOOT_DOMAIN
API_DOMAIN=$API_DOMAIN
# Opsional: membuka dashboard WAHA (scan QR) lewat domain, mis. waha.contoh.com
WAHA_DOMAIN=
CHATWOOT_URL=$([ -n "$CHATWOOT_DOMAIN" ] && echo "https://$CHATWOOT_DOMAIN" || echo "http://localhost:3001")
COMPOSE_PROFILES=$([ -n "$CHATWOOT_DOMAIN" ] && echo https || true)

# Rahasia. Jangan dibagikan dan jangan diubah setelah terpasang.
GATEWAY_API_KEY=$(secret 32)
WAHA_API_KEY=$(secret 32)
WAHA_DASHBOARD_PASSWORD=$(secret 12)
WAHA_WEBHOOK_SECRET=$(secret 32)
SECRET_KEY_BASE=$(secret 64)
POSTGRES_PASSWORD=$(secret 24)
REDIS_PASSWORD=$(secret 24)

# Pesanan ayam lewat WhatsApp. Kosongkan bila tidak dipakai.
# RPA_API_KEY dibuat di aplikasi RPA: Pengaturan > Pengguna WAServer.
RPA_URL=
RPA_API_KEY=

# Aturan pengiriman notifikasi, berlaku per nomor.
TIMEZONE=Asia/Jakarta
DAILY_LIMIT=100
SEND_START=08:00
SEND_END=20:00
DELAY_MIN_SECONDS=20
DELAY_MAX_SECONDS=60
EXPIRE_HOURS=48

# Email Chatwoot (undangan agen, lupa password).
SMTP_ADDRESS=
SMTP_PORT=587
SMTP_USERNAME=
SMTP_PASSWORD=
MAILER_SENDER_EMAIL=
ENV
  echo "File .env dibuat."
fi

# Dibaca per baris, tidak dieksekusi sebagai skrip.
conf() { sed -n "s/^$1=//p" .env | head -1 | sed "s/^'\(.*\)'\$/\1/"; }

echo "Menjalankan layanan (pertama kali perlu beberapa menit)..."
docker compose up -d --build --wait
# numbers.json hanya dibaca gateway saat mulai.
docker compose restart gateway >/dev/null
docker compose up -d --wait >/dev/null

echo "Menghubungkan nomor ke Chatwoot..."
NUMBERS_JSON=$(cat config/numbers.json) COMPANY_NAME=$(conf COMPANY_NAME) ADMIN_EMAIL=$(conf ADMIN_EMAIL) ADMIN_PASSWORD=$(conf ADMIN_PASSWORD) \
  docker compose exec -T -e NUMBERS_JSON -e COMPANY_NAME -e ADMIN_EMAIL -e ADMIN_PASSWORD \
  chatwoot bundle exec rails runner - < scripts/chatwoot-provision.rb \
  | docker compose exec -T gateway node src/provision.js

cat <<INFO

Selesai.
  Chatwoot  : $(conf CHATWOOT_URL)
  Login     : $(conf ADMIN_EMAIL) / password ada di .env (ADMIN_PASSWORD)
  Scan QR   : http://localhost:3000/dashboard (dari komputer Anda lewat SSH tunnel, lihat README)
INFO
