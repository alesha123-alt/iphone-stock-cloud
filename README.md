# iPhone Stock Cloud — Stok Video iPhone

Bot Telegram untuk mengambil stok video hasil produksi iPhone dari
Google Drive, mencucinya bersih, dan mengirimnya ke Telegram untuk
di-upload ke TikTok dari Android.

```
Telegram ──webhook──▶ Cloudflare Worker ──repository_dispatch──▶ GitHub Actions
                          │  (state per topik di KV)                  │
                          │                                           ├─ listing folder Drive (gdown)
Google Drive stok-video ──┘                                           ├─ unduh hanya video terpilih
                                                                      ├─ ffmpeg: cuci 1080×1920 30fps,
                                                                      │  metadata dibuang, audio senyap
                                                                      └─ sendVideo ke Telegram
```

Sistem ini **terpisah total** dari bot auto-stitcher lama: bot,
repo, Worker, dan KV-nya sendiri.

## Struktur folder Drive

Satu folder induk `stok-video`, link-nya diatur **sekali** di bot
(`/folder`). Isinya subfolder:

```
stok-video/
  batch-13des/                      ← stok reguler campuran (tanpa label)
  batch-28des/
  winning-cushion-merk-a-13des/     ← stok winning berlabel produk+merk
  winning-tas-merk-c-15des/
```

- Reguler: `batch-<tanggal>`, isi campuran, tidak dibedakan produk.
- Winning: `winning-<produk>-<merk>-<tanggal>`, huruf kecil, kata
  dipisah `-`. Label bebas (produk, merk, atau hal lain).
- Folder induk dibagikan **"Siapa saja yang memiliki link"**.
- Batch baru tinggal ditambah sebagai subfolder; link tidak berubah.
  Subfolder yang sudah habis boleh dihapus.
- Format video: `.mp4`, `.mov`, `.m4v`, `.mkv`, `.avi`, `.webm`
  (subfolder dibaca rekursif).

## Cara memakai

| Perintah | Fungsi |
|---|---|
| `ambil 20` | Ambil 20 stok **reguler**. Bila folder berisi batch campuran DAN folder produk, bot membalas tombol pilihan: dari batch, dari produk, atau campur. Bila hanya satu sumber, langsung jalan. Stok winning tidak terkuras. |
| `ambil batch 20` | Ambil 20 dari batch campuran saja (file langsung di `batch-*`), tertua dulu. |
| `ambil produk 20` | Ambil 20 dari folder produk saja, bergiliran satu-satu antar folder produk (wadah `produk/<nama-produk>/`, folder `produk-*`, atau subfolder produk di dalam `batch-*`), folder yang paling sedikit terpakai didahulukan sehingga 40 folder produk pun terotasi merata antar pengambilan. |
| `ambil campur 20` | Ambil 20 bergiliran antara batch (satu kelompok) dan tiap folder produk. |
| `ambil winning 20` | Ambil 20 stok winning (produk apa pun), bergiliran antar produk/merk. |
| `ambil cushion merk a 20` | Ambil 20 winning yang cocok kata kunci. Kekurangan **tidak** diisi dari batch reguler. |
| `ambil cushion 20` | Semua winning cushion, merk apa pun. |
| `/folder` lalu kirim link, atau `/folder <link>` | Atur folder induk topik ini. Ganti folder = catatan stok direset. |
| `/cekfolder` | Folder tersimpan + status topik. |
| `/stok` | Hitung stok: reguler total + winning per label (job listing ringan di Actions, hasil juga disimpan sebagai cache). |
| `/jadwal 05:30 20` | Ambil 20 reguler otomatis tiap 05.30 WIB. `/jadwal off` mematikan. Winning tetap manual. |
| `/reminder on/off` | Pengingat 05.00/12.00/19.00 WIB bila belum ambil hari ini + peringatan stok menipis (reguler < 40, label winning < 10). |
| `/resetstok` | Reset catatan terpakai/rusak topik ini. |
| `/batal`, `/id`, `/help` | Batalkan input menunggu, lihat ID chat, panduan. |

Maksimal **50 video per permintaan**, tanpa batas harian (minta lagi
setelah batch selesai). Setiap chat/topik punya folder dan catatan
anti-duplikat sendiri. Video yang dikirim langsung ke chat tidak
diproses.

### Proses cuci

Re-encode H.264 MP4 1080×1920, 30fps CFR, yuv420p, metadata
dibuang total, diganti **trek audio senyap** (agar Telegram tidak mengubahnya jadi GIF), tanpa outro, durasi utuh.
Rotasi iPhone diterapkan sebelum metadata dibuang. Video
HDR/Dolby Vision di-tone-map ke SDR bt709. Sumber bukan 9:16
di-scale + center crop penuh (tanpa bar hitam). Kualitas CRF 19
preset veryfast, turun tangga otomatis bila hasil > 50 MB (batas
sendVideo Telegram). Nama file hasil generik (`video-001.mp4`);
caption video winning mencantumkan label produk/merk + nomor urut.
Tidak ada jaminan soal deteksi TikTok — upload bertahap saja.

### Anti-duplikat & skala

Catatan file terpakai/rusak per topik disimpan di KV dan diambil
Actions langsung dari Worker (tidak lewat payload dispatch), jadi
stok ratusan–ribuan aman. Hanya file terpilih yang diunduh dari
Drive; cuci paralel 3, kirim berurutan begitu siap. Satu batch per
topik pada satu waktu (kunci antrean Worker + concurrency Actions);
kegagalan per-video terisolasi dan hanya video yang benar-benar
terkirim yang ditandai terpakai. File rusak ditandai terpisah agar
tidak dipilih lagi.

## Setup (urutan penting)

Worker dan KV namespace sudah dibuat. Tinggal memasang secret
**sebelum** webhook diarahkan — webhook ditolak (503) selama
`TELEGRAM_WEBHOOK_SECRET` belum terpasang, demi keamanan.

### 1. Buat dua string acak panjang (sendiri, jangan dibagikan di chat)

- Untuk `TELEGRAM_WEBHOOK_SECRET` dan untuk `MARK_USED_SECRET`
  (dua nilai berbeda). Contoh cara membuat: `openssl rand -hex 32`
  di terminal, atau generator password. Simpan di password manager.

### 2. Secret Worker di Cloudflare

Dashboard Cloudflare → **Workers & Pages** → `tele-iphone-stock-bridge`
→ **Settings** → **Variables and Secrets** → **Add** (tipe **Secret**):

| Secret | Isi |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token bot Telegram **baru** dari @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | String acak #1 dari langkah 1 |
| `GITHUB_PAT` | PAT GitHub untuk `repository_dispatch` repo ini (classic PAT scope `repo`, atau fine-grained PAT akses Contents read/write hanya repo `iphone-stock-cloud`) |
| `MARK_USED_SECRET` | String acak #2 dari langkah 1 |

Vars `GITHUB_OWNER`/`GITHUB_REPO` dan binding KV `STOCK_STORE`
sudah terpasang. Opsional nanti: isi `ALLOWED_CHAT_IDS` (chat ID
grup, dari perintah `/id` di grup) dan `BOT_USERNAME` di
`wrangler.toml` lalu deploy ulang, atau lewat dashboard Variables.

### 3. Secret GitHub Actions

Repo ini → **Settings → Secrets and variables → Actions → New
repository secret**:

| Secret | Isi |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token bot baru yang sama seperti di Worker |
| `WORKER_URL` | `https://tele-iphone-stock-bridge.digital13.workers.dev` |
| `MARK_USED_SECRET` | String acak #2, **sama persis** dengan di Worker |

### 4. Arahkan webhook Telegram

Ganti `<TOKEN>` dengan token bot baru dan `<WEBHOOK_SECRET>` dengan
string acak #1, lalu buka URL ini di browser (atau curl):

```
https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://tele-iphone-stock-bridge.digital13.workers.dev/webhook&secret_token=<WEBHOOK_SECRET>
```

Balasan yang benar: `{"ok":true,"result":true,...}`. Cek kapan pun
lewat `https://api.telegram.org/bot<TOKEN>/getWebhookInfo` —
`last_error_message` menunjukkan bila ada masalah (mis. 401 =
secret tidak cocok).

### 5. Tes pertama

1. Chat bot baru, kirim `/start`.
2. `/folder` lalu kirim link folder induk `stok-video`
   (atau `/folder <link>`).
3. `/stok` — bot menghitung stok reguler + winning per label.
4. `ambil 2` — dua video reguler tercuci terkirim ke chat.
5. Bila ada folder winning: `ambil <kata kunci> 2`.

## Struktur repo

| File | Fungsi |
|---|---|
| `worker/index.js` | Worker: webhook Telegram, perintah, dispatch, cron jadwal/pengingat, endpoint `/used-files` + `/mark-used` |
| `scripts/wash_videos.py` | Pipeline Actions: listing Drive, seleksi jalur, cuci ffmpeg, kirim Telegram |
| `.github/workflows/stock.yml` | Workflow `stock_batch` (timeout 30 menit) + `workflow_dispatch` manual untuk tes; notifikasi + buka kunci bila gagal |
| `wrangler.toml` | Konfigurasi Worker (binding KV, vars, cron) |
| `tests/` | Tes Worker (`node --test tests/worker.test.mjs`) dan Python (`python3 tests/test_wash_videos.py`) |

Keamanan repo publik: semua token di secret, webhook wajib secret,
log workflow tidak mencetak link Drive/chat ID/nama file asli
(di-mask), trigger hanya `repository_dispatch` + manual
`workflow_dispatch` (tidak ada `pull_request`).
