#!/usr/bin/env python3
"""
iPhone Stock Cloud — cuci stok video iPhone dari Google Drive ke Telegram.

Alur (dipicu repository_dispatch stock_batch dari Worker):
  listing folder induk stok-video tanpa mengunduh semua file
  (gdown skip_download; fallback unduh folder penuh bila listing gagal)
    -> pilih stok sesuai jalur:
         regular : HANYA subfolder batch-* (campuran, tanpa label),
                   tertua dulu; stok winning tidak disentuh
         winning : semua subfolder winning-*, tertua dulu
         keyword : subfolder winning yang namanya cocok kata kunci
                   (mis. "cushion merk a"); kekurangan TIDAK diisi
                   dari batch reguler
    -> unduh hanya file terpilih, cuci paralel 3, kirim berurutan
       begitu siap (video pertama tidak menunggu seluruh batch)
    -> laporkan file terkirim (used), file rusak (broken), hitungan
       stok (stock_cache), dan batch_done ke Worker

Cuci video: H.264 MP4 1080x1920, 30fps CFR, yuv420p, metadata
dibuang total, TANPA trek audio, tanpa outro, durasi utuh. Rotasi
iPhone diterapkan ffmpeg (autorotate bawaan tidak dimatikan).
HDR/Dolby Vision (color_transfer smpte2084/arib-std-b67) di-tone-map
ke SDR bt709. Sumber bukan 9:16 di-scale + center crop penuh.

Log TIDAK mencetak nama file asli, link Drive, atau chat ID
(repo publik): log hanya memakai nomor urut dan label winning.

Environment variables:
  TELEGRAM_BOT_TOKEN (wajib) token bot Telegram baru
  CHAT_ID            (wajib) chat tujuan
  THREAD_ID          (opsional) message_thread_id topik forum
  FOLDER_URL         (wajib) link folder induk stok-video
  COUNT              jumlah video 1..50 (job ambil)
  MODE               regular | winning | keyword
  KEYWORD            kata kunci untuk mode keyword
  JOB                ambil | stok | kirim_ulang
  TOPIC_KEY          key KV topik untuk sinkronisasi state
  WORKER_URL         URL Worker (secret GitHub Actions)
  MARK_USED_SECRET   secret auth ke Worker (secret GitHub Actions)
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    import gdown
    import requests
except ImportError:  # tes unit seleksi tidak butuh dependensi ini
    gdown = None
    requests = None

TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
CHAT_ID = os.environ.get("CHAT_ID", "").strip()
THREAD_ID_RAW = os.environ.get("THREAD_ID", "").strip()
FOLDER_URL = os.environ.get("FOLDER_URL", "").strip()
COUNT_RAW = os.environ.get("COUNT", "0").strip()
MODE = os.environ.get("MODE", "regular").strip().lower() or "regular"
KEYWORD = os.environ.get("KEYWORD", "").strip()
SOURCE = os.environ.get("SOURCE", "mixed").strip().lower() or "mixed"
JOB = os.environ.get("JOB", "ambil").strip().lower() or "ambil"
TOPIC_KEY = os.environ.get("TOPIC_KEY", "").strip()
WORKER_URL = os.environ.get("WORKER_URL", "").strip()
MARK_USED_SECRET = os.environ.get("MARK_USED_SECRET", "").strip()
REQUESTED_AT_RAW = os.environ.get("REQUESTED_AT", "").strip()

VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v"}
BASE_DIR = Path("workspace")
STOCK_DIR = BASE_DIR / "stock"
OUTPUT_DIR = BASE_DIR / "output"
MAX_TELEGRAM_SEND_BYTES = 50 * 1024 * 1024
MAX_COUNT = 50
PARALLEL_WORKERS = 3
TARGET_WIDTH = 1080
TARGET_HEIGHT = 1920
TARGET_FPS = 30
# Kode akun stok iPhone (Hook goyang) untuk aplikasi Worker di HP:
# nama file hasil cuci diawali kode ini dan dikirim sebagai dokumen
# agar nama persisnya bertahan saat diunduh dari Telegram, lalu
# Worker mengelompokkannya jadi antrean akun tersebut. Kode ini
# sengaja bukan urutan ABC (itu khusus akun utama+outro).
FILE_CODE = "GOYANG"
# Kualitas tinggi dulu (CRF 19 preset veryfast); tangga turun hanya
# bila hasil melewati batas kirim Telegram 50 MB.
QUALITY_LADDER = [
    {"crf": 19, "preset": "veryfast"},
    {"crf": 23, "preset": "veryfast"},
    {"crf": 27, "preset": "fast"},
    {"crf": 31, "preset": "fast"},
]
TELEGRAM_API_BASE = "https://api.telegram.org"
STATUS_MESSAGE_ID = None
_STATUS_LOCK = threading.Lock()


class BrokenVideoError(RuntimeError):
    """File sumber rusak/tidak terbaca: tandai agar tidak dipilih lagi."""


# ---------------------------------------------------------------------------
# Klasifikasi & seleksi stok (fungsi murni, dites unit)
# ---------------------------------------------------------------------------

_MONTHS = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "mei": 5, "may": 5,
    "jun": 6, "jul": 7, "agu": 8, "aug": 8, "sep": 9, "okt": 10,
    "oct": 10, "nov": 11, "des": 12, "dec": 12,
}


def _tokens(text):
    return [t for t in re.split(r"[^a-z0-9]+", str(text).lower()) if t]


def _is_date_token(token):
    if re.fullmatch(r"\d{4}", token):  # tahun
        return True
    match = re.fullmatch(r"(\d{1,2})([a-z]{3,})", token)
    if match and match.group(2)[:3] in _MONTHS:
        return True
    return False


def winning_label(folder_name):
    """'winning-cushion-merk-a-13des' -> 'cushion merk a'."""
    tokens = _tokens(folder_name)
    if tokens and tokens[0] == "winning":
        tokens = tokens[1:]
    while tokens and _is_date_token(tokens[-1]):
        tokens.pop()
    return " ".join(tokens) if tokens else "winning"


def classify(rel_id):
    """
    Klasifikasikan file dari jalur relatifnya.

    Mengembalikan dict {lane: 'regular'|'winning', label, folder}.
    Folder winning dikenali dari segmen mana pun yang diawali
    'winning-'/'winning_' (struktur datar maupun bersarang).
    Selain itu reguler (batch-* maupun file di root folder induk).
    """
    parts = [p for p in str(rel_id).replace("\\", "/").split("/") if p]
    folders = parts[:-1]
    for folder in folders:
        lowered = folder.lower()
        if lowered.startswith("winning-") or lowered.startswith("winning_") or lowered == "winning":
            return {"lane": "winning", "label": winning_label(folder), "folder": folder}
    folder = folders[0] if folders else ""
    if folder.lower() in ("batch", "produk", "product") and len(folders) > 1:
        folder = folders[1]
    return {"lane": "regular", "label": None, "folder": folder}


def _folder_date_key(folder_name):
    """Kunci urut tanggal dari nama folder; tanpa tanggal -> (0, 0, 0)."""
    tokens = _tokens(folder_name)
    year = 0
    month = 0
    day = 0
    for token in tokens:
        match = re.fullmatch(r"(\d{1,2})([a-z]{3,})(\d{4})?", token)
        if match and match.group(2)[:3] in _MONTHS:
            day = int(match.group(1))
            month = _MONTHS[match.group(2)[:3]]
            if match.group(3):
                year = int(match.group(3))
        elif re.fullmatch(r"20\d{2}", token):
            year = int(token)
    return (year, month, day)


def sort_key(item):
    """Batch tertua dulu (tanggal di nama folder, lalu nama, lalu jalur)."""
    info = classify(item["rel_id"])
    return (
        _folder_date_key(info["folder"]),
        info["folder"].lower(),
        item["rel_id"].lower(),
    )


def keyword_matches(keyword, folder_name, label):
    """
    Pencocokan longgar kata kunci ke folder/label winning.

    Semua token kata kunci harus cocok dengan token folder/label
    (persis, atau awalan token bila token kata kunci >= 3 huruf,
    mis. 'cush' cocok 'cushion'). Token pendek seperti 'a' harus
    persis agar tidak cocok ke mana-mana.
    """
    keyword_tokens = _tokens(keyword)
    if not keyword_tokens:
        return False
    haystack = set(_tokens(folder_name)) | set(_tokens(label or ""))
    for token in keyword_tokens:
        if token in haystack:
            continue
        if len(token) >= 3 and any(h.startswith(token) for h in haystack):
            continue
        return False
    return True


def stock_counts(items, used_files, broken_files):
    """Hitungan stok reguler + winning per label untuk /stok & cache."""
    regular = {"total": 0, "unused": 0}
    sources = {
        "batch": {"total": 0, "unused": 0},
        "product": {"total": 0, "unused": 0},
        "product_folders": {},
    }
    winning = {}
    for item in items:
        info = classify(item["rel_id"])
        available = item["rel_id"] not in used_files and item["rel_id"] not in broken_files
        if info["lane"] == "winning":
            entry = winning.setdefault(info["label"], {"total": 0, "unused": 0})
            entry["total"] += 1
            if available:
                entry["unused"] += 1
        else:
            regular["total"] += 1
            if available:
                regular["unused"] += 1
            source = regular_source(item)
            sources[source]["total"] += 1
            if available:
                sources[source]["unused"] += 1
            if source == "product":
                name = _group_key(item)[1]
                entry = sources["product_folders"].setdefault(
                    name, {"total": 0, "unused": 0})
                entry["total"] += 1
                if available:
                    entry["unused"] += 1
    return {
        "regular": regular,
        "sources": sources,
        "winning": winning,
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
    }


def _group_key(item):
    """
    Kunci kelompok untuk pengambilan bergiliran antar-folder produk.

    Winning dikelompokkan per label produk/merk. Reguler: subfolder di
    dalam batch-* adalah folder produk; file langsung di batch-* adalah
    satu kelompok campuran (urutan batch tertua tetap berlaku). Folder
    tingkat atas non-batch (mis. produk-cushion/) adalah kelompoknya
    sendiri.
    """
    info = classify(item["rel_id"])
    if info["lane"] == "winning":
        return ("winning", info["label"])
    parts = [p for p in str(item["rel_id"]).replace("\\", "/").split("/") if p]
    folders = parts[:-1]
    if not folders:
        return ("regular", "")
    top = folders[0].lower()
    if top == "batch":
        # Wadah batch: batch/batch-13des/... semua satu kelompok campuran.
        return ("regular", "")
    if top in ("produk", "product"):
        # Wadah produk: produk/cushion/..., produk/tas/... rotasi per produk.
        return ("regular", folders[1].lower() if len(folders) > 1 else "produk")
    if top.startswith(("batch-", "batch_")):
        return ("regular", folders[1].lower() if len(folders) > 1 else "")
    return ("regular", folders[0].lower())


def _round_robin(pool, used_counts=None):
    """
    Bergiliran satu-satu antar kelompok, urutan dalam kelompok tetap.

    Kelompok yang paling sedikit terpakai didahulukan, supaya bila
    jumlah folder produk melebihi jumlah yang diambil (mis. 40 folder,
    ambil 20), pengambilan berikutnya melanjutkan folder yang belum
    kebagian, bukan mengulang 20 folder pertama.
    """
    used_counts = used_counts or {}
    groups = {}
    order = []
    for item in pool:
        key = _group_key(item)
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(item)
    order.sort(key=lambda k: used_counts.get(k, 0))
    result = []
    index = 0
    while len(result) < len(pool):
        for key in order:
            if index < len(groups[key]):
                result.append(groups[key][index])
        index += 1
    return result


def regular_source(item):
    """Sumber reguler: 'batch' untuk file langsung di batch-*/root,
    'product' untuk folder produk (termasuk subfolder di dalam batch)."""
    return "batch" if _group_key(item)[1] == "" else "product"


def regular_sources(items, used_files, broken_files):
    """Hitung stok reguler belum terpakai per sumber + jumlah folder produk."""
    result = {"batch": 0, "product": 0, "product_folders": 0}
    folders = set()
    for item in items:
        if classify(item["rel_id"])["lane"] != "regular":
            continue
        if item["rel_id"] in used_files or item["rel_id"] in broken_files:
            continue
        source = regular_source(item)
        result[source] += 1
        if source == "product":
            folders.add(_group_key(item)[1])
    result["product_folders"] = len(folders)
    return result


def select_stock(items, used_files, broken_files, mode, keyword, count, source="mixed"):
    """
    Pilih stok sesuai jalur. Mengembalikan dict:
      selected        list item terpilih (maks count; bergiliran
                      satu-satu antar folder produk, tertua dulu di
                      dalam tiap folder)
      available       jumlah belum terpakai di jalur ini
      matched_folders ada folder yang cocok jalur/kata kunci
      labels          label winning yang tersedia (untuk pesan error)
    Kekurangan tidak pernah diisi dari jalur lain.
    """
    ordered = sorted(items, key=sort_key)
    labels = sorted({classify(i["rel_id"])["label"] for i in ordered
                     if classify(i["rel_id"])["lane"] == "winning"})
    pool = []
    used_counts = {}
    matched = False
    for item in ordered:
        info = classify(item["rel_id"])
        if mode == "regular":
            if info["lane"] != "regular":
                continue
            if source in ("batch", "product") and regular_source(item) != source:
                continue
        elif mode == "winning":
            if info["lane"] != "winning":
                continue
        elif mode == "keyword":
            if info["lane"] != "winning":
                continue
            if not keyword_matches(keyword, info["folder"], info["label"]):
                continue
        else:
            raise ValueError(f"Mode tidak dikenal: {mode}")
        matched = True
        if item["rel_id"] in used_files:
            key = _group_key(item)
            used_counts[key] = used_counts.get(key, 0) + 1
            continue
        if item["rel_id"] in broken_files:
            continue
        pool.append(item)
    return {
        "selected": _round_robin(pool, used_counts)[:count],
        "available": len(pool),
        "matched_folders": matched,
        "labels": labels,
    }


def output_filename(index, batch_stamp):
    """Nama file hasil cuci berkode Worker: GOYANG_YYYYMMDD_HHMMSS_NN.mp4."""
    return f"{FILE_CODE}_{batch_stamp}_{index:02d}.mp4"


def caption_for(item, index, total):
    """Caption Telegram: label winning bila ada + nomor urut."""
    info = classify(item["rel_id"])
    if info["lane"] == "winning":
        return f"{info['label']} • {index}/{total}"
    return f"{index}/{total}"


def parse_resend_spec(spec):
    """Spesifikasi kirim ulang dari Worker: "3,5/10".

    Mengembalikan (indices, total): nomor 1-based dalam batch
    terakhir dan total batch itu. ValueError bila tidak valid.
    """
    match = re.fullmatch(r"([0-9]+(?:,[0-9]+)*)/(\d{1,3})", (spec or "").strip())
    if not match:
        raise ValueError(f"spesifikasi kirim ulang tidak valid: {spec!r}")
    indices = sorted({int(x) for x in match.group(1).split(",")})
    total = int(match.group(2))
    if total < 1 or total > MAX_COUNT or any(i < 1 or i > total for i in indices):
        raise ValueError(f"nomor kirim ulang di luar batch: {spec!r}")
    return indices, total


def pick_resend_items(items, used_ordered, indices, total, last_batch=None):
    """Pilih item nomor tertentu dari batch terakhir.

    used_ordered adalah used_files sesuai urutan kirim (Worker
    menambahkannya per video terkirim), jadi total entri terakhir
    adalah batch terakhir nomor 1..total — selama belum ada ambil
    lain sesudah batch itu. Mengembalikan [(nomor, item), ...];
    item None bila file sumber sudah tidak ada di folder Drive.
    """
    by_rel_id = {item["rel_id"]: item for item in items}
    # Peta nomor batch terakhir (batch sesudah fitur ini) paling
    # tepat: nomor caption tetap cocok walau ada video gagal.
    mapped = {
        e["idx"]: e["rel_id"]
        for e in (last_batch or [])
        if isinstance(e, dict) and e.get("total") == total
        and isinstance(e.get("idx"), int) and isinstance(e.get("rel_id"), str)
    }
    if mapped:
        # Peta batch terakhir ada: nomor yang tidak ada di peta adalah
        # nomor yang gagal terkirim, file-nya tidak tercatat. Jangan
        # menebak dari urutan used_files — tebakan itu menggeser nomor
        # dan mengirim ulang video tetangganya (terjadi 2026-12-22:
        # kirim ulang 3 dari 5 malah mengirim nomor 2 lagi).
        return [(idx, by_rel_id.get(mapped[idx]) if idx in mapped else None)
                for idx in indices]
    # Cadangan batch lama sebelum peta tercatat: total entri
    # terpakai terakhir adalah batch itu nomor 1..total.
    if len(used_ordered) < total:
        raise ValueError("catatan file terpakai lebih sedikit dari total batch")
    batch = used_ordered[-total:]
    return [(idx, by_rel_id.get(batch[idx - 1])) for idx in indices]


# ---------------------------------------------------------------------------
# Telegram
# ---------------------------------------------------------------------------

def thread_id_value():
    if THREAD_ID_RAW.isdigit():
        value = int(THREAD_ID_RAW)
        return value if value != 1 else None
    return None


def telegram_payload(extra=None):
    payload = {"chat_id": CHAT_ID}
    thread_id = thread_id_value()
    if thread_id is not None:
        payload["message_thread_id"] = thread_id
    if extra:
        payload.update(extra)
    return payload


def _thread_not_found(response):
    try:
        body = response.json()
    except Exception:
        return False
    return "message thread not found" in str(body.get("description", ""))


def telegram_post(method, data, timeout=30, files=None):
    url = f"{TELEGRAM_API_BASE}/bot{TELEGRAM_BOT_TOKEN}/{method}"
    response = requests.post(url, data=data, files=files, timeout=timeout)
    if "message_thread_id" in data and _thread_not_found(response):
        retry_data = {k: v for k, v in data.items() if k != "message_thread_id"}
        if files:
            for fh in files.values():
                # files bisa berupa file object atau tuple
                # (nama, file object, mime) untuk sendDocument.
                handle = fh[1] if isinstance(fh, tuple) else fh
                handle.seek(0)
        response = requests.post(url, data=retry_data, files=files, timeout=timeout)
    return response


def send_status(text):
    global STATUS_MESSAGE_ID
    if not TELEGRAM_BOT_TOKEN or not CHAT_ID:
        print(f"[status] {text}", flush=True)
        return None
    try:
        response = telegram_post("sendMessage", telegram_payload({"text": text}))
        if response.status_code != 200:
            print(f"[status] sendMessage gagal HTTP {response.status_code}", flush=True)
            return None
        message_id = (response.json().get("result") or {}).get("message_id")
        with _STATUS_LOCK:
            STATUS_MESSAGE_ID = int(message_id) if message_id is not None else None
        return STATUS_MESSAGE_ID
    except Exception as exc:
        print(f"[status] sendMessage error: {type(exc).__name__}", flush=True)
        return None


def edit_status(text):
    with _STATUS_LOCK:
        message_id = STATUS_MESSAGE_ID
    if not message_id or not TELEGRAM_BOT_TOKEN or not CHAT_ID:
        print(f"[status] {text}", flush=True)
        return False
    try:
        response = requests.post(
            f"{TELEGRAM_API_BASE}/bot{TELEGRAM_BOT_TOKEN}/editMessageText",
            data={"chat_id": CHAT_ID, "message_id": message_id, "text": text},
            timeout=30,
        )
        return response.status_code == 200
    except Exception:
        return False


def send_telegram_message(text):
    if not TELEGRAM_BOT_TOKEN or not CHAT_ID:
        print(f"[telegram] {text}", flush=True)
        return False
    try:
        response = telegram_post("sendMessage", telegram_payload({"text": text}))
        return response.status_code == 200
    except Exception as exc:
        print(f"[telegram] sendMessage error: {type(exc).__name__}", flush=True)
        return False


def send_source_choice(count, sources):
    """Tanya sumber lewat tombol inline bila ada batch DAN folder produk."""
    text = (
        f"📦 Di folder ini ada dua sumber stok reguler:\n"
        f"• Batch campuran: sisa {sources['batch']} video\n"
        f"• Folder produk: sisa {sources['product']} video "
        f"dari {sources['product_folders']} folder produk\n\n"
        f"Mau ambil {count} video dari mana?"
    )
    keyboard = {"inline_keyboard": [[
        {"text": "📦 Dari batch", "callback_data": f"src:batch:{count}"},
        {"text": "🛍️ Dari produk", "callback_data": f"src:product:{count}"},
        {"text": "🔀 Campur", "callback_data": f"src:mixed:{count}"},
    ]]}
    if not TELEGRAM_BOT_TOKEN or not CHAT_ID:
        print(f"[telegram] {text}", flush=True)
        return False
    try:
        import json as _json
        response = telegram_post(
            "sendMessage",
            telegram_payload({"text": text, "reply_markup": _json.dumps(keyboard)}),
        )
        return response.status_code == 200
    except Exception as exc:
        print(f"[telegram] sendMessage error: {type(exc).__name__}", flush=True)
        return False


def send_telegram_video(video_path, caption, duration=None):
    """Kirim hasil cuci sebagai video biasa (format awal sebelum GOYANG).

    Dokumen berkode GOYANG dicoba 2026-12-18..21, tetapi sebagian
    video diubah Telegram jadi animasi GIF dan nama kodenya hilang,
    label MIME dan trek audio senyap tidak menolong. Keputusan
    pengguna 2026-12-21: kembali ke video biasa seperti awal.
    """
    data = telegram_payload(
        {"width": TARGET_WIDTH, "height": TARGET_HEIGHT, "supports_streaming": "true"}
    )
    if duration is not None:
        data["duration"] = int(round(duration))
    if caption:
        data["caption"] = caption[:1024]
    # Upload ke Telegram kadang menggantung di satu koneksi lambat
    # (terjadi 2026-12-22: status "Mengirim 1/5" diam ~9 menit).
    # Batas per percobaan dipendekkan dan dicoba ulang lewat koneksi
    # baru; perilaku lain (format, caption, urutan) tidak berubah.
    last_error = None
    for attempt in range(1, 4):
        try:
            with open(video_path, "rb") as video_file:
                response = telegram_post(
                    "sendVideo", data, timeout=(15, 180),
                    files={"video": video_file},
                )
        except requests.RequestException as exc:
            last_error = exc
            print(f"[telegram] sendVideo percobaan {attempt} "
                  f"gagal: {type(exc).__name__}", flush=True)
            if attempt < 3:
                edit_status(
                    f"🔁 Upload ke Telegram lambat, mencoba lagi "
                    f"({attempt + 1}/3)...")
                time.sleep(5 * attempt)
            continue
        if response.status_code == 200:
            return
        last_error = RuntimeError(
            f"sendVideo gagal HTTP {response.status_code}")
        if response.status_code == 429:
            try:
                wait = int(response.json()["parameters"]["retry_after"])
            except Exception:
                wait = 15
            print(f"[telegram] sendVideo kena batas Telegram, "
                  f"tunggu {wait} detik", flush=True)
            if attempt < 3:
                edit_status(
                    f"⏳ Telegram menyuruh tunggu {wait} detik, "
                    f"lalu kirim ulang otomatis...")
                time.sleep(min(wait, 90))
            continue
        if response.status_code < 500:
            break
        print(f"[telegram] sendVideo percobaan {attempt} "
              f"HTTP {response.status_code}", flush=True)
        if attempt < 3:
            time.sleep(5 * attempt)
    raise last_error


# ---------------------------------------------------------------------------
# Sinkronisasi state ke Worker
# ---------------------------------------------------------------------------

def _worker_post(path, payload):
    if not WORKER_URL or not TOPIC_KEY:
        return "skipped"
    headers = {"Content-Type": "application/json"}
    if MARK_USED_SECRET:
        headers["Authorization"] = f"Bearer {MARK_USED_SECRET}"
    try:
        response = requests.post(
            f"{WORKER_URL.rstrip('/')}{path}", json=payload, headers=headers, timeout=30
        )
        if response.status_code != 200:
            print(f"[worker] {path} gagal HTTP {response.status_code}", flush=True)
            return "failed"
        return "ok"
    except Exception as exc:
        print(f"[worker] {path} error: {type(exc).__name__}", flush=True)
        return "failed"


def fetch_state():
    """
    Ambil used_files + broken_files dari Worker.

    Daftar ini sengaja tidak lewat client_payload dispatch (batas
    ukuran payload). Bila Worker terkonfigurasi tetapi pengambilan
    gagal, batch dibatalkan agar tidak ada stok terambil dua kali.
    """
    if not WORKER_URL or not TOPIC_KEY:
        return set(), set(), [], []
    headers = {"Content-Type": "application/json"}
    if MARK_USED_SECRET:
        headers["Authorization"] = f"Bearer {MARK_USED_SECRET}"
    try:
        response = requests.post(
            f"{WORKER_URL.rstrip('/')}/used-files",
            json={"topic_key": TOPIC_KEY},
            headers=headers,
            timeout=30,
        )
        data = response.json()
    except Exception as exc:
        fail_with_telegram(
            "Gagal mengambil catatan stok dari Worker. Batch dibatalkan "
            "agar tidak ada video terambil dua kali; coba lagi beberapa saat."
        )
        raise AssertionError from exc  # tidak tercapai
    if response.status_code != 200 or not isinstance(data.get("used_files"), list):
        fail_with_telegram(
            f"Gagal mengambil catatan stok dari Worker (HTTP {response.status_code}). "
            "Batch dibatalkan agar tidak ada video terambil dua kali; "
            "cek secret MARK_USED_SECRET di Worker dan GitHub Actions."
        )
    used_ordered = [str(x) for x in data["used_files"]]
    used = set(used_ordered)
    broken = {str(x) for x in data.get("broken_files") or []}
    last_batch = data.get("last_batch") if isinstance(data.get("last_batch"), list) else []
    return used, broken, used_ordered, last_batch


def report_progress(used=None, broken=None, cache=None, batch_done=False, last_batch=None):
    payload = {"topic_key": TOPIC_KEY}
    if used:
        payload["used_files"] = list(used)
    if broken:
        payload["broken_files"] = list(broken)
    if cache is not None:
        payload["stock_cache"] = cache
    if last_batch is not None:
        payload["last_batch"] = last_batch
    if batch_done:
        payload["batch_done"] = True
    if len(payload) == 1:
        return "skipped"
    return _worker_post("/mark-used", payload)


def fail_with_telegram(message):
    print(f"[error] {message}", file=sys.stderr, flush=True)
    report_progress(batch_done=True)
    if not edit_status(f"❌ Stok Video iPhone gagal:\n{message}"):
        send_telegram_message(f"❌ Stok Video iPhone gagal:\n{message}")
    sys.exit(1)


# ---------------------------------------------------------------------------
# Listing & unduh selektif Drive
# ---------------------------------------------------------------------------

def _is_video_name(name):
    return Path(str(name)).suffix.lower() in VIDEO_EXTENSIONS


def find_videos(folder):
    videos = [
        p for p in Path(folder).rglob("*")
        if p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS
    ]
    return sorted(videos, key=lambda p: str(p).lower())


def list_drive_videos(url, output_dir):
    """
    Daftar video folder induk tanpa mengunduh semuanya.

    Mengembalikan list {rel_id, drive_id, local_path}. Bila listing
    selektif gagal, fallback unduh folder penuh lalu pindai lokal.
    Folder kosong/tidak terakses -> error jelas ke Telegram.
    """
    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    print("[drive] Mendata folder stok ...", flush=True)
    listing = None
    try:
        listing = gdown.download_folder(
            url=url, output=str(output_dir), quiet=True,
            use_cookies=False, skip_download=True,
        )
    except Exception as exc:
        print(f"[drive] Listing selektif gagal ({type(exc).__name__}); fallback unduh penuh.", flush=True)
    if listing:
        videos = []
        seen = set()
        for item in listing:
            rel_id = str(getattr(item, "path", "")).replace("\\", "/")
            if not rel_id or not _is_video_name(rel_id) or rel_id in seen:
                continue
            seen.add(rel_id)
            videos.append({
                "rel_id": rel_id,
                "drive_id": getattr(item, "id", None),
                "local_path": output_dir / rel_id,
            })
        if videos:
            print(f"[drive] Terdata {len(videos)} video (belum diunduh).", flush=True)
            return videos
        fail_with_telegram(
            "Folder stok tidak berisi video. Pastikan subfolder batch-*/winning-* "
            "sudah terisi video dan folder dibagikan 'siapa saja yang memiliki link', "
            "lalu ketik /stok lagi."
        )
    print("[drive] Mengunduh folder stok (fallback) ...", flush=True)
    try:
        result = gdown.download_folder(
            url=url, output=str(output_dir), quiet=True, use_cookies=False
        )
    except Exception as exc:
        fail_with_telegram(
            f"Gagal mengakses folder stok di Google Drive ({type(exc).__name__}). "
            "Pastikan link benar dan dibagikan 'siapa saja yang memiliki link', "
            "atau atur ulang dengan /folder <link>."
        )
        return []
    if not result:
        fail_with_telegram(
            "Folder stok kosong atau tidak dapat diakses. Pastikan link folder "
            "induk benar dan dibagikan 'siapa saja yang memiliki link', "
            "atau atur ulang dengan /folder <link>."
        )
    return [
        {
            "rel_id": path.relative_to(output_dir).as_posix(),
            "drive_id": None,
            "local_path": path,
        }
        for path in find_videos(output_dir)
    ]


def download_one(item):
    local_path = Path(item["local_path"])
    if local_path.exists() and local_path.stat().st_size > 0:
        return item
    drive_id = item.get("drive_id")
    if not drive_id:
        raise RuntimeError("File terpilih tidak ditemukan lokal.")
    local_path.parent.mkdir(parents=True, exist_ok=True)
    result = gdown.download(
        url=f"https://drive.google.com/uc?id={drive_id}",
        output=str(local_path), quiet=True, use_cookies=False,
    )
    if not result or not local_path.exists() or local_path.stat().st_size == 0:
        raise RuntimeError("Gagal mengunduh satu video terpilih dari Drive.")
    return item


# ---------------------------------------------------------------------------
# Cuci video
# ---------------------------------------------------------------------------

def probe_stream(video_path):
    """Info stream video pertama via ffprobe; rusak -> BrokenVideoError."""
    result = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries",
            "stream=width,height,color_transfer,color_primaries,color_space,duration",
            "-show_entries", "format=duration",
            "-of", "json", str(video_path),
        ],
        capture_output=True, text=True, check=False,
    )
    if result.returncode != 0:
        raise BrokenVideoError("ffprobe tidak dapat membaca file sumber.")
    try:
        data = json.loads(result.stdout)
        stream = (data.get("streams") or [{}])[0]
        duration = float(stream.get("duration") or data.get("format", {}).get("duration"))
    except Exception as exc:
        raise BrokenVideoError("File sumber tidak punya stream video valid.") from exc
    if not stream.get("width") or duration <= 0:
        raise BrokenVideoError("File sumber tidak punya stream video valid.")
    stream["_duration"] = duration
    return stream


_ZSCALE_AVAILABLE = None


def zscale_available():
    global _ZSCALE_AVAILABLE
    if _ZSCALE_AVAILABLE is None:
        try:
            result = subprocess.run(
                ["ffmpeg", "-hide_banner", "-filters"],
                capture_output=True, text=True, check=False, timeout=30,
            )
            _ZSCALE_AVAILABLE = " zscale " in result.stdout
        except Exception:
            _ZSCALE_AVAILABLE = False
    return _ZSCALE_AVAILABLE


def build_video_filter(stream):
    """
    Filter cuci: (tone-map HDR bila perlu) scale+crop 1080x1920,
    setsar, fps CFR 30, yuv420p.

    Rotasi iPhone: ffmpeg menerapkan display matrix secara bawaan
    (autorotate) sebelum filter, jadi dimensi di sini sudah tegak.
    """
    transfer = str(stream.get("color_transfer") or "").lower()
    is_hdr = transfer in ("smpte2084", "arib-std-b67")
    scale_crop = (
        f"scale={TARGET_WIDTH}:{TARGET_HEIGHT}:force_original_aspect_ratio=increase:flags=lanczos,"
        f"crop={TARGET_WIDTH}:{TARGET_HEIGHT},setsar=1,fps={TARGET_FPS}"
    )
    if is_hdr and zscale_available():
        # HDR (PQ/HLG, bt2020) -> linear -> tone-map hable -> bt709 SDR.
        return (
            "zscale=t=linear:npl=100,format=gbrpf32le,"
            "zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
            "zscale=t=bt709:m=bt709:r=tv,"
            f"{scale_crop},format=yuv420p"
        )
    if is_hdr:
        # Fallback tanpa zscale: konversi colorspace bt2020 -> bt709.
        # Tidak seakurat tone-map, tetapi warna tidak dibiarkan mentah.
        return f"{scale_crop},colorspace=all=bt709:iall=bt2020,format=yuv420p"
    return f"{scale_crop},format=yuv420p"


def wash_one(item, output_path):
    """Unduh + cuci satu video. Mengembalikan info hasil."""
    download_one(item)
    stream = probe_stream(item["local_path"])
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    video_filter = build_video_filter(stream)
    last_error = None
    for attempt, quality in enumerate(QUALITY_LADDER, start=1):
        command = [
            "ffmpeg", "-y",
            "-i", str(item["local_path"]),
            "-vf", video_filter,
            "-map", "0:v:0",
            "-an",
            "-map_metadata", "-1",
            "-map_chapters", "-1",
            "-c:v", "libx264",
            "-preset", quality["preset"],
            "-crf", str(quality["crf"]),
            "-profile:v", "high",
            "-level", "4.2",
            "-pix_fmt", "yuv420p",
            "-r", str(TARGET_FPS),
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-colorspace", "bt709",
            "-movflags", "+faststart",
            str(output_path),
        ]
        result = subprocess.run(command, capture_output=True, text=True, check=False)
        if result.returncode != 0:
            tail = "\n".join(result.stderr.strip().splitlines()[-5:])
            raise BrokenVideoError(f"ffmpeg gagal mencuci video sumber. {tail[:300]}")
        size = output_path.stat().st_size
        print(
            f"[cuci] percobaan {attempt} CRF {quality['crf']} -> {size / 1048576:.2f} MB",
            flush=True,
        )
        if size <= MAX_TELEGRAM_SEND_BYTES:
            return {"duration": stream["_duration"], "size": size, "crf": quality["crf"]}
        last_error = size
    raise RuntimeError(
        f"Hasil cuci tetap {last_error / 1048576:.1f} MB, melewati batas "
        "kirim Telegram 50 MB. Video sumber terlalu panjang/besar."
    )


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def format_stock_message(counts, used_count, broken_count):
    lines = ["📦 Stok topik ini:"]
    regular = counts["regular"]
    lines.append(f"• Reguler: sisa {regular['unused']} dari {regular['total']} video")
    sources = counts.get("sources") or {}
    if sources:
        batch = sources.get("batch") or {"total": 0, "unused": 0}
        product = sources.get("product") or {"total": 0, "unused": 0}
        lines.append(f"  - 📦 Batch: sisa {batch['unused']} dari {batch['total']}")
        lines.append(f"  - 🛍️ Produk: sisa {product['unused']} dari {product['total']}")
        folders = sources.get("product_folders") or {}
        for name in sorted(folders):
            entry = folders[name]
            lines.append(f"      {name}: sisa {entry['unused']} dari {entry['total']}")
    winning = counts["winning"]
    if winning:
        lines.append("• Winning:")
        for label in sorted(winning):
            entry = winning[label]
            lines.append(f"  - {label}: sisa {entry['unused']} dari {entry['total']}")
    else:
        lines.append("• Winning: belum ada folder winning-*")
    lines.append(f"📦 Terpakai: {used_count} file, rusak terlewati: {broken_count} file")
    lines.append("Ketik ambil 20, ambil batch 20, ambil produk 20, atau ambil <kata kunci> 20 (winning).")
    return "\n".join(lines)


def format_duration(seconds):
    total = max(0, int(round(seconds)))
    minutes, secs = divmod(total, 60)
    if minutes:
        return f"{minutes} menit {secs} detik"
    return f"{secs} detik"


def process_duration_seconds(started_monotonic):
    # Utamakan waktu sejak perintah diterima Worker (requested_at,
    # epoch milidetik) agar durasi mencakup antrean/setup Actions;
    # fallback ke umur skrip ini bila tidak tersedia.
    try:
        requested_at = int(REQUESTED_AT_RAW) / 1000
    except (TypeError, ValueError):
        requested_at = 0
    if requested_at > 0:
        elapsed = time.time() - requested_at
        if 0 <= elapsed < 6 * 3600:
            return elapsed
    return time.monotonic() - started_monotonic


def lane_description(mode, keyword, source="mixed"):
    if mode == "winning":
        return "winning"
    if mode == "keyword":
        return f'winning "{keyword}"'
    if source == "batch":
        return "batch"
    if source == "product":
        return "folder produk"
    return "reguler"


def main():
    started_at = time.monotonic()
    missing = [
        name for name, value in [
            ("TELEGRAM_BOT_TOKEN", TELEGRAM_BOT_TOKEN),
            ("CHAT_ID", CHAT_ID),
            ("FOLDER_URL", FOLDER_URL),
        ] if not value
    ]
    if missing:
        fail_with_telegram(
            "Environment variable wajib belum terisi: " + ", ".join(missing) +
            ". Cek secret GitHub Actions (TELEGRAM_BOT_TOKEN) dan folder topik."
        )
    if "drive.google.com" not in FOLDER_URL:
        fail_with_telegram(
            "Link folder tersimpan bukan link Google Drive. Atur ulang dengan /folder <link>."
        )
    if MODE not in ("regular", "winning", "keyword"):
        fail_with_telegram(f"Mode ambil tidak dikenal: {MODE}.")

    used_files, broken_files, used_ordered, last_batch = fetch_state()
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    send_status("📥 Memeriksa stok di folder Drive...")
    items = list_drive_videos(FOLDER_URL, STOCK_DIR)
    counts = stock_counts(items, used_files, broken_files)

    if JOB == "stok":
        report_progress(cache=counts, batch_done=True)
        message = format_stock_message(counts, len(used_files), len(broken_files))
        if not edit_status(message):
            send_telegram_message(message)
        return

    if JOB == "kirim_ulang":
        # Kirim ulang nomor tertentu dari batch terakhir (mis. yang
        # berubah jadi GIF). File sudah tercatat terpakai, jadi
        # tidak ditandai ulang dan stok tidak berkurang lagi.
        try:
            indices, total = parse_resend_spec(KEYWORD)
            picked = pick_resend_items(items, used_ordered, indices, total, last_batch)
        except ValueError as exc:
            fail_with_telegram(f"Kirim ulang dibatalkan: {exc}.")
            return
        missing = [idx for idx, item in picked if item is None]
        if missing:
            fail_with_telegram(
                "Kirim ulang dibatalkan: file sumber nomor "
                + ", ".join(map(str, missing))
                + " sudah tidak ada di folder Drive."
            )
            return
        batch_stamp = datetime.now(timezone(timedelta(hours=7))).strftime(
            "%Y%m%d_%H%M%S"
        )
        sent = 0
        for idx, item in picked:
            output_path = OUTPUT_DIR / output_filename(idx, batch_stamp)
            try:
                info = wash_one(item, output_path)
                send_telegram_video(
                    output_path,
                    caption=f"kirim ulang {idx}/{total}",
                    duration=info["duration"],
                )
                sent += 1
            except Exception as exc:
                print(f"[kirim-ulang] Nomor {idx}/{total} gagal: {type(exc).__name__}", flush=True)
        report_progress(batch_done=True)
        if not sent:
            fail_with_telegram("Semua kirim ulang gagal diproses/dikirim. Cek log workflow untuk detailnya.")
            return
        final_text = f"✅ Kirim ulang selesai: {sent} video terkirim."
        if not edit_status(final_text):
            send_telegram_message(final_text)
        return

    try:
        count = int(COUNT_RAW)
    except (TypeError, ValueError):
        fail_with_telegram(f"Jumlah video tidak valid: {COUNT_RAW!r}. Harus 1-{MAX_COUNT}.")
        return
    if count < 1 or count > MAX_COUNT:
        fail_with_telegram(f"Jumlah video tidak valid: {count}. Harus 1-{MAX_COUNT}.")

    source = SOURCE
    if MODE == "regular" and source == "ask":
        sources = regular_sources(items, used_files, broken_files)
        if sources["batch"] > 0 and sources["product"] > 0:
            report_progress(cache=counts, batch_done=True)
            if not send_source_choice(count, sources):
                send_telegram_message(
                    "📦 Ada stok batch dan folder produk. Ketik "
                    f"ambil batch {count}, ambil produk {count}, atau ambil campur {count}."
                )
            return
        source = "batch" if sources["batch"] > 0 else "product"
    selection = select_stock(items, used_files, broken_files, MODE, KEYWORD, count, source)
    selected = selection["selected"]
    total = len(selected)
    lane = lane_description(MODE, KEYWORD, source)

    if not selection["matched_folders"]:
        report_progress(cache=counts, batch_done=True)
        if MODE == "keyword":
            labels = selection["labels"]
            message = (
                f'⚠️ Tidak ada folder winning yang cocok dengan kata kunci "{KEYWORD}".\n'
                + (
                    "Label winning yang tersedia:\n" + "\n".join(f"• {label}" for label in labels)
                    + "\nContoh: ambil " + (labels[0] if labels else "cushion") + " 20"
                    if labels else
                    "Belum ada folder winning-* di folder stok. Buat subfolder "
                    "winning-<produk>-<merk>-<tanggal> lalu isi video winning-nya."
                )
            )
        elif MODE == "winning":
            message = (
                "⚠️ Belum ada folder winning-* di folder stok. Buat subfolder "
                "winning-<produk>-<merk>-<tanggal> lalu isi video winning-nya, "
                "atau ketik ambil 20 untuk stok reguler."
            )
        else:
            message = (
                "⚠️ Tidak ada stok reguler (subfolder batch-*) di folder stok. "
                "Tambahkan subfolder batch-<tanggal> berisi video, lalu coba lagi."
            )
        if not edit_status(message):
            send_telegram_message(message)
        return

    if total == 0:
        report_progress(cache=counts, batch_done=True)
        message = (
            f"⚠️ Stok {lane} habis: 0 video belum terpakai. "
            "Tambahkan batch baru ke folder stok atau ketik /resetstok "
            "untuk mengulang stok topik ini."
        )
        if not edit_status(message):
            send_telegram_message(message)
        return

    shortage = selection["available"] < count
    edit_status(
        f"🔍 Stok {lane} tersedia {selection['available']} video. "
        f"Mengambil {total} video"
        + (f" (kurang {count - selection['available']} dari permintaan; "
           "kekurangan tidak diisi dari jalur lain)" if shortage else "")
        + "..."
    )

    # Pipeline: unduh+cuci paralel 3, kirim berurutan begitu siap.
    # Future diiterasi sesuai urutan pilihan, jadi urutan kirim
    # terjaga sementara render berikutnya berjalan di latar.
    newly_used = []
    sent_entries = []
    newly_broken = []
    failures = []
    retry_jobs = []
    sync_failed = False
    batch_stamp = datetime.now(timezone(timedelta(hours=7))).strftime(
        "%Y%m%d_%H%M%S"
    )
    with ThreadPoolExecutor(max_workers=PARALLEL_WORKERS) as pool:
        futures = []
        for idx, item in enumerate(selected, start=1):
            output_path = OUTPUT_DIR / output_filename(idx, batch_stamp)
            futures.append((idx, item, output_path, pool.submit(wash_one, item, output_path)))
        for idx, item, output_path, future in futures:
            try:
                info = future.result()
            except BrokenVideoError as exc:
                newly_broken.append(item["rel_id"])
                failures.append(idx)
                print(f"[batch] Video {idx}/{total} rusak, dilewati.", flush=True)
                report_progress(broken=[item["rel_id"]])
                edit_status(f"⚠️ Video {idx}/{total} rusak dan dilewati. Melanjutkan...")
                continue
            except Exception as exc:
                failures.append(idx)
                retry_jobs.append((idx, item, output_path))
                print(f"[batch] Video {idx}/{total} gagal: {type(exc).__name__}", flush=True)
                edit_status(f"⚠️ Video {idx}/{total} gagal diproses. Melanjutkan...")
                continue
            try:
                edit_status(f"📤 Mengirim video {idx}/{total} ke Telegram...")
                send_telegram_video(
                    output_path,
                    caption=caption_for(item, idx, total),
                    duration=info["duration"],
                )
            except Exception as exc:
                failures.append(idx)
                retry_jobs.append((idx, item, output_path))
                print(f"[batch] Kirim video {idx}/{total} gagal: {type(exc).__name__}", flush=True)
                continue
            newly_used.append(item["rel_id"])
            sent_entries.append({"idx": idx, "rel_id": item["rel_id"], "total": total})
            if report_progress(used=[item["rel_id"]]) == "failed":
                sync_failed = True
            edit_status(f"✅ Terkirim {len(newly_used)}/{total} video ({lane})...")

    # Nomor yang gagal dicoba ulang sekali di akhir batch, supaya
    # urutan tidak lompat dan tidak perlu kirim ulang manual.
    for idx, item, output_path in retry_jobs:
        edit_status(f"🔁 Mencoba ulang video {idx}/{total}...")
        try:
            info = wash_one(item, output_path)
            send_telegram_video(
                output_path,
                caption=caption_for(item, idx, total),
                duration=info["duration"],
            )
        except Exception as exc:
            print(f"[batch] Ulang video {idx}/{total} tetap gagal: "
                  f"{type(exc).__name__}", flush=True)
            continue
        failures.remove(idx)
        newly_used.append(item["rel_id"])
        sent_entries.append({"idx": idx, "rel_id": item["rel_id"],
                             "total": total})
        if report_progress(used=[item["rel_id"]]) == "failed":
            sync_failed = True
        edit_status(f"✅ Terkirim {len(newly_used)}/{total} video ({lane})...")

    # Hitungan akhir setelah batch ini.
    final_counts = stock_counts(
        items, used_files | set(newly_used), broken_files | set(newly_broken)
    )
    report_progress(cache=final_counts, batch_done=True, last_batch=sent_entries)

    if not newly_used:
        fail_with_telegram(
            f"Semua {total} video {lane} gagal diproses/dikirim. "
            "Cek log workflow untuk detailnya, lalu coba lagi."
        )

    if MODE == "regular":
        remaining = final_counts["regular"]["unused"]
        remaining_text = f"Sisa stok reguler: {remaining} video."
    elif MODE == "winning":
        remaining = sum(v["unused"] for v in final_counts["winning"].values())
        remaining_text = f"Sisa stok winning: {remaining} video."
    else:
        remaining = selection["available"] - len(newly_used)
        remaining_text = f'Sisa stok winning "{KEYWORD}": {max(remaining, 0)} video.'
    lines = [
        f"✅ Selesai! {len(newly_used)} video {lane} terkirim.",
        f"⏱️ Durasi proses: {format_duration(process_duration_seconds(started_at))}.",
        f"📦 {remaining_text}",
    ]
    if shortage:
        lines.append(
            f"⚠️ Permintaan {count} hanya terpenuhi {selection['available']} "
            "karena stok jalur ini kurang; kekurangan tidak diisi dari jalur lain."
        )
    if failures:
        lines.append(
            f"⚠️ {len(failures)} video gagal/dilewati (nomor {', '.join(map(str, failures))})."
        )
    if final_counts["regular"]["unused"] < 40 and MODE == "regular":
        lines.append("⚠️ Stok reguler menipis (<40). Sempatkan produksi batch baru.")
    if sync_failed:
        lines.append(
            "⚠️ Sinkronisasi catatan stok ke Worker sempat gagal; video yang "
            "terkirim mungkin terambil ulang di batch berikutnya."
        )
    final_text = "\n".join(lines)
    if not edit_status(final_text):
        send_telegram_message(final_text)


if __name__ == "__main__":
    main()
