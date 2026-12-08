# tako-api

Layanan API Tako QRIS ringan dalam folder `/tako-api/` yang dirancang agar berjalan stabil di **Vercel Hobby Tier** (1024 MB RAM, timeout 10 detik) dengan konsumsi CPU dan memori rendah.

## Optimasi Vercel Hobby Tier
1. **HTTP Fast-Path lebih dulu**: Mengambil `qrisString` langsung dari HTML/JSON/PNG `paymentUrl` tanpa menjalankan browser sama sekali.
2. **Chromium Serverless (`@sparticuz/chromium-min` + `puppeteer-core`)**: Hanya dijalankan saat halaman bayar Tako merender QRIS via JavaScript.
   - Ukuran bundle deployment sangat kecil (tidak menyertakan binary Chromium penuh di dalam repo).
   - Mode `--single-process`, `--no-zygote`, `--disable-gpu`, viewport kecil `360x520`, dan memblokir request `font`/`media`/`stylesheet`.
   - Timeout ketat (`CHROMIUM_TIMEOUT_MS=7000`) dan cache in-memory per `transactionId` agar tidak meluncurkan Chromium berulang kali.

## Endpoint
- `GET /api/health` — Cek status server
- `POST /api/pay` / `GET /api/pay?amount=1000` — Buat transaksi Tako QRIS & ekstrak `qrisString`
- `GET /api/pay/:id` — Cek status transaksi langsung ke Tako (`GET /api/v1/transactions/:id`)
- `GET /api/pay/:id/qr` — Render gambar QRIS PNG (`?as=json` untuk JSON)
- `POST /api/qris` / `GET /api/qris?amount=1000` — Buat transaksi & langsung hasilkan QRIS PNG / JSON
- `GET /api/gift/:id` — Status hadiah Tako
- `POST /api/topup` — Top up saldo Tako
- `POST /api/callback` atau `POST /api/webhook` — Webhook callback dari Tako (`X-Tako-Signature` HMAC-SHA256) dengan konfirmasi ulang ke API Tako

Semua endpoint selain `/health`, `/callback`, dan `/webhook` dilindungi header `x-api-key: <APP_API_KEY>` atau query `?key=<APP_API_KEY>`.

## Deploy ke Vercel Hobby
1. Import repository `zerotzyid/tako-api` ke Vercel (biarkan **Root Directory** default `./`).
2. Tambahkan Environment Variables dari [`.env.example`](.env.example):
   - `TAKO_API_KEY`
   - `TAKO_USERNAME`
   - `TAKO_CALLBACK_SECRET`
   - `APP_API_KEY`
3. Deploy — `vercel.json` sudah mengatur `memory: 1024` dan `maxDuration: 10` sesuai batas Vercel Hobby.
