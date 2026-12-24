#!/usr/bin/env bash
# Backup database Chatwoot, lampiran, sesi WhatsApp, dan data gateway.
# Isinya rahasia: sesi WhatsApp di dalamnya bisa dipakai untuk mengakses nomor Anda.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
out="backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$out"
cp .env "$out/env"
cp -r config "$out/config"
docker compose exec -T postgres pg_dump -U postgres -Fc chatwoot > "$out/chatwoot.dump"
# Dihentikan sebentar supaya salinan database SQLite konsisten.
trap 'docker compose start waha gateway >/dev/null' EXIT
docker compose stop waha gateway >/dev/null
docker compose run --rm -T --no-deps --entrypoint tar waha -C /app/.sessions -czf - . > "$out/waha-sessions.tgz"
docker compose run --rm -T --no-deps --entrypoint tar gateway -C /data -czf - . > "$out/gateway-data.tgz"
docker compose run --rm -T --no-deps --entrypoint tar chatwoot-worker -C /app/storage -czf - . > "$out/chatwoot-storage.tgz"
echo "Backup tersimpan di $out"
