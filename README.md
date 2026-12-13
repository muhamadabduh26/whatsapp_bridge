# WhatsApp Baileys Bridge (Multi-Device + Web UI)

Bridge berbasis **Baileys** (`@whiskeysockets/baileys`) yang mendukung **multi-device** dan **Web UI** untuk memantau status koneksi, scan QR, melihat log, serta mengatur transport **URL (Webhook)** maupun **Redis (Pub/Sub)** — sesuai kontrak `WhatsAppClient`, `WhatsAppWebhookController`, dan `RedisListener` milik Solaris **tanpa mengubah kode Laravel/Sunny**.

## Fitur
- **Multi-device**: Kelola banyak nomor WhatsApp dalam 1 service (`data/devices.json`, folder sesi terpisah di `auth_info/<device_id>/`).
- **Web UI**: Akses `http://<host>:3100/` (dilindungi Basic Auth `ADMIN_USER` / `ADMIN_PASSWORD`) untuk tambah/edit device, lihat QR code, status nomor, jumlah pesan terkirim, dan log.
- **2 Transport Inbound**:
  - `url`: Kirim `HTTP POST` + HMAC `X-Webhook-Signature` ke Laravel `/webhooks/whatsapp`.
  - `redis`: `PUBLISH` event ke Redis channel agar Laravel lokal bisa mengambil pesan via `php artisan solaris:whatsapp <key> redis-subscribe`.
- **Auto-cleanup media cache**: File di `media_cache/` yang lebih lama dari `MEDIA_TTL_HOURS` (default 168 jam / 7 hari) dibersihkan otomatis.

---

## Menjalankan di VPS + Laravel Tetap di Lokal

### 1. Setup di VPS (Ubuntu/Debian)
```bash
# Pastikan Node.js v20+ terpasang
cd /opt/whatsapp-baileys-bridge
cp .env.example .env
# Edit .env: atur HOST=127.0.0.1 (di belakang Nginx) atau 0.0.0.0, dan ubah ADMIN_PASSWORD!
npm install --omit=dev

# Jalankan dengan PM2
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```
*(Disarankan pasang Nginx reverse proxy + HTTPS di depan port `3100`, misalnya `https://wa-bridge.domainanda.com`.)*

### 2. Hubungkan ke Laravel Lokal (Tanpa Ubah Kode Sunny)

1. Di **Admin Laravel → Settings → WhatsApp → WhatsApp base URL**, isi URL bridge VPS Anda (misal `https://wa-bridge.domainanda.com`).
2. Buka **Web UI Bridge** (`https://wa-bridge.domainanda.com/`), tambah device baru, lalu scan QR-nya.
3. Pilih salah satu cara untuk **pesan masuk (inbound)** ke laptop lokal:

#### Opsi A — Pakai `Transport: Redis` (Direkomendasikan untuk Laravel Lokal)
- Di **Web UI Bridge**, set device ke **Redis** (`127.0.0.1:6379` di VPS, isi password & channel misal `wa:inbound:sunny`).
- Dari laptop lokal, buka SSH tunnel ke Redis VPS (port lokal `6380` agar tidak bentrok dengan Redis lokal `6379`):
  ```powershell
  ssh -N -L 6380:127.0.0.1:6379 user@ip-vps-anda
  ```
- Di **Admin Laravel → WhatsApp → Devices → Edit device**, samakan **Device ID**, **API Key**, pilih **Transport: Redis**, Host `127.0.0.1`, Port `6380`, Username/Password/Channel yang sama.
- Jalankan listener di Laravel lokal:
  ```powershell
  php artisan solaris:whatsapp <device-key> redis-subscribe
  ```

#### Opsi B — Pakai `Transport: URL` (dengan Cloudflare Tunnel / ngrok)
- Ekspos Laravel lokal Anda lewat Cloudflare Tunnel / ngrok (misal `https://abc.trycloudflare.com`).
- Di **Web UI Bridge**, set device ke **URL** dengan `Laravel Webhook URL` = `https://abc.trycloudflare.com/webhooks/whatsapp`.
- Di **Admin Laravel → WhatsApp → Devices → Edit device**, pilih **Transport: URL** dengan `Device ID`, `API Key`, dan `Webhook Secret` yang sama.
