import test from "node:test";
import assert from "node:assert/strict";
import worker, { __test } from "../worker/index.js";

const { parseAmbil, buildClientPayload, isChatAllowed } = __test;

test("parseAmbil: reguler", () => {
  assert.deepEqual(parseAmbil("ambil 20"), {
    matched: true, mode: "regular", keyword: "", count: 20, invalid: false, source: "ask",
  });
  assert.equal(parseAmbil("/ambil 50").count, 50);
  assert.equal(parseAmbil("ambil reguler 5").mode, "regular");
  assert.equal(parseAmbil("ambil").count, null);
});

test("parseAmbil: winning dan kata kunci", () => {
  assert.deepEqual(parseAmbil("ambil winning 20"), {
    matched: true, mode: "winning", keyword: "", count: 20, invalid: false, source: "mixed",
  });
  assert.deepEqual(parseAmbil("ambil cushion merk a 20"), {
    matched: true, mode: "keyword", keyword: "cushion merk a", count: 20, invalid: false, source: "mixed",
  });
  assert.equal(parseAmbil("ambil winning cushion 10").mode, "keyword");
  assert.equal(parseAmbil("ambil winning cushion 10").keyword, "cushion");
  assert.equal(parseAmbil("/ambil@botku cushion 3").keyword, "cushion");
  assert.equal(parseAmbil("ambil cushion").count, null);
});

test("parseAmbil: sumber batch/produk/campur", () => {
  assert.equal(parseAmbil("ambil batch 20").source, "batch");
  assert.equal(parseAmbil("ambil produk 20").source, "product");
  assert.equal(parseAmbil("ambil campur 20").source, "mixed");
  assert.equal(parseAmbil("ambil 20 produk").source, "product");
  assert.equal(parseAmbil("ambil 20").source, "ask");
});

test("parseAmbil: invalid", () => {
  assert.equal(parseAmbil("ambil 51").invalid, true);
  assert.equal(parseAmbil("ambil 0").invalid, true);
  assert.equal(parseAmbil("ambil reguler cushion 5").invalid, true);
  assert.equal(parseAmbil("halo bot").matched, false);
  assert.equal(parseAmbil("buatkan video 5").matched, false);
});

test("client_payload maksimal 10 properti, tanpa used_files", () => {
  const payload = buildClientPayload({
    chatId: "-1001", threadId: "3", key: "topic:-1001:3",
    state: { folder_url: "https://drive.google.com/drive/folders/x", used_files: ["a.mp4"] },
    count: 20, mode: "keyword", keyword: "cushion merk a", job: "ambil",
  });
  assert.ok(Object.keys(payload).length <= 10, `properti: ${Object.keys(payload).length}`);
  assert.equal("used_files" in payload, false);
  assert.equal(payload.mode, "keyword");
});

test("allowlist grup", () => {
  const env = { ALLOWED_CHAT_IDS: "-1001, -1002" };
  assert.equal(isChatAllowed(env, { id: -1001, type: "supergroup" }), true);
  assert.equal(isChatAllowed(env, { id: -9999, type: "supergroup" }), false);
  assert.equal(isChatAllowed(env, { id: 42, type: "private" }), true);
  assert.equal(isChatAllowed({}, { id: -9999, type: "supergroup" }), true);
});

// --- Tes integrasi fetch dengan mock KV + fetch global ---

function mockEnv(overrides = {}) {
  const store = new Map();
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    GITHUB_OWNER: "alesha123-alt",
    GITHUB_REPO: "iphone-stock-cloud",
    GITHUB_PAT: "test-pat",
    MARK_USED_SECRET: "mark-secret",
    STOCK_STORE: {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
      async list({ prefix }) {
        return {
          keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
          list_complete: true,
        };
      },
    },
    ...overrides,
  };
  env.__store = store;
  return env;
}

function webhookRequest(update, secret = "webhook-secret") {
  return new Request("https://worker.example/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}),
    },
    body: JSON.stringify(update),
  });
}

function messageUpdate(text, chat = { id: 42, type: "private" }) {
  return { message: { chat, text } };
}

async function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function telegramOk() {
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });
}

test("health check 200", async () => {
  const res = await worker.fetch(new Request("https://worker.example/"), mockEnv());
  assert.equal(res.status, 200);
  assert.match(await res.text(), /iPhone Stock Worker Active/);
});

test("webhook tanpa secret terpasang ditolak 503", async () => {
  const env = mockEnv({ TELEGRAM_WEBHOOK_SECRET: "" });
  const res = await worker.fetch(webhookRequest(messageUpdate("/start"), null), env);
  assert.equal(res.status, 503);
});

test("webhook secret salah ditolak 401", async () => {
  const res = await worker.fetch(webhookRequest(messageUpdate("/start"), "salah"), mockEnv());
  assert.equal(res.status, 401);
});

test("ambil tanpa folder: diminta /folder, tanpa dispatch", async () => {
  const env = mockEnv();
  await withMockFetch(
    async (url) => {
      if (url.includes("api.telegram.org")) return telegramOk();
      throw new Error("dispatch tidak boleh terjadi");
    },
    async (calls) => {
      const res = await worker.fetch(webhookRequest(messageUpdate("ambil 20")), env);
      assert.equal(res.status, 200);
      assert.equal(calls.some((c) => c.url.includes("api.github.com")), false);
    }
  );
});

test("ambil cushion merk a 20: dispatch payload benar <=10 properti", async () => {
  const env = mockEnv();
  env.__store.set("topic:42:general", JSON.stringify({
    folder_url: "https://drive.google.com/drive/folders/abc",
    used_files: ["batch-13des/a.mp4"],
  }));
  env.__store.set("meta:commands_version", "2026-12-16-v5");
  await withMockFetch(
    async (url) => {
      if (url.includes("api.telegram.org")) return telegramOk();
      if (url.includes("api.github.com")) return new Response(null, { status: 204 });
      throw new Error(`url tak dikenal ${url}`);
    },
    async (calls) => {
      const res = await worker.fetch(webhookRequest(messageUpdate("ambil cushion merk a 20")), env);
      assert.equal(res.status, 200);
      const dispatch = calls.find((c) => c.url.includes("api.github.com"));
      assert.ok(dispatch, "dispatch harus terjadi");
      const body = JSON.parse(dispatch.options.body);
      assert.equal(body.event_type, "stock_batch");
      assert.ok(Object.keys(body.client_payload).length <= 10);
      assert.equal(body.client_payload.mode, "keyword");
      assert.equal(body.client_payload.keyword, "cushion merk a");
      assert.equal(body.client_payload.count, "20");
      assert.equal("used_files" in body.client_payload, false);
      const state = JSON.parse(env.__store.get("topic:42:general"));
      assert.ok(state.rendering_until > Date.now(), "kunci render terpasang");
      assert.equal(state.today_count, 20);
    }
  );
});

test("queue guard: ambil kedua saat render berjalan ditolak tanpa dispatch", async () => {
  const env = mockEnv();
  env.__store.set("topic:42:general", JSON.stringify({
    folder_url: "https://drive.google.com/drive/folders/abc",
    rendering_until: Date.now() + 10 * 60 * 1000,
  }));
  env.__store.set("meta:commands_version", "2026-12-16-v5");
  await withMockFetch(
    async (url) => {
      if (url.includes("api.telegram.org")) return telegramOk();
      throw new Error("dispatch tidak boleh terjadi saat sibuk");
    },
    async () => {
      const res = await worker.fetch(webhookRequest(messageUpdate("ambil 20")), env);
      assert.equal(res.status, 200);
    }
  );
});

test("grup di luar allowlist diabaikan kecuali /id", async () => {
  const env = mockEnv({ ALLOWED_CHAT_IDS: "-1001" });
  env.__store.set("meta:commands_version", "2026-12-16-v5");
  await withMockFetch(
    async (url) => {
      if (url.includes("api.telegram.org")) return telegramOk();
      throw new Error("tidak boleh dispatch");
    },
    async (calls) => {
      const group = { id: -9999, type: "supergroup" };
      await worker.fetch(webhookRequest(messageUpdate("ambil 20", group)), env);
      assert.equal(calls.length, 0, "pesan grup asing diabaikan total");
      await worker.fetch(webhookRequest(messageUpdate("/id", group)), env);
      assert.ok(calls.some((c) => c.url.includes("sendMessage")), "/id tetap dijawab");
    }
  );
});

test("/used-files dan /mark-used: auth + merge + batch_done membuka kunci", async () => {
  const env = mockEnv();
  env.__store.set("topic:42:general", JSON.stringify({
    folder_url: "https://drive.google.com/drive/folders/abc",
    used_files: ["batch-13des/a.mp4"],
    rendering_until: Date.now() + 60000,
  }));
  const post = (path, body, secret = "mark-secret") =>
    worker.fetch(
      new Request(`https://worker.example${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
      }),
      env
    );

  let res = await post("/used-files", { topic_key: "topic:42:general" }, "salah");
  assert.equal(res.status, 401);

  res = await post("/used-files", { topic_key: "topic:42:general" });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).used_files, ["batch-13des/a.mp4"]);

  res = await post("/mark-used", {
    topic_key: "topic:42:general",
    used_files: ["batch-13des/b.mp4", "batch-13des/a.mp4"],
    broken_files: ["batch-13des/rusak.mp4"],
    stock_cache: { regular: { total: 10, unused: 7 }, winning: {} },
    batch_done: true,
  });
  assert.equal(res.status, 200);
  const state = JSON.parse(env.__store.get("topic:42:general"));
  assert.deepEqual(state.used_files.sort(), ["batch-13des/a.mp4", "batch-13des/b.mp4"]);
  assert.deepEqual(state.broken_files, ["batch-13des/rusak.mp4"]);
  assert.equal(state.rendering_until, 0);
  assert.equal(state.stock_cache.regular.unused, 7);
});

test("path tak dikenal 404, method salah 405", async () => {
  const env = mockEnv();
  const res404 = await worker.fetch(
    new Request("https://worker.example/tidak-ada", { method: "POST", body: "{}" }), env
  );
  assert.equal(res404.status, 404);
  const res405 = await worker.fetch(new Request("https://worker.example/webhook"), env);
  assert.equal(res405.status, 405);
});

test("/daftar admin grup mendaftarkan topik hook + /hook-send terkirim ke topik itu", async () => {
  const env = mockEnv({ HOOK_SEND_SECRET: "hook-secret" });
  env.__store.set("meta:commands_version", "2026-12-16-v5");
  const group = { id: -100777, type: "supergroup" };
  await withMockFetch(
    async (url) => {
      if (url.includes("getChatMember")) {
        return new Response(JSON.stringify({ ok: true, result: { status: "creator" } }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("api.telegram.org")) return telegramOk();
      throw new Error(`url tak dikenal ${url}`);
    },
    async (calls) => {
      const update = { message: {
        chat: group, text: "/daftar inf-a", message_thread_id: 55,
        from: { id: 12345 },
      }};
      const res = await worker.fetch(webhookRequest(update), env);
      assert.equal(res.status, 200);
      const reg = JSON.parse(env.__store.get("hook:INF-A"));
      assert.equal(reg.chat_id, "-100777");
      assert.equal(reg.thread_id, "55");

      const sent = await worker.fetch(new Request("https://worker.example/hook-send", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer hook-secret" },
        body: JSON.stringify({ code: "INF-A", text: "hook uji" }),
      }), env);
      assert.equal(sent.status, 200);
      const sendCall = calls.filter((c) => c.url.includes("sendMessage")).at(-1);
      const payload = JSON.parse(sendCall.options.body);
      assert.equal(payload.chat_id, "-100777");
      assert.equal(payload.message_thread_id, 55);
      assert.equal(payload.text, "hook uji");
    }
  );
});

test("parseKirimUlang: nomor dari batch terakhir", () => {
  const { parseKirimUlang } = __test;
  assert.deepEqual(parseKirimUlang("kirim ulang 3 dari 10"), {
    matched: true, indices: [3], total: 10, invalid: false,
  });
  assert.deepEqual(parseKirimUlang("kirim ulang 5,3 dari 10").indices, [3, 5]);
  assert.equal(parseKirimUlang("kirim ulang 3").total, null);
  assert.equal(parseKirimUlang("kirim ulang 11 dari 10").invalid, true);
  assert.equal(parseKirimUlang("kirim ulang abc dari 10").invalid, true);
  assert.equal(parseKirimUlang("ambil 10").matched, false);
});
