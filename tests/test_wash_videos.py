#!/usr/bin/env python3
"""Tes seleksi stok + cuci video sintetis untuk wash_videos.py.

Jalankan: python3 -m pytest tests/test_wash_videos.py
atau tanpa pytest: python3 tests/test_wash_videos.py
"""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import wash_videos as wv


def items(*rel_ids):
    return [{"rel_id": r, "drive_id": f"id-{i}", "local_path": Path(r)}
            for i, r in enumerate(rel_ids)]


STOCK = items(
    "batch-28des/c.mp4",
    "batch-13des/a.mp4",
    "batch-13des/b.mp4",
    "winning-cushion-merk-a-14des/w2.mp4",
    "winning-cushion-merk-a-13des/w1.mp4",
    "winning-cushion-merk-b-15des/w3.mp4",
    "winning-tas-merk-c-15des/w4.mp4",
)


def rels(selected):
    return [i["rel_id"] for i in selected]


def test_classify():
    assert wv.classify("batch-13des/a.mp4")["lane"] == "regular"
    info = wv.classify("winning-cushion-merk-a-13des/w1.mp4")
    assert info["lane"] == "winning"
    assert info["label"] == "cushion merk a"
    assert wv.classify("lepas.mp4")["lane"] == "regular"


def test_regular_hanya_batch_tertua_dulu():
    result = wv.select_stock(STOCK, set(), set(), "regular", "", 2)
    assert rels(result["selected"]) == ["batch-13des/a.mp4", "batch-13des/b.mp4"]
    assert result["available"] == 3


def test_winning_semua_bergiliran_antar_produk():
    result = wv.select_stock(STOCK, set(), set(), "winning", "", 10)
    assert rels(result["selected"]) == [
        "winning-cushion-merk-a-13des/w1.mp4",
        "winning-cushion-merk-b-15des/w3.mp4",
        "winning-tas-merk-c-15des/w4.mp4",
        "winning-cushion-merk-a-14des/w2.mp4",
    ]


def test_reguler_bergiliran_antar_folder_produk():
    stock = items(
        "produk-cushion/c1.mp4", "produk-cushion/c2.mp4", "produk-cushion/c3.mp4",
        "produk-tas/t1.mp4", "produk-tas/t2.mp4", "produk-tas/t3.mp4",
        "produk-sepatu/s1.mp4", "produk-sepatu/s2.mp4", "produk-sepatu/s3.mp4",
    )
    result = wv.select_stock(stock, set(), set(), "regular", "", 7)
    assert rels(result["selected"]) == [
        "produk-cushion/c1.mp4", "produk-sepatu/s1.mp4", "produk-tas/t1.mp4",
        "produk-cushion/c2.mp4", "produk-sepatu/s2.mp4", "produk-tas/t2.mp4",
        "produk-cushion/c3.mp4",
    ]


def test_reguler_folder_produk_di_dalam_batch():
    stock = items(
        "batch-13des/cushion/c1.mp4", "batch-13des/cushion/c2.mp4",
        "batch-13des/tas/t1.mp4", "batch-13des/tas/t2.mp4",
    )
    result = wv.select_stock(stock, set(), set(), "regular", "", 4)
    assert rels(result["selected"]) == [
        "batch-13des/cushion/c1.mp4", "batch-13des/tas/t1.mp4",
        "batch-13des/cushion/c2.mp4", "batch-13des/tas/t2.mp4",
    ]


def test_40_folder_produk_rotasi_antar_pengambilan():
    stock = items(*[f"produk-{i:02d}/v{j}.mp4" for i in range(1, 41) for j in (1, 2)])
    first = wv.select_stock(stock, set(), set(), "regular", "", 20)
    assert rels(first["selected"]) == [f"produk-{i:02d}/v1.mp4" for i in range(1, 21)]
    used = set(rels(first["selected"]))
    second = wv.select_stock(stock, used, set(), "regular", "", 20)
    assert rels(second["selected"]) == [f"produk-{i:02d}/v1.mp4" for i in range(21, 41)]
    used |= set(rels(second["selected"]))
    third = wv.select_stock(stock, used, set(), "regular", "", 20)
    assert rels(third["selected"]) == [f"produk-{i:02d}/v2.mp4" for i in range(1, 21)]


def test_sumber_batch_produk_dipisah():
    stock = items(
        "batch-13des/b1.mp4", "batch-13des/b2.mp4", "batch-13des/b3.mp4",
        "batch-13des/cushion/c1.mp4", "batch-13des/tas/t1.mp4",
        "produk-sepatu/s1.mp4",
    )
    sources = wv.regular_sources(stock, set(), set())
    assert sources == {"batch": 3, "product": 3, "product_folders": 3}
    batch = wv.select_stock(stock, set(), set(), "regular", "", 2, "batch")
    assert rels(batch["selected"]) == ["batch-13des/b1.mp4", "batch-13des/b2.mp4"]
    produk = wv.select_stock(stock, set(), set(), "regular", "", 3, "product")
    assert sorted(rels(produk["selected"])) == [
        "batch-13des/cushion/c1.mp4", "batch-13des/tas/t1.mp4", "produk-sepatu/s1.mp4"]


def test_wadah_batch_dan_produk():
    stock = items(
        "batch/batch-13des/b1.mp4", "batch/batch-13des/b2.mp4",
        "batch/batch-14des/b3.mp4",
        "produk/cushion/c1.mp4", "produk/cushion/c2.mp4",
        "produk/tas/t1.mp4", "produk/tas/t2.mp4",
        "produk/sepatu/s1.mp4",
    )
    sources = wv.regular_sources(stock, set(), set())
    assert sources == {"batch": 3, "product": 5, "product_folders": 3}
    batch = wv.select_stock(stock, set(), set(), "regular", "", 3, "batch")
    assert rels(batch["selected"]) == [
        "batch/batch-13des/b1.mp4", "batch/batch-13des/b2.mp4", "batch/batch-14des/b3.mp4"]
    produk = wv.select_stock(stock, set(), set(), "regular", "", 5, "product")
    assert rels(produk["selected"]) == [
        "produk/cushion/c1.mp4", "produk/sepatu/s1.mp4", "produk/tas/t1.mp4",
        "produk/cushion/c2.mp4", "produk/tas/t2.mp4"]


def test_keyword_spesifik_dan_kekurangan_tidak_diisi_reguler():
    result = wv.select_stock(STOCK, set(), set(), "keyword", "cushion merk a", 20)
    assert rels(result["selected"]) == [
        "winning-cushion-merk-a-13des/w1.mp4",
        "winning-cushion-merk-a-14des/w2.mp4",
    ]
    assert result["available"] == 2  # kurang, tidak diisi batch reguler


def test_keyword_umum_dan_longgar():
    result = wv.select_stock(STOCK, set(), set(), "keyword", "Cushion", 10)
    assert result["available"] == 3
    result = wv.select_stock(STOCK, set(), set(), "keyword", "cush merk-b", 10)
    assert rels(result["selected"]) == ["winning-cushion-merk-b-15des/w3.mp4"]


def test_keyword_tidak_ketemu():
    result = wv.select_stock(STOCK, set(), set(), "keyword", "sepatu", 5)
    assert result["selected"] == []
    assert result["matched_folders"] is False
    assert "cushion merk a" in result["labels"]


def test_anti_duplikat_dan_rusak():
    used = {"batch-13des/a.mp4"}
    broken = {"batch-13des/b.mp4"}
    result = wv.select_stock(STOCK, used, broken, "regular", "", 10)
    assert rels(result["selected"]) == ["batch-28des/c.mp4"]


def test_stock_counts():
    counts = wv.stock_counts(STOCK, {"batch-13des/a.mp4"}, set())
    assert counts["regular"] == {"total": 3, "unused": 2}
    assert counts["winning"]["cushion merk a"] == {"total": 2, "unused": 2}
    assert counts["winning"]["tas merk c"] == {"total": 1, "unused": 1}


def test_caption():
    assert wv.caption_for(STOCK[4], 1, 20) == "cushion merk a • 1/20"
    assert wv.caption_for(STOCK[1], 3, 20) == "3/20"


def _probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format",
         "-of", "json", str(path)],
        capture_output=True, text=True, check=True,
    )
    return json.loads(out.stdout)


def test_cuci_video_sintetis():
    if not shutil.which("ffmpeg"):
        print("ffmpeg tidak ada, tes cuci dilewati")
        return
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        source = tmp / "sumber.mov"
        # Sumber: 720x1280 24fps + audio + metadata, mirip hasil iPhone.
        subprocess.run(
            ["ffmpeg", "-y", "-f", "lavfi", "-i",
             "testsrc2=size=720x1280:rate=24:duration=2",
             "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
             "-metadata", "com.apple.quicktime.model=iPhone",
             "-metadata", "location=+1.0+2.0/",
             "-c:v", "libx264", "-c:a", "aac", "-shortest", str(source)],
            capture_output=True, check=True,
        )
        item = {"rel_id": "batch-13des/sumber.mov", "drive_id": None,
                "local_path": source}
        output = tmp / "video-001.mp4"
        info = wv.wash_one(item, output)
        assert info["size"] > 0
        data = _probe(output)
        streams = data["streams"]
        assert len(streams) == 1, f"harus 1 stream video saja: {streams}"
        video = streams[0]
        assert video["codec_name"] == "h264"
        assert (video["width"], video["height"]) == (1080, 1920)
        assert video["pix_fmt"] == "yuv420p"
        num, den = video["avg_frame_rate"].split("/")
        assert abs(int(num) / int(den) - 30) < 0.1
        tags = {k.lower() for k in (data.get("format", {}).get("tags") or {})}
        assert not any("apple" in t or "location" in t for t in tags), tags


def test_cuci_hdr_tonemap_atau_fallback():
    if not shutil.which("ffmpeg"):
        print("ffmpeg tidak ada, tes HDR dilewati")
        return
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        source = tmp / "hdr.mp4"
        subprocess.run(
            ["ffmpeg", "-y", "-f", "lavfi", "-i",
             "testsrc2=size=540x960:rate=30:duration=1",
             "-vf", "format=yuv420p10le",
             "-c:v", "libx265", "-x265-params",
             "hdr-opt=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
             "-color_primaries", "bt2020", "-color_trc", "smpte2084",
             "-colorspace", "bt2020nc", str(source)],
            capture_output=True, check=True,
        )
        stream = wv.probe_stream(source)
        assert stream.get("color_transfer") == "smpte2084", stream
        item = {"rel_id": "batch-13des/hdr.mp4", "drive_id": None,
                "local_path": source}
        output = tmp / "video-001.mp4"
        wv.wash_one(item, output)
        data = _probe(output)
        video = data["streams"][0]
        assert (video["width"], video["height"]) == (1080, 1920)
        assert video.get("color_transfer") in ("bt709", None), video
        print(f"zscale tersedia: {wv.zscale_available()}")


def test_output_filename_goyang():
    assert wv.output_filename(1, "20261218_180000") == "GOYANG_20261218_180000_01.mp4"
    assert wv.output_filename(20, "20261218_180000") == "GOYANG_20261218_180000_20.mp4"
    # Awalan kode inilah yang dicocokkan Worker (GOYANG_...).
    assert wv.output_filename(3, "20261218_180000").startswith(wv.FILE_CODE + "_")


def test_format_duration():
    assert wv.format_duration(0) == "0 detik"
    assert wv.format_duration(45) == "45 detik"
    assert wv.format_duration(62) == "1 menit 2 detik"
    assert wv.format_duration(605) == "10 menit 5 detik"


def test_parse_resend_spec():
    assert wv.parse_resend_spec("3/10") == ([3], 10)
    assert wv.parse_resend_spec("5,3,3/10") == ([3, 5], 10)
    for bad in ("", "3", "0/10", "11/10", "3/0", "3/51", "a/10"):
        try:
            wv.parse_resend_spec(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(bad)


def test_pick_resend_items_last_batch_tail():
    items = [{"rel_id": f"batch/batch-2026-12-21/v{i}.mp4"} for i in range(1, 16)]
    used_ordered = [f"batch/batch-2026-12-20/lama{i}.mp4" for i in range(5)] + [
        item["rel_id"] for item in items[:10]
    ]
    picked = wv.pick_resend_items(items, used_ordered, [3, 10], 10)
    assert [idx for idx, _ in picked] == [3, 10]
    assert picked[0][1]["rel_id"].endswith("/v3.mp4")
    assert picked[1][1]["rel_id"].endswith("/v10.mp4")
    # File sumber hilang dari Drive -> item None, bukan video lain.
    picked = wv.pick_resend_items(items[5:], used_ordered, [3], 10)
    assert picked == [(3, None)]


def test_pick_resend_items_last_batch_map_skips_failures():
    items = [{"rel_id": f"batch/b/v{i}.mp4"} for i in range(1, 11)]
    # Nomor 2 gagal cuci: tidak terkirim, tidak ada di peta/used.
    last_batch = [
        {"idx": i, "rel_id": f"batch/b/v{i}.mp4", "total": 10}
        for i in (1, 3, 4, 5, 6, 7, 8, 9, 10)
    ]
    used_ordered = [e["rel_id"] for e in last_batch]
    picked = wv.pick_resend_items(items, used_ordered, [3], 10, last_batch)
    assert picked[0][1]["rel_id"] == "batch/b/v3.mp4"



def test_send_video_retries_on_slow_upload():
    # Upload menggantung (timeout) lalu berhasil di percobaan kedua.
    import requests as _rq
    calls = []

    class Resp:
        status_code = 200

    def fake_post(method, data, timeout=30, files=None):
        calls.append(timeout)
        if len(calls) == 1:
            raise _rq.ReadTimeout("lambat")
        return Resp()

    orig_post, orig_sleep, orig_req = wv.telegram_post, wv.time.sleep, wv.requests
    wv.telegram_post, wv.requests = fake_post, _rq
    wv.time.sleep = lambda *_: None
    try:
        with tempfile.TemporaryDirectory() as td:
            f = Path(td) / "v.mp4"
            f.write_bytes(b"x" * 100)
            wv.send_telegram_video(f, caption="1/5", duration=10)
    finally:
        wv.telegram_post, wv.time.sleep, wv.requests = orig_post, orig_sleep, orig_req
    assert len(calls) == 2
    assert calls[0] == (15, 180)


def test_send_video_gives_up_after_three_attempts():
    import requests as _rq
    calls = []

    def fake_post(method, data, timeout=30, files=None):
        calls.append(1)
        raise _rq.ConnectTimeout("putus")

    orig_post, orig_sleep, orig_req = wv.telegram_post, wv.time.sleep, wv.requests
    wv.telegram_post, wv.requests = fake_post, _rq
    wv.time.sleep = lambda *_: None
    try:
        with tempfile.TemporaryDirectory() as td:
            f = Path(td) / "v.mp4"
            f.write_bytes(b"x" * 100)
            try:
                wv.send_telegram_video(f, caption="1/5", duration=10)
                raise AssertionError("harusnya gagal")
            except _rq.ConnectTimeout:
                pass
    finally:
        wv.telegram_post, wv.time.sleep, wv.requests = orig_post, orig_sleep, orig_req
    assert len(calls) == 3



def test_pick_resend_failed_number_never_guesses_neighbor():
    # Nomor 3 gagal terkirim: tidak ada di peta batch terakhir.
    # Kirim ulang 3 harus None, bukan video nomor 2 (bug 2026-12-22).
    items = [{"rel_id": f"batch/b/v{i}.mp4"} for i in range(1, 7)]
    last_batch = [
        {"idx": i, "rel_id": f"batch/b/v{i}.mp4", "total": 5}
        for i in (1, 2, 4, 5)
    ]
    used_ordered = [f"batch/b/v{i}.mp4" for i in (6, 1, 2, 4, 5)]
    picked = wv.pick_resend_items(items, used_ordered, [3], 5, last_batch)
    assert picked == [(3, None)]
    picked = wv.pick_resend_items(items, used_ordered, [4], 5, last_batch)
    assert picked[0][1]["rel_id"] == "batch/b/v4.mp4"


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"PASS {name}")
            except Exception as exc:
                failures += 1
                print(f"FAIL {name}: {exc}")
    sys.exit(1 if failures else 0)


