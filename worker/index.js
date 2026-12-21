// iPhone Stock Cloud — Cloudflare Worker (tele-iphone-stock-bridge)
//
// Bot Telegram untuk stok video iPhone:
//   - Folder induk Google Drive `stok-video` diatur sekali per
//     chat/topik lewat /folder. Isinya subfolder reguler
//     `batch-<tanggal>` (campuran, tanpa label produk) dan subfolder
//     winning `winning-<produk>-<merk>-<tanggal>`.
//   - `ambil N` mengambil HANYA stok reguler tertua dulu; stok
//     winning tidak terkuras kecuali dipanggil eksplisit:
//     `ambil winning N` atau `ambil <kata kunci> N`
//     (mis. `ambil cushion merk a 20`).
//   - Worker memicu GitHub Actions (repository_dispatch stock_batch)
//     untuk mencuci video (H.264 1080x1920 30fps, metadata dibuang,
//     TANPA audio) dan mengirimnya ke Telegram. File yang dikirim
//     langsung ke chat tidak diproses.
//
// Secrets / vars:
//   TELEGRAM_BOT_TOKEN    (secret) token bot Telegram baru
//   TELEGRAM_WEBHOOK_SECRET (secret, WAJIB) secret webhook; webhook
//                         ditolak (503) selama secret ini belum
//                         dipasang, dan hanya request Telegram dengan
//                         header X-Telegram-Bot-Api-Secret-Token yang
//                         cocok yang diterima. Pasang nilai yang sama
//                         sebagai secret_token saat setWebhook.
//   GITHUB_PAT            (secret) PAT untuk repository_dispatch
//   MARK_USED_SECRET      (secret) auth endpoint /used-files dan
//                         /mark-used (nilai sama dengan secret
//                         MARK_USED_SECRET di GitHub Actions)
//   GITHUB_OWNER          (var) mis. "alesha123-alt"
//   GITHUB_REPO           (var) mis. "iphone-stock-cloud"
//   STOCK_STORE           binding KV state per chat/topik
//   BOT_USERNAME          (var opsional) username bot tanpa @
//   HOOK_SEND_SECRET      (secret) auth endpoint /hook-send untuk
//                         mengirim hook ke topik terdaftar (/daftar)
//   ALLOWED_CHAT_IDS      (var opsional) chat ID grup yang diizinkan,
//                         dipisah koma. Kosong = semua grup boleh.
//                         Chat pribadi selalu boleh; /id dikecualikan.
//
// Endpoint HTTP:
//   GET  /            health check
//   POST / , /webhook webhook Telegram (secret wajib)
//   POST /used-files  state terpakai/rusak untuk Actions (auth)
//   POST /mark-used   sinkronisasi hasil batch dari Actions (auth)
//   POST /hook-send   kirim hook ke topik terdaftar (auth)

const MAX_COUNT = 50;
const RENDER_LOCK_MS = 35 * 60 * 1000; // di atas timeout job 30 menit
const LISTING_LOCK_MS = 3 * 60 * 1000;
const LOW_REGULAR_STOCK = 40;
const LOW_WINNING_LABEL_STOCK = 10;

function normalizeThreadId(threadId) {
  if (threadId === undefined || threadId === null) return null;
  const raw = String(threadId).trim();
  if (raw === "" || raw === "general") return null;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric === 1) return null;
  return numeric;
}

async function sendTelegramMessage(env, chatId, text, threadId) {
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token || !chatId) return null;
  const payload = { chat_id: chatId, text };
  const numericThreadId = normalizeThreadId(threadId);
  if (numericThreadId !== null) payload.message_thread_id = numericThreadId;
  const post = async (body) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json().catch(() => null);
  };
  try {
    const resData = await post(payload);
    if (!resData || !resData.ok) {
      const description = (resData && resData.description) || "";
      if (numericThreadId !== null && description.includes("message thread not found")) {
        return await post({ chat_id: chatId, text });
      }
      console.error("Telegram API error:", description || "tanpa detail");
    }
    return resData;
  } catch (err) {
    console.error("Gagal mengirim pesan Telegram:", String(err));
    return null;
  }
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(a || "");
  const bb = enc.encode(b || "");
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function isChatAllowed(env, chat) {
  const raw = String(env.ALLOWED_CHAT_IDS || "").trim();
  if (!raw) return true;
  const type = chat && chat.type;
  if (type !== "group" && type !== "supergroup") return true;
  return raw.split(",").map((s) => s.trim()).filter(Boolean).includes(String(chat.id));
}

function topicKey(chatId, threadId) {
  return `topic:${chatId}:${threadId || "general"}`;
}

function normalizeHookCode(value) {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code) ? code : null;
}

async function isGroupAdmin(env, chat, userId) {
  if (!chat || (chat.type !== "group" && chat.type !== "supergroup") || !userId) return false;
  const ownerId = String(env.OWNER_TELEGRAM_ID || "").trim();
  if (ownerId && String(userId) === ownerId) return true;
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat.id, user_id: userId }),
    });
    const data = await res.json().catch(() => null);
    const status = data && data.ok && data.result ? data.result.status : "";
    return status === "creator" || status === "administrator";
  } catch (err) {
    console.error("getChatMember error:", String(err));
    return false;
  }
}

function extractDriveLinks(text) {
  const matches =
    (text || "").match(/https?:\/\/drive\.google\.com\/[^\s<>"']+|drive\.google\.com\/[^\s<>"']+/g) || [];
  const links = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[)\].,;]+$/, "");
    const url = cleaned.startsWith("http") ? cleaned : `https://${cleaned}`;
    if (!links.includes(url)) links.push(url);
  }
  return links;
}

const KV_MISSING_WARNING =
  "⚠️ Binding KV STOCK_STORE belum terpasang di Cloudflare, jadi folder " +
  "dan catatan stok per topik belum dapat disimpan. Hubungi admin bot.";

function parseCommand(text, env) {
  const match = (text || "").trim().match(/^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?=\s|$)/);
  if (!match) return null;
  const suffix = match[2] ? match[2].toLowerCase() : null;
  const botUsername = (env.BOT_USERNAME || "").trim().replace(/^@/, "").toLowerCase();
  if (suffix && botUsername && suffix !== botUsername) return { forOtherBot: true };
  const rest = (text || "").trim().slice(match[0].length).trim();
  return { name: match[1].toLowerCase(), rest };
}

function defaultTopicState() {
  return {
    folder_url: null,
    used_files: [],
    broken_files: [],
    awaiting_folder: false,
    awaiting_ambil: false,
    reminder: true,
    last_taken_date: null,
    today_count: 0,
    schedule_time: null,
    schedule_count: 0,
    schedule_last_run_date: null,
    rendering_until: 0,
    listing_until: 0,
    last_batch_count: 0,
    last_batch: [],
    stock_cache: null,
    low_stock_warned_date: null,
  };
}

function parseTopicState(raw) {
  const state = defaultTopicState();
  if (!raw || typeof raw !== "string" || !raw.trim().startsWith("{")) return state;
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object") return state;
    if (typeof p.folder_url === "string") state.folder_url = p.folder_url;
    if (Array.isArray(p.used_files)) state.used_files = p.used_files.filter((x) => typeof x === "string");
    if (Array.isArray(p.broken_files)) state.broken_files = p.broken_files.filter((x) => typeof x === "string");
    state.awaiting_folder = p.awaiting_folder === true;
    state.awaiting_ambil = p.awaiting_ambil === true;
    state.reminder = p.reminder !== false;
    if (typeof p.last_taken_date === "string") state.last_taken_date = p.last_taken_date;
    if (Number.isInteger(p.today_count) && p.today_count >= 0) state.today_count = p.today_count;
    if (typeof p.schedule_time === "string" && /^\d{2}:\d{2}$/.test(p.schedule_time)) state.schedule_time = p.schedule_time;
    if (Number.isInteger(p.schedule_count) && p.schedule_count >= 1 && p.schedule_count <= MAX_COUNT) state.schedule_count = p.schedule_count;
    if (typeof p.schedule_last_run_date === "string") state.schedule_last_run_date = p.schedule_last_run_date;
    if (typeof p.rendering_until === "number" && Number.isFinite(p.rendering_until)) state.rendering_until = p.rendering_until;
    if (typeof p.listing_until === "number" && Number.isFinite(p.listing_until)) state.listing_until = p.listing_until;
    if (p.stock_cache && typeof p.stock_cache === "object") state.stock_cache = p.stock_cache;
    if (typeof p.low_stock_warned_date === "string") state.low_stock_warned_date = p.low_stock_warned_date;
    if (Number.isInteger(p.last_batch_count) && p.last_batch_count >= 0 && p.last_batch_count <= MAX_COUNT) state.last_batch_count = p.last_batch_count;
    if (Array.isArray(p.last_batch)) {
      state.last_batch = p.last_batch.filter((e) => e && Number.isInteger(e.idx) && typeof e.rel_id === "string" && Number.isInteger(e.total)).slice(0, MAX_COUNT);
    }
  } catch (err) {
    console.error("Gagal parse state topik:", String(err));
  }
  return state;
}

// Indeks daftar key topik. Cron terjadwal membaca indeks ini
// (1 read) alih-alih KV list setiap 5 menit: jatah list gratis
// hanya 1.000/hari se-akun, sedangkan read 100.000/hari.
const TOPIC_INDEX_KEY = "meta:topic_index";

async function readTopicIndex(env) {
  try {
    const raw = await env.STOCK_STORE.get(TOPIC_INDEX_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed)
      ? parsed.filter((k) => typeof k === "string" && k.startsWith("topic:"))
      : null;
  } catch (err) {
    console.error("Gagal membaca indeks topik:", String(err));
    return null;
  }
}

async function writeTopicState(env, key, state) {
  await env.STOCK_STORE.put(key, JSON.stringify(state));
  // Pastikan key tercatat di indeks (tulis hanya bila topik baru).
  try {
    const index = await readTopicIndex(env);
    if (index && !index.includes(key)) {
      index.push(key);
      await env.STOCK_STORE.put(TOPIC_INDEX_KEY, JSON.stringify(index));
    }
  } catch (err) {
    console.error("Gagal memperbarui indeks topik:", String(err));
  }
}

async function listTopicKeys(env) {
  const index = await readTopicIndex(env);
  if (index) return index;
  // Bootstrap sekali: indeks belum ada, ambil lewat list lalu simpan.
  const keys = [];
  let cursor;
  do {
    const page = await env.STOCK_STORE.list({
      prefix: "topic:",
      ...(cursor ? { cursor } : {}),
    });
    for (const entry of page.keys || []) keys.push(entry.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  try {
    await env.STOCK_STORE.put(TOPIC_INDEX_KEY, JSON.stringify(keys));
  } catch (err) {
    console.error("Gagal menyimpan indeks topik:", String(err));
  }
  return keys;
}

async function readTopicState(env, chatId, threadId) {
  if (!env.STOCK_STORE) return defaultTopicState();
  try {
    return parseTopicState(await env.STOCK_STORE.get(topicKey(chatId, threadId)));
  } catch (err) {
    console.error("Gagal membaca STOCK_STORE:", String(err));
    return defaultTopicState();
  }
}

function getTodayWIB() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}
function getHourWIB() {
  return new Date(Date.now() + 7 * 3600 * 1000).getUTCHours();
}
function getMinutesWIB() {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.getUTCHours() * 60 + now.getUTCMinutes();
}

function parseScheduleTime(text) {
  const match = String(text || "").trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function scheduleDue(state) {
  if (!state.schedule_time || !state.schedule_count) return false;
  if (state.schedule_last_run_date === getTodayWIB()) return false;
  const [hour, minute] = state.schedule_time.split(":").map(Number);
  return getMinutesWIB() >= hour * 60 + minute;
}

// ---------------------------------------------------------------------------
// Parsing perintah ambil
// ---------------------------------------------------------------------------
// Bentuk yang diterima (teks biasa maupun /ambil):
//   ambil 20                  -> reguler
//   ambil reguler 20          -> reguler
//   ambil winning 20          -> semua winning
//   ambil cushion merk a 20   -> winning cocok kata kunci
//   ambil winning cushion 20  -> winning cocok kata kunci "cushion"
//   ambil                     -> tanya jumlah (awaiting_ambil)
//   ambil cushion             -> tanya jumlah, kata kunci disimpan
// Jumlah boleh juga di depan kata kunci: ambil 20 cushion.
// Mengembalikan { matched, mode, keyword, count, invalid }.
function parseAmbil(text) {
  const trimmed = (text || "").trim().replace(/^\/ambil(?:@[a-zA-Z0-9_]+)?(?=\s|$)/i, "ambil");
  const match = trimmed.match(/^ambil(?:\s+(.*))?$/i);
  if (!match) return { matched: false };
  const rest = (match[1] || "").trim();
  if (!rest) return { matched: true, mode: "regular", keyword: "", count: null, invalid: false, source: "ask" };
  const tokens = rest.split(/\s+/);
  let count = null;
  let invalid = false;
  const words = [];
  for (const token of tokens) {
    if (/^\d{1,3}$/.test(token) && count === null && !invalid) {
      const value = Number.parseInt(token, 10);
      if (value >= 1 && value <= MAX_COUNT) count = value;
      else invalid = true;
    } else if (/^video$/i.test(token)) {
      continue;
    } else {
      words.push(token.toLowerCase());
    }
  }
  let mode = "regular";
  let source = "ask";
  const sourceMap = { batch: "batch", produk: "product", product: "product", campur: "mixed" };
  if (words.length && sourceMap[words[0]]) {
    source = sourceMap[words[0]];
    words.splice(0, 1);
  } else if (words.length && sourceMap[words[words.length - 1]] && words.length > 1) {
    source = sourceMap[words[words.length - 1]];
    words.splice(words.length - 1, 1);
  }
  let keywordWords = words;
  if (words.length && (words[0] === "reguler" || words[0] === "regular")) {
    mode = "regular";
    keywordWords = words.slice(1);
    if (keywordWords.length) {
      // "ambil reguler cushion 20" tidak masuk akal: reguler tanpa label.
      return { matched: true, mode, keyword: keywordWords.join(" "), count, invalid: true, source };
    }
  } else if (words.length && words[0] === "winning") {
    keywordWords = words.slice(1);
    mode = keywordWords.length ? "keyword" : "winning";
  } else if (words.length) {
    mode = "keyword";
  }
  return { matched: true, mode, keyword: keywordWords.join(" "), count, invalid, source: mode === "regular" ? source : "mixed" };
}

function describeAmbil(mode, keyword, count, source) {
  if (mode === "winning") return `${count} video winning`;
  if (mode === "keyword") return `${count} video winning "${keyword}"`;
  if (source === "batch") return `${count} video dari batch`;
  if (source === "product") return `${count} video dari folder produk`;
  if (source === "mixed") return `${count} video campur batch + produk`;
  return `${count} video reguler`;
}

// "kirim ulang 3 dari 10" / "kirim ulang 3,5" — kirim ulang nomor
// tertentu dari batch terakhir (mis. yang berubah jadi GIF sehingga
// namanya hilang). Tanpa "dari N", N diambil dari batch terakhir
// yang tercatat di state. Urutan used_files di KV adalah urutan
// kirim, jadi N file terpakai terakhir = batch terakhir 1..N,
// selama belum ada ambil lain sesudahnya.
function parseKirimUlang(text) {
  const match = (text || "").trim().match(/^kirim\s+ulang\s+(.+)$/i);
  if (!match) return { matched: false };
  let rest = match[1].trim().toLowerCase();
  let total = null;
  const dari = rest.match(/\bdari\s+(\d{1,3})\s*$/);
  if (dari) {
    total = Number.parseInt(dari[1], 10);
    rest = rest.slice(0, dari.index).trim();
  }
  const parts = rest.split(/[\s,]+/).filter(Boolean);
  const indices = [];
  let invalid = !parts.length || (total !== null && (total < 1 || total > MAX_COUNT));
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) { invalid = true; continue; }
    const value = Number.parseInt(part, 10);
    if (value < 1 || value > MAX_COUNT || (total !== null && value > total)) invalid = true;
    else if (!indices.includes(value)) indices.push(value);
  }
  indices.sort((a, b) => a - b);
  if (!indices.length) invalid = true;
  return { matched: true, indices, total, invalid };
}

function recordTaken(state, count) {
  const today = getTodayWIB();
  if (state.last_taken_date === today) state.today_count += count;
  else {
    state.last_taken_date = today;
    state.today_count = count;
  }
}

function githubConfig(env) {
  return {
    owner: (env.GITHUB_OWNER || "").trim(),
    repo: (env.GITHUB_REPO || "").trim(),
    pat: (env.GITHUB_PAT || "").trim(),
  };
}

async function dispatchToGitHub(env, clientPayload) {
  const { owner, repo, pat } = githubConfig(env);
  try {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "Telegram-iPhone-Stock-Worker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ event_type: "stock_batch", client_payload: clientPayload }),
    });
    const ok = response.status >= 200 && response.status < 300;
    return { ok, status: response.status, detail: ok ? "" : await response.text().catch(() => "") };
  } catch (err) {
    console.error("GitHub dispatch error:", String(err));
    return { ok: false, status: 0, detail: String(err) };
  }
}

// client_payload MAKSIMAL 10 properti tingkat atas (batas GitHub,
// pernah HTTP 422 di bot lama). Di sini tepat 10 properti. Daftar
// used_files/broken_files TIDAK dikirim: Actions mengambilnya dari
// POST /used-files agar payload tetap kecil untuk stok ribuan.
function buildClientPayload({ chatId, threadId, key, state, count, mode, keyword, job, source }) {
  return {
    chat_id: String(chatId),
    thread_id: threadId ? String(threadId) : "",
    topic_key: key,
    count: String(count || 0),
    folder_url: state.folder_url || "",
    mode: mode || "regular",
    keyword: keyword || "",
    job: job || "ambil",
    source: source || "mixed",
    requested_at: String(Date.now()),
  };
}

async function dispatchAmbil(env, { chatId, threadId, key, state, count, mode, keyword, source }) {
  if (state.rendering_until > Date.now()) return { status: "busy" };
  const gh = githubConfig(env);
  if (!gh.owner || !gh.repo || !gh.pat) return { status: "config" };
  const previous = {
    last_taken_date: state.last_taken_date,
    today_count: state.today_count,
    rendering_until: state.rendering_until,
    last_batch_count: state.last_batch_count,
  };
  recordTaken(state, count);
  state.last_batch_count = count;
  state.awaiting_ambil = false;
  state.awaiting_folder = false;
  state.rendering_until = Date.now() + RENDER_LOCK_MS;
  await writeTopicState(env, key, state);
  const result = await dispatchToGitHub(
    env,
    buildClientPayload({ chatId, threadId, key, state, count, mode, keyword, job: "ambil", source })
  );
  if (!result.ok) {
    console.error(`GitHub dispatch gagal: HTTP ${result.status}`);
    state.last_taken_date = previous.last_taken_date;
    state.today_count = previous.today_count;
    state.rendering_until = previous.rendering_until;
    state.last_batch_count = previous.last_batch_count;
    await writeTopicState(env, key, state);
    return { status: "failed", httpStatus: result.status, detail: result.detail };
  }
  return { status: "dispatched" };
}

async function dispatchKirimUlang(env, { chatId, threadId, key, state, indices, total }) {
  if (state.rendering_until > Date.now()) return { status: "busy" };
  const gh = githubConfig(env);
  if (!gh.owner || !gh.repo || !gh.pat) return { status: "config" };
  const previousRendering = state.rendering_until;
  state.awaiting_ambil = false;
  state.awaiting_folder = false;
  state.rendering_until = Date.now() + RENDER_LOCK_MS;
  await writeTopicState(env, key, state);
  // Spesifikasi nomor menumpang field keyword agar client_payload
  // tetap tepat 10 properti (batas GitHub). Format "3,5/10".
  const result = await dispatchToGitHub(
    env,
    buildClientPayload({
      chatId, threadId, key, state,
      count: indices.length, mode: "regular",
      keyword: `${indices.join(",")}/${total}`,
      job: "kirim_ulang", source: "mixed",
    })
  );
  if (!result.ok) {
    state.rendering_until = previousRendering;
    await writeTopicState(env, key, state);
    return { status: "failed", httpStatus: result.status, detail: result.detail };
  }
  return { status: "dispatched" };
}

async function dispatchStok(env, { chatId, threadId, key, state }) {
  if (state.listing_until > Date.now()) return { status: "busy" };
  const gh = githubConfig(env);
  if (!gh.owner || !gh.repo || !gh.pat) return { status: "config" };
  state.listing_until = Date.now() + LISTING_LOCK_MS;
  await writeTopicState(env, key, state);
  const result = await dispatchToGitHub(
    env,
    buildClientPayload({ chatId, threadId, key, state, count: 0, mode: "regular", keyword: "", job: "stok" })
  );
  if (!result.ok) {
    state.listing_until = 0;
    await writeTopicState(env, key, state);
    return { status: "failed", httpStatus: result.status, detail: result.detail };
  }
  return { status: "dispatched" };
}

function formatStockCache(cache) {
  if (!cache) return null;
  const lines = ["📦 Stok terakhir terdata:"];
  const regular = cache.regular || {};
  lines.push(`• Reguler: sisa ${regular.unused ?? "?"} dari ${regular.total ?? "?"} video`);
  const sources = cache.sources || {};
  if (sources.batch || sources.product) {
    const batch = sources.batch || {};
    const product = sources.product || {};
    lines.push(`  - 📦 Batch: sisa ${batch.unused ?? "?"} dari ${batch.total ?? "?"}`);
    lines.push(`  - 🛍️ Produk: sisa ${product.unused ?? "?"} dari ${product.total ?? "?"}`);
    const folders = sources.product_folders || {};
    for (const name of Object.keys(folders).sort()) {
      const entry = folders[name] || {};
      lines.push(`      ${name}: sisa ${entry.unused ?? "?"} dari ${entry.total ?? "?"}`);
    }
  }
  const winning = cache.winning || {};
  const labels = Object.keys(winning).sort();
  if (labels.length) {
    lines.push("• Winning:");
    for (const label of labels) {
      const item = winning[label] || {};
      lines.push(`  - ${label}: sisa ${item.unused ?? "?"} dari ${item.total ?? "?"}`);
    }
  } else {
    lines.push("• Winning: belum ada folder winning terdata");
  }
  if (cache.updated_at) lines.push(`🕒 Terakhir diperbarui: ${cache.updated_at}`);
  return lines.join("\n");
}

const USAGE_TEXT = [
  "🎬 Stok Video iPhone",
  "",
  "1️⃣ Atur folder induk Drive sekali: /folder lalu kirim link folder",
  "    stok-video, atau langsung /folder <link>. Isi folder:",
  "    • batch/batch-<tanggal>/      kumpulan batch campuran",
  "    • produk/<nama-produk>/       kumpulan folder produk",
  "    • winning-<produk>-<merk>-<tanggal>/   stok winning berlabel",
  "    Folder harus dibagikan 'siapa saja yang memiliki link'.",
  "",
  "2️⃣ Ambil video (maks 50 per permintaan, tanpa batas harian):",
  "    • ambil 20               reguler; bila ada batch + folder",
  "                             produk, bot tanya mau dari mana",
  "    • ambil batch 20         dari batch campuran saja",
  "    • ambil produk 20        rotasi antar folder produk saja",
  "    • ambil campur 20        batch + produk bergiliran",
  "    • ambil winning 20       semua stok winning",
  "    • ambil cushion merk a 20  winning cushion merk A saja",
  "    Stok winning tidak terkuras oleh 'ambil N' biasa, dan",
  "    kekurangan stok winning tidak diisi dari batch reguler.",
  "    • kirim ulang 3 dari 10  kirim ulang nomor 3 dari batch",
  "                             terakhir (mis. yang jadi GIF);",
  "                             jangan ambil batch baru dulu",
  "",
  "Video dicuci bersih: H.264 1080x1920 30fps, metadata dibuang,",
  "tanpa audio, tanpa outro, durasi utuh. Anti-duplikat per topik.",
  "",
  "Perintah:",
  "/folder — atur folder induk stok-video topik ini",
  "/cekfolder — lihat folder & status topik ini",
  "/stok — hitung stok reguler + winning per label",
  "/ambil — ambil video, mis. /ambil 20 atau /ambil cushion 20",
  "/jadwal — ambil reguler otomatis harian, mis. /jadwal 05:30 20",
  "/reminder — pengingat pagi & stok menipis on/off",
  "/resetstok — reset catatan terpakai topik ini",
  "/batal — batalkan proses yang menunggu input",
  "/daftar INF-A — daftarkan topik ini untuk hook akun INF-A (admin grup)",
  "/hookstatus — lihat kode hook yang terdaftar di topik ini",
  "/id — lihat ID chat dan topik ini",
  "/help — panduan ini",
].join("\n");

const COMMANDS_VERSION = "2026-12-16-v5";
const BOT_COMMANDS = [
  { command: "start", description: "Panduan penggunaan bot" },
  { command: "folder", description: "Atur folder induk stok-video" },
  { command: "cekfolder", description: "Lihat folder & status topik ini" },
  { command: "stok", description: "Hitung stok reguler + winning per label" },
  { command: "ambil", description: "Ambil video, mis. /ambil 20" },
  { command: "jadwal", description: "Ambil reguler otomatis harian" },
  { command: "reminder", description: "Pengingat pagi & stok menipis on/off" },
  { command: "resetstok", description: "Reset catatan stok terpakai" },
  { command: "batal", description: "Batalkan proses yang menunggu" },
  { command: "daftar", description: "Daftarkan topik ini untuk hook, mis. /daftar INF-A" },
  { command: "hookstatus", description: "Lihat kode hook terdaftar di topik ini" },
  { command: "id", description: "Lihat ID chat dan topik ini" },
  { command: "help", description: "Panduan penggunaan bot" },
];

async function ensureBotCommands(env) {
  if (!env.STOCK_STORE || !env.TELEGRAM_BOT_TOKEN) return;
  try {
    if ((await env.STOCK_STORE.get("meta:commands_version")) === COMMANDS_VERSION) return;
    const response = await fetch(
      `https://api.telegram.org/bot${(env.TELEGRAM_BOT_TOKEN || "").trim()}/setMyCommands`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commands: BOT_COMMANDS }),
      }
    );
    const data = await response.json().catch(() => ({}));
    if (data && data.ok) {
      await env.STOCK_STORE.put("meta:commands_version", COMMANDS_VERSION);
    }
  } catch (err) {
    console.error("ensureBotCommands error:", String(err));
  }
}

async function handleCallbackQuery(env, callback) {
  const ok = () => new Response("OK", { status: 200 });
  try {
    const match = String(callback.data || "").match(/^src:(batch|product|mixed):(\d{1,3})$/);
    const msg = callback.message;
    if (!match || !msg || !msg.chat || !env.STOCK_STORE) return ok();
    const source = match[1];
    const count = Number.parseInt(match[2], 10);
    const chatId = String(msg.chat.id);
    const threadId =
      msg.message_thread_id !== undefined && msg.message_thread_id !== null
        ? String(msg.message_thread_id)
        : null;
    const key = topicKey(chatId, threadId);
    const reply = (message) => sendTelegramMessage(env, chatId, message, threadId);
    // Jawab callback agar tombol tidak berputar di Telegram.
    try {
      await fetch(
        `https://api.telegram.org/bot${(env.TELEGRAM_BOT_TOKEN || "").trim()}/answerCallbackQuery`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callback_query_id: callback.id }),
        }
      );
    } catch (err) {
      console.error("answerCallbackQuery error:", String(err));
    }
    if (!isChatAllowed(env, msg.chat)) return ok();
    if (count < 1 || count > MAX_COUNT) return ok();
    const state = await readTopicState(env, chatId, threadId);
    if (!state.folder_url) {
      await reply("⚠️ Folder stok belum diatur di topik ini. Ketik /folder lalu kirim link folder induk stok-video.");
      return ok();
    }
    const outcome = await dispatchAmbil(env, {
      chatId, threadId, key, state, count, mode: "regular", keyword: "", source,
    });
    if (outcome.status === "busy") {
      await reply("⏳ Batch sebelumnya masih berjalan untuk topik ini. Tunggu sampai selesai, lalu ambil lagi.");
    } else if (outcome.status === "config") {
      await reply("❌ Konfigurasi Worker belum lengkap (GITHUB_OWNER/GITHUB_REPO/GITHUB_PAT). Hubungi admin bot.");
    } else if (outcome.status === "failed") {
      await reply(`❌ Gagal memicu proses di GitHub Actions (HTTP ${outcome.httpStatus}). Coba lagi beberapa saat.`);
    } else {
      await reply(`⏳ Siap! Mengambil ${describeAmbil("regular", "", count, source)}...`);
    }
    return ok();
  } catch (err) {
    console.error("Callback error:", String(err));
    return ok();
  }
}

async function handleTelegramUpdate(request, env) {
  let chatId = null;
  let threadId = null;
  try {
    const update = await request.json();
    if (update.callback_query) {
      return await handleCallbackQuery(env, update.callback_query);
    }
    const msg = update.message || update.edited_message || update.channel_post;
    if (!msg || !msg.chat) return new Response("OK", { status: 200 });

    await ensureBotCommands(env);

    chatId = String(msg.chat.id);
    threadId =
      msg.message_thread_id !== undefined && msg.message_thread_id !== null
        ? String(msg.message_thread_id)
        : null;
    const key = topicKey(chatId, threadId);
    const text = msg.text || "";
    const command = parseCommand(text, env);
    if (command && command.forOtherBot) return new Response("OK", { status: 200 });
    if (
      !(command && ["id", "daftar", "hookstatus"].includes(command.name)) &&
      !isChatAllowed(env, msg.chat)
    ) {
      return new Response("OK", { status: 200 });
    }

    const reply = (message) => sendTelegramMessage(env, chatId, message, threadId);
    const ok = () => new Response("OK", { status: 200 });

    // --- Jalur kirim ulang nomor tertentu dari batch terakhir ---
    const kirimUlang = parseKirimUlang(text);
    if (kirimUlang.matched) {
      if (!env.STOCK_STORE) {
        await reply(KV_MISSING_WARNING);
        return ok();
      }
      const state = await readTopicState(env, chatId, threadId);
      if (!state.folder_url) {
        await reply("⚠️ Folder stok belum diatur di topik ini. Ketik /folder lalu kirim link folder induk stok-video.");
        return ok();
      }
      const total = kirimUlang.total || state.last_batch_count || 0;
      if (kirimUlang.invalid || !total || kirimUlang.indices.some((i) => i > total)) {
        await reply(
          "⚠️ Format kirim ulang: kirim ulang <nomor> dari <total batch terakhir>.\n" +
            "Contoh: kirim ulang 3 dari 10, atau kirim ulang 3,5 dari 10.\n" +
            "Hanya untuk batch terakhir dan sebelum ambil batch baru."
        );
        return ok();
      }
      if (state.used_files.length < total) {
        await reply(`⚠️ Catatan file terpakai topik ini hanya ${state.used_files.length}, belum cukup untuk batch ${total}. Kirim ulang dibatalkan agar tidak salah video.`);
        return ok();
      }
      const outcome = await dispatchKirimUlang(env, {
        chatId, threadId, key, state, indices: kirimUlang.indices, total,
      });
      if (outcome.status === "busy") {
        await reply("⏳ Batch sebelumnya masih berjalan untuk topik ini. Tunggu sampai selesai, lalu kirim ulang lagi.");
      } else if (outcome.status === "config") {
        await reply("❌ Konfigurasi Worker belum lengkap (GITHUB_OWNER/GITHUB_REPO/GITHUB_PAT). Hubungi admin bot.");
      } else if (outcome.status === "failed") {
        await reply(`❌ Gagal memicu proses di GitHub Actions (HTTP ${outcome.httpStatus}). Coba lagi beberapa saat.`);
      } else {
        await reply(`⏳ Siap! Mengirim ulang nomor ${kirimUlang.indices.join(", ")} dari batch terakhir ${total} video. Stok tidak ditandai ulang dan hitungan hari ini tidak bertambah.`);
      }
      return ok();
    }

    // --- Jalur ambil (teks biasa maupun /ambil) ---
    const ambil = parseAmbil(text);
    if (ambil.matched) {
      if (!env.STOCK_STORE) {
        await reply(KV_MISSING_WARNING);
        return ok();
      }
      const state = await readTopicState(env, chatId, threadId);
      if (!state.folder_url) {
        await reply(
          "⚠️ Folder stok belum diatur di topik ini.\n" +
            "Ketik /folder lalu kirim link folder induk stok-video, " +
            "atau langsung /folder <link>."
        );
        return ok();
      }
      if (ambil.invalid || (ambil.count !== null && ambil.count === undefined)) {
        await reply(
          `⚠️ Permintaan belum valid. Jumlah harus 1-${MAX_COUNT}, contoh:\n` +
            "• ambil 20\n• ambil winning 20\n• ambil cushion merk a 20"
        );
        return ok();
      }
      if (ambil.count === null) {
        if (state.rendering_until > Date.now()) {
          await reply("⏳ Batch sebelumnya masih berjalan untuk topik ini. Tunggu sampai selesai, lalu ambil lagi.");
          return ok();
        }
        state.awaiting_ambil = true;
        state.awaiting_folder = false;
        // Simpan jalur yang diminta agar balasan angka memakai jalur itu.
        state.stock_cache = state.stock_cache; // tidak diubah
        await writeTopicState(env, key, state);
        await env.STOCK_STORE.put(
          `pending:${key}`,
          JSON.stringify({ mode: ambil.mode, keyword: ambil.keyword, source: ambil.source })
        );
        await reply(
          ambil.mode === "regular"
            ? `🎬 Mau ambil berapa video reguler? Balas angka 1-${MAX_COUNT} (misal: 20).`
            : `🎬 Mau ambil berapa ${describeAmbil(ambil.mode, ambil.keyword, "").trim()}? Balas angka 1-${MAX_COUNT} (misal: 20).`
        );
        return ok();
      }
      const outcome = await dispatchAmbil(env, {
        chatId, threadId, key, state,
        count: ambil.count, mode: ambil.mode, keyword: ambil.keyword, source: ambil.source,
      });
      if (outcome.status === "busy") {
        await reply("⏳ Batch sebelumnya masih berjalan untuk topik ini. Tunggu sampai video selesai terkirim, lalu ambil lagi.");
      } else if (outcome.status === "config") {
        await reply("❌ Konfigurasi Worker belum lengkap (GITHUB_OWNER/GITHUB_REPO/GITHUB_PAT). Hubungi admin bot.");
      } else if (outcome.status === "failed") {
        await reply(
          `❌ Gagal memicu proses di GitHub Actions (HTTP ${outcome.httpStatus}). ` +
            "Permintaan belum tercatat; coba lagi beberapa saat."
        );
      } else {
        await reply(
          [
            `⏳ Permintaan diterima! Mengambil ${describeAmbil(ambil.mode, ambil.keyword, ambil.count, ambil.source)}...`,
            `📦 Diambil hari ini: ${state.today_count} video.`,
            "📡 Video terkirim satu-satu begitu selesai dicuci; pantau pesan progres berikutnya.",
          ].join("\n")
        );
      }
      return ok();
    }

    if (command) {
      const name = command.name;
      if (name === "start" || name === "help") {
        await reply(USAGE_TEXT);
        return ok();
      }
      if (name === "id") {
        await reply(
          [
            "🆔 Identitas chat ini",
            `Chat ID: ${chatId}`,
            `Thread/Topik ID: ${threadId || "general (tanpa topik)"}`,
            `Topic key: ${key}`,
            ...(msg.chat.type ? [`Tipe chat: ${msg.chat.type}`] : []),
            ...(msg.from && msg.from.id ? [`User ID: ${msg.from.id}`] : []),
          ].join("\n")
        );
        return ok();
      }
      if (!env.STOCK_STORE) {
        await reply(KV_MISSING_WARNING);
        return ok();
      }
      if (name === "daftar") {
        const code = normalizeHookCode(command.rest);
        if (!code) {
          await reply("⚠️ Format: /daftar INF-A\nKode hanya huruf, angka, strip, dan garis bawah.");
          return ok();
        }
        if (!threadId) {
          await reply("⚠️ Perintah /daftar harus dikirim di dalam topik akun, bukan topik General.");
          return ok();
        }
        if (!(await isGroupAdmin(env, msg.chat, msg.from && msg.from.id))) {
          await reply("⛔ Hanya admin grup yang bisa mendaftarkan topik hook.");
          return ok();
        }
        const registration = {
          code,
          chat_id: chatId,
          thread_id: threadId,
          registered_by: msg.from && msg.from.id ? String(msg.from.id) : null,
          registered_at: new Date().toISOString(),
        };
        await env.STOCK_STORE.put(`hook:${code}`, JSON.stringify(registration));
        await env.STOCK_STORE.put(
          `hook-topic:${chatId}:${threadId}`,
          JSON.stringify(registration)
        );
        await reply(
          [
            `✅ Topik ini terdaftar untuk hook ${code}.`,
            `Chat ID: ${chatId}`,
            `Thread/Topik ID: ${threadId}`,
            "Hook berikutnya untuk kode ini akan masuk ke topik ini.",
          ].join("\n")
        );
        return ok();
      }
      if (name === "hookstatus") {
        const raw = threadId
          ? await env.STOCK_STORE.get(`hook-topic:${chatId}:${threadId}`)
          : null;
        let registration = null;
        try { registration = raw ? JSON.parse(raw) : null; } catch (err) {}
        await reply(
          registration && registration.code
            ? `✅ Topik ini terdaftar untuk hook ${registration.code}.\nThread/Topik ID: ${threadId}`
            : "ℹ️ Topik ini belum terdaftar untuk hook. Admin grup ketik /daftar INF-A di topik ini."
        );
        return ok();
      }
      const state = await readTopicState(env, chatId, threadId);

      if (name === "folder") {
        const urls = extractDriveLinks(text);
        if (urls.length >= 1) {
          const changed = state.folder_url && state.folder_url !== urls[0];
          state.folder_url = urls[0];
          state.awaiting_folder = false;
          state.awaiting_ambil = false;
          if (changed) {
            state.used_files = [];
            state.broken_files = [];
            state.stock_cache = null;
          }
          await writeTopicState(env, key, state);
          await reply(
            [
              "✅ Folder induk stok-video berhasil disimpan.",
              `📂 Folder: ${state.folder_url}`,
              changed
                ? "📦 Catatan stok direset karena folder berganti."
                : "Ketik /stok untuk menghitung stok, atau ambil 20 untuk mulai.",
            ].join("\n")
          );
          return ok();
        }
        state.awaiting_folder = true;
        state.awaiting_ambil = false;
        await writeTopicState(env, key, state);
        await reply(
          "📂 Silakan kirim/tempel link folder induk Google Drive stok-video " +
            "untuk topik ini (dibagikan 'siapa saja yang memiliki link'):"
        );
        return ok();
      }

      if (name === "cekfolder") {
        await reply(
          [
            "📁 Status topik ini",
            `📂 Folder stok: ${state.folder_url || "(belum diatur, ketik /folder)"}`,
            `📦 Terpakai: ${state.used_files.length} file, rusak terlewati: ${state.broken_files.length} file`,
            `🗓️ Terakhir ambil: ${state.last_taken_date || "(belum pernah)"} (hari ini ${state.last_taken_date === getTodayWIB() ? state.today_count : 0} video)`,
            `🔔 Pengingat: ${state.reminder === false ? "OFF" : "ON"}`,
            state.schedule_time
              ? `⏰ Jadwal: ambil ${state.schedule_count} reguler tiap ${state.schedule_time.replace(":", ".")} WIB`
              : "⏰ Jadwal: nonaktif (aktifkan dengan /jadwal 05:30 20)",
            ...(state.rendering_until > Date.now() ? ["🎬 Batch sedang berjalan untuk topik ini."] : []),
            ...(formatStockCache(state.stock_cache) ? ["", formatStockCache(state.stock_cache)] : []),
          ].join("\n")
        );
        return ok();
      }

      if (name === "stok") {
        if (!state.folder_url) {
          await reply("⚠️ Folder stok belum diatur. Ketik /folder lalu kirim link folder induk stok-video.");
          return ok();
        }
        const outcome = await dispatchStok(env, { chatId, threadId, key, state });
        if (outcome.status === "busy") {
          const cached = formatStockCache(state.stock_cache);
          await reply(
            "⏳ Penghitungan stok baru saja diminta, tunggu sebentar." +
              (cached ? `\n\n${cached}` : "")
          );
        } else if (outcome.status === "config") {
          const cached = formatStockCache(state.stock_cache);
          await reply(
            "❌ Konfigurasi Worker belum lengkap (GITHUB_OWNER/GITHUB_REPO/GITHUB_PAT)." +
              (cached ? `\n\n${cached}` : "")
          );
        } else if (outcome.status === "failed") {
          await reply(`❌ Gagal memicu penghitungan stok (HTTP ${outcome.httpStatus}). Coba lagi beberapa saat.`);
        } else {
          await reply("🔍 Menghitung stok di folder Drive... hasilnya dikirim sebentar lagi.");
        }
        return ok();
      }

      if (name === "resetstok") {
        const usedCount = state.used_files.length;
        const brokenCount = state.broken_files.length;
        state.used_files = [];
        state.broken_files = [];
        state.stock_cache = null;
        state.awaiting_folder = false;
        state.awaiting_ambil = false;
        await writeTopicState(env, key, state);
        await reply(
          [
            "🧹 Catatan stok topik ini direset.",
            `📦 ${usedCount} file terpakai dan ${brokenCount} file rusak dibersihkan; semua stok bisa terambil lagi.`,
            "Folder tersimpan tidak berubah.",
          ].join("\n")
        );
        return ok();
      }

      if (name === "batal") {
        const wasAwaiting = state.awaiting_folder || state.awaiting_ambil;
        state.awaiting_folder = false;
        state.awaiting_ambil = false;
        await writeTopicState(env, key, state);
        await env.STOCK_STORE.delete(`pending:${key}`).catch(() => {});
        await reply(
          wasAwaiting
            ? "❌ Dibatalkan. Ketik ambil 20 untuk mulai lagi."
            : "ℹ️ Tidak ada proses yang sedang menunggu. Ketik ambil 20 untuk mulai."
        );
        return ok();
      }

      if (name === "reminder") {
        const arg = (command.rest || "").toLowerCase();
        if (/\b(off|mati|nonaktif)\b/.test(arg)) state.reminder = false;
        else if (/\b(on|nyala|aktif|hidup)\b/.test(arg)) state.reminder = true;
        else state.reminder = !state.reminder;
        await writeTopicState(env, key, state);
        await reply(
          state.reminder
            ? "🔔 Pengingat AKTIF: pagi/siang/malam bila belum ambil hari ini, plus peringatan stok menipis.\nKetik /reminder off untuk mematikan."
            : "🔕 Pengingat NONAKTIF.\nKetik /reminder on untuk mengaktifkan lagi."
        );
        return ok();
      }

      if (name === "jadwal") {
        const argText = (command.rest || "").trim();
        const usage = [
          "⏰ Jadwal ambil reguler harian topik ini (WIB)",
          "/jadwal 05:30 20 — ambil 20 reguler tiap 05.30 WIB",
          "/jadwal off — matikan jadwal",
          "/jadwal — lihat jadwal aktif",
          "Jadwal hanya mengambil stok reguler; winning tetap manual.",
        ];
        if (!argText) {
          await reply(
            [
              state.schedule_time
                ? `⏰ Jadwal aktif: ambil ${state.schedule_count} reguler tiap ${state.schedule_time.replace(":", ".")} WIB.`
                : "⏰ Jadwal belum aktif di topik ini.",
              "",
              ...usage.slice(1),
            ].join("\n")
          );
          return ok();
        }
        if (/^(off|mati|nonaktif)$/i.test(argText)) {
          state.schedule_time = null;
          state.schedule_count = 0;
          state.schedule_last_run_date = null;
          await writeTopicState(env, key, state);
          await reply("🔕 Jadwal dimatikan. Ketik /jadwal 05:30 20 untuk mengaktifkan lagi.");
          return ok();
        }
        const parts = argText.split(/\s+/);
        const time = parts.length === 2 ? parseScheduleTime(parts[0]) : null;
        const count =
          parts.length === 2 && /^\d{1,3}$/.test(parts[1]) ? Number.parseInt(parts[1], 10) : null;
        if (!time || !count || count < 1 || count > MAX_COUNT) {
          await reply([`⚠️ Format jadwal belum valid. Gunakan jam WIB dan jumlah 1-${MAX_COUNT}.`, "", ...usage.slice(1)].join("\n"));
          return ok();
        }
        state.schedule_time = time;
        state.schedule_count = count;
        state.schedule_last_run_date = null;
        await writeTopicState(env, key, state);
        await reply(
          [
            `✅ Jadwal aktif: ambil ${count} reguler tiap ${time.replace(":", ".")} WIB.`,
            state.folder_url
              ? "Folder sudah diatur, jadwal berjalan otomatis."
              : "⚠️ Folder belum diatur: jadwal baru berjalan setelah /folder diatur.",
          ].join("\n")
        );
        return ok();
      }

      return ok(); // perintah tak dikenal diabaikan
    }

    // --- Pesan teks biasa ---
    if (!text.trim()) return ok();
    if (!env.STOCK_STORE) return ok();
    const state = await readTopicState(env, chatId, threadId);

    if (state.awaiting_ambil) {
      const countMatch = text.trim().match(/^(\d{1,3})(?:\s*video)?$/i);
      if (countMatch) {
        const count = Number.parseInt(countMatch[1], 10);
        if (count < 1 || count > MAX_COUNT) {
          await reply(`⚠️ Jumlah harus 1-${MAX_COUNT}. Balas angka lagi, atau /batal.`);
          return ok();
        }
        let pending = { mode: "regular", keyword: "" };
        try {
          const raw = await env.STOCK_STORE.get(`pending:${key}`);
          if (raw) pending = JSON.parse(raw);
        } catch (err) {
          console.error("Gagal membaca pending ambil:", String(err));
        }
        await env.STOCK_STORE.delete(`pending:${key}`).catch(() => {});
        const outcome = await dispatchAmbil(env, {
          chatId, threadId, key, state,
          count, mode: pending.mode || "regular", keyword: pending.keyword || "",
          source: pending.source || "ask",
        });
        if (outcome.status === "busy") {
          await reply("⏳ Batch sebelumnya masih berjalan untuk topik ini. Tunggu sampai selesai, lalu ambil lagi.");
        } else if (outcome.status === "config") {
          await reply("❌ Konfigurasi Worker belum lengkap (GITHUB_OWNER/GITHUB_REPO/GITHUB_PAT). Hubungi admin bot.");
        } else if (outcome.status === "failed") {
          await reply(`❌ Gagal memicu proses di GitHub Actions (HTTP ${outcome.httpStatus}). Coba lagi beberapa saat.`);
        } else {
          await reply(`⏳ Permintaan diterima! Mengambil ${describeAmbil(pending.mode, pending.keyword, count, pending.source)}...`);
        }
        return ok();
      }
      if (extractDriveLinks(text).length === 0) {
        await reply(`⚠️ Balas dengan angka 1-${MAX_COUNT} (misal: 20), atau /batal untuk membatalkan.`);
        return ok();
      }
    }

    const urls = extractDriveLinks(text);
    if (urls.length >= 1 && state.awaiting_folder) {
      const changed = state.folder_url && state.folder_url !== urls[0];
      state.folder_url = urls[0];
      state.awaiting_folder = false;
      state.awaiting_ambil = false;
      if (changed) {
        state.used_files = [];
        state.broken_files = [];
        state.stock_cache = null;
      }
      await writeTopicState(env, key, state);
      await reply(
        [
          "✅ Folder induk stok-video berhasil disimpan.",
          `📂 Folder: ${state.folder_url}`,
          changed
            ? "📦 Catatan stok direset karena folder berganti."
            : "Ketik /stok untuk menghitung stok, atau ambil 20 untuk mulai.",
        ].join("\n")
      );
      return ok();
    }
    // Teks/link lain diabaikan diam-diam agar bot tidak membalas obrolan grup.
    return ok();
  } catch (err) {
    console.error("Worker error:", String(err));
    if (chatId) {
      await sendTelegramMessage(
        env, chatId,
        "❌ Terjadi error internal saat memproses pesanmu. Coba kirim ulang.",
        threadId
      );
    }
    return new Response("OK", { status: 200 });
  }
}

function lowStockLines(cache) {
  if (!cache) return [];
  const lines = [];
  const regular = cache.regular || {};
  if (typeof regular.unused === "number" && regular.unused < LOW_REGULAR_STOCK) {
    lines.push(
      `⚠️ Stok reguler menipis: sisa ${regular.unused} video. ` +
        "Sempatkan produksi batch baru dan taruh sebagai subfolder batch-<tanggal>."
    );
  }
  const winning = cache.winning || {};
  for (const label of Object.keys(winning).sort()) {
    const item = winning[label] || {};
    if (typeof item.unused === "number" && item.total > 0 && item.unused < LOW_WINNING_LABEL_STOCK) {
      lines.push(`⚠️ Stok winning "${label}" menipis: sisa ${item.unused} video.`);
    }
  }
  return lines;
}

async function handleScheduledTasks(env) {
  if (!env.STOCK_STORE) return;
  const today = getTodayWIB();
  const hourWIB = getHourWIB();
  const minuteWIB = getMinutesWIB() % 60;
  const reminderSlot = minuteWIB < 5 && [5, 12, 19].includes(hourWIB);
  const topicKeys = await listTopicKeys(env);
  for (const entryName of topicKeys) {
    const entry = { name: entryName };
    {
      const parts = entry.name.split(":");
      if (parts.length < 3) continue;
      const chatId = parts[1];
      const threadId = parts[2] === "general" ? null : parts[2];
      const state = parseTopicState(await env.STOCK_STORE.get(entry.name));
      if (!state.folder_url) continue;

      if (scheduleDue(state)) {
        if (state.rendering_until > Date.now()) {
          // Batch manual berjalan; jadwal dicoba lagi putaran berikutnya.
        } else {
          const outcome = await dispatchAmbil(env, {
            chatId, threadId, key: entry.name, state,
            count: state.schedule_count, mode: "regular", keyword: "", source: "mixed",
          });
          if (outcome.status === "dispatched") {
            state.schedule_last_run_date = today;
            await writeTopicState(env, entry.name, state);
            await sendTelegramMessage(
              env, chatId,
              `⏰ Jadwal harian dimulai: mengambil ${state.schedule_count} video reguler...`,
              threadId
            );
          } else if (outcome.status === "config" || outcome.status === "failed") {
            state.schedule_last_run_date = today;
            await writeTopicState(env, entry.name, state);
            await sendTelegramMessage(
              env, chatId,
              outcome.status === "config"
                ? "❌ Jadwal harian gagal: konfigurasi Worker belum lengkap (GITHUB_OWNER/GITHUB_REPO/GITHUB_PAT)."
                : `❌ Jadwal harian gagal memicu proses (HTTP ${outcome.httpStatus}). Ketik ambil ${state.schedule_count} untuk manual.`,
              threadId
            );
          }
        }
        continue;
      }

      if (!reminderSlot || state.reminder === false) continue;
      const messages = [];
      if (state.last_taken_date !== today) {
        messages.push(
          hourWIB < 10
            ? "⏰ Selamat pagi! Hari ini belum ambil video. Ketik ambil 20 untuk stok reguler hari ini."
            : hourWIB < 16
              ? "☀️ Pengingat siang: hari ini belum ambil video. Ketik ambil 20 untuk mulai."
              : "🌙 Pengingat malam: hari ini masih 0 video diambil. Sempatkan ambil 20 sebelum hari berganti."
        );
      }
      if (state.low_stock_warned_date !== today) {
        const lines = lowStockLines(state.stock_cache);
        if (lines.length) {
          messages.push(...lines);
          state.low_stock_warned_date = today;
          await writeTopicState(env, entry.name, state);
        }
      }
      if (messages.length) {
        await sendTelegramMessage(env, chatId, messages.join("\n"), threadId);
      }
    }
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function checkMarkUsedAuth(request, env) {
  if (!env.STOCK_STORE) return jsonResponse({ ok: false, error: "STOCK_STORE belum terpasang" }, 503);
  if (!env.MARK_USED_SECRET) {
    return jsonResponse({ ok: false, error: "MARK_USED_SECRET belum dipasang di Worker" }, 503);
  }
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const provided = bearer || request.headers.get("X-Mark-Used-Secret") || "";
  if (!timingSafeEqual(provided, env.MARK_USED_SECRET)) {
    return jsonResponse({ ok: false, error: "secret tidak valid" }, 401);
  }
  return null;
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch (err) {
    return null;
  }
}

function validTopicKey(value) {
  return typeof value === "string" && value.startsWith("topic:") && value.split(":").length >= 3;
}

async function handleUsedFiles(request, env) {
  const authError = checkMarkUsedAuth(request, env);
  if (authError) return authError;
  const body = await readJsonBody(request);
  if (!body || !validTopicKey(body.topic_key)) {
    return jsonResponse({ ok: false, error: "topic_key tidak valid" }, 400);
  }
  const state = parseTopicState(await env.STOCK_STORE.get(body.topic_key));
  return jsonResponse({
    ok: true,
    used_files: state.used_files,
    broken_files: state.broken_files,
    last_batch: state.last_batch,
  });
}

async function handleMarkUsed(request, env) {
  const authError = checkMarkUsedAuth(request, env);
  if (authError) return authError;
  const body = await readJsonBody(request);
  if (!body || !validTopicKey(body.topic_key)) {
    return jsonResponse({ ok: false, error: "topic_key tidak valid" }, 400);
  }
  const stringArray = (v) =>
    v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string"));
  if (
    !stringArray(body.used_files) ||
    !stringArray(body.broken_files) ||
    (body.used_files === undefined &&
      body.broken_files === undefined &&
      body.batch_done !== true &&
      body.stock_cache === undefined &&
      body.last_batch === undefined)
  ) {
    return jsonResponse({ ok: false, error: "payload tidak valid" }, 400);
  }
  const state = parseTopicState(await env.STOCK_STORE.get(body.topic_key));
  const usedSet = new Set(state.used_files);
  for (const fileId of body.used_files || []) usedSet.add(fileId);
  state.used_files = [...usedSet];
  const brokenSet = new Set(state.broken_files);
  for (const fileId of body.broken_files || []) {
    if (!usedSet.has(fileId)) brokenSet.add(fileId);
  }
  state.broken_files = [...brokenSet];
  if (body.stock_cache && typeof body.stock_cache === "object") {
    state.stock_cache = body.stock_cache;
  }
  if (Array.isArray(body.last_batch)) {
    // Peta nomor caption -> file batch terakhir, agar kirim ulang
    // tetap tepat walau ada video gagal di tengah batch.
    state.last_batch = body.last_batch
      .filter((e) => e && Number.isInteger(e.idx) && e.idx >= 1 && e.idx <= MAX_COUNT && typeof e.rel_id === "string" && Number.isInteger(e.total) && e.total >= 1 && e.total <= MAX_COUNT)
      .slice(0, MAX_COUNT);
  }
  if (body.batch_done === true) {
    state.rendering_until = 0;
    state.listing_until = 0;
  }
  await writeTopicState(env, body.topic_key, state);
  return jsonResponse({
    ok: true,
    used_files: state.used_files.length,
    broken_files: state.broken_files.length,
  });
}

async function handleHookSend(request, env) {
  if (!env.STOCK_STORE) return jsonResponse({ ok: false, error: "STOCK_STORE belum terpasang" }, 503);
  if (!env.HOOK_SEND_SECRET) {
    return jsonResponse({ ok: false, error: "HOOK_SEND_SECRET belum dipasang di Worker" }, 503);
  }
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const provided = bearer || request.headers.get("X-Hook-Send-Secret") || "";
  if (!timingSafeEqual(provided, env.HOOK_SEND_SECRET)) {
    return jsonResponse({ ok: false, error: "secret tidak valid" }, 401);
  }
  const body = await readJsonBody(request);
  const code = normalizeHookCode(body && body.code);
  const text = body && typeof body.text === "string" ? body.text.trim() : "";
  if (!code || !text || text.length > 3900) {
    return jsonResponse({ ok: false, error: "code/text tidak valid" }, 400);
  }
  const raw = await env.STOCK_STORE.get(`hook:${code}`);
  let registration = null;
  try { registration = raw ? JSON.parse(raw) : null; } catch (err) {}
  if (!registration || !registration.chat_id || !registration.thread_id) {
    return jsonResponse({ ok: false, error: `kode ${code} belum terdaftar` }, 404);
  }
  const sent = await sendTelegramMessage(
    env, registration.chat_id, text, registration.thread_id
  );
  if (!sent || !sent.ok) {
    return jsonResponse({ ok: false, error: "gagal mengirim ke Telegram" }, 502);
  }
  return jsonResponse({ ok: true, code, message_id: sent.result && sent.result.message_id });
}

export default {
  async scheduled(event, env, ctx) {
    try {
      await handleScheduledTasks(env);
    } catch (err) {
      console.error("Scheduled error:", String(err));
    }
  },

  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    if (request.method === "GET" && pathname === "/") {
      const ready = Boolean(
        env.STOCK_STORE && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET &&
          env.GITHUB_PAT && env.MARK_USED_SECRET
      );
      return new Response(
        ready
          ? "iPhone Stock Worker Active"
          : "iPhone Stock Worker Active (setup belum lengkap: secret belum semua terpasang)",
        { status: 200 }
      );
    }
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (pathname === "/used-files" || pathname === "/mark-used" || pathname === "/hook-send") {
      try {
        if (pathname === "/hook-send") return await handleHookSend(request, env);
        return pathname === "/used-files"
          ? await handleUsedFiles(request, env)
          : await handleMarkUsed(request, env);
      } catch (err) {
        console.error("Endpoint Actions error:", String(err));
        return jsonResponse({ ok: false, error: "error internal" }, 500);
      }
    }
    if (pathname !== "/" && pathname !== "/webhook") {
      return new Response("Not Found", { status: 404 });
    }
    // Webhook secret WAJIB di sistem baru ini: URL Worker publik,
    // jadi tanpa secret siapa pun bisa mengirim update palsu.
    // Selama secret belum dipasang webhook ditolak 503 — urutan
    // setup yang benar: pasang semua secret dulu, baru setWebhook
    // dengan secret_token yang sama (lihat README).
    if (!env.TELEGRAM_WEBHOOK_SECRET) {
      console.error("Webhook ditolak: TELEGRAM_WEBHOOK_SECRET belum dipasang.");
      return new Response("Webhook secret belum dipasang", { status: 503 });
    }
    const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!timingSafeEqual(provided, env.TELEGRAM_WEBHOOK_SECRET)) {
      console.error("Webhook ditolak: secret token tidak cocok.");
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      return await handleTelegramUpdate(request, env);
    } catch (err) {
      console.error("Worker fatal error:", String(err));
      return new Response("OK", { status: 200 });
    }
  },
};

// Diekspor untuk tes unit (node --test); tidak dipakai runtime Worker.
export const __test = {
  parseAmbil,
  parseKirimUlang,
  buildClientPayload,
  isChatAllowed,
  parseTopicState,
  defaultTopicState,
  formatStockCache,
  lowStockLines,
  normalizeHookCode,
  MAX_COUNT,
};
