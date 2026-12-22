import assert from "node:assert/strict";
import worker from "../src/index.js";
import { database } from "./database.mjs";
import { openJson, seal, sealJson, unseal } from "../src/security.js";
import { rateLimit } from "../src/limits.js";

const origin = "https://relay.example.org";
const strong = {
  ADMIN_PASSWORD: "local-admin-password-123",
  BRIDGE_KEY: "local-bridge-key-1234567890abcdef",
};

async function call(env, path, body, headers = {}) {
  const response = await worker.fetch(new Request(origin + path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }), env, { waitUntil() {} });
  return { response, data: await response.json() };
}

// Weak deployment secrets fail closed.
{
  const { DB } = database();
  const weak = { DB, ADMIN_PASSWORD: "short", BRIDGE_KEY: "short" };
  assert.equal((await call(weak, "/api/login", { password: "short" })).response.status, 503);
  assert.equal((await call(weak, "/v1/ready", { signal_id: crypto.randomUUID() })).response.status, 503);
}

// New ciphertext is versioned; legacy token/private boxes remain readable.
{
  const env = { ...strong };
  const box = await seal(env, "demo", "secret-value");
  assert.match(box, /^v2\./);
  assert.equal(await unseal(env, "demo", box), "secret-value");
  const jsonBox = await sealJson(env, "demo-json", { text: "hello" });
  assert.match(jsonBox, /^enc:v1:v2\./);
  assert.deepEqual(await openJson(env, "demo-json", jsonBox), { text: "hello" });
  assert.deepEqual(await openJson(env, "demo-json", '{"text":"legacy"}'), { text: "legacy" });
}

// Ready probes and generic buckets are rate-limited.
{
  const { DB } = database();
  const env = { DB, ...strong };
  const signal_id = crypto.randomUUID();
  for (let i = 0; i < 60; i++) {
    assert.equal((await call(env, "/v1/ready", { signal_id })).response.status, 200);
  }
  const limited = await call(env, "/v1/ready", { signal_id });
  assert.equal(limited.response.status, 429);
  assert.ok(Number(limited.response.headers.get("Retry-After")) > 0);
  await rateLimit(DB, "test-bucket", 1, 60);
  await assert.rejects(() => rateLimit(DB, "test-bucket", 1, 60), /rate_limited/);
}

// Oversized JSON is rejected before endpoint processing.
{
  const { DB } = database();
  const env = { DB, ...strong };
  const result = await call(env, "/v1/ready", {
    signal_id: crypto.randomUUID(), padding: "x".repeat(5000),
  });
  assert.equal(result.response.status, 413);
}

// Queue caps drop excess Telegram work and new job payloads are encrypted.
{
  const { DB, sqlite } = database();
  const env = { DB, ...strong };
  let webhookSecret;
  globalThis.fetch = async (url, init) => {
    const method = url.split("/").pop();
    const body = JSON.parse(init.body);
    if (method === "setWebhook") webhookSecret = body.secret_token;
    return Response.json({
      ok: true,
      result: method === "getMe" ? { id: 123, username: "demo_bot" } : true,
    });
  };
  const login = await call(env, "/api/login", { password: env.ADMIN_PASSWORD });
  const cookie = login.response.headers.get("Set-Cookie").split(";")[0];
  const admin = async (path, body) => {
    const result = await call(env, "/api/" + path, body, { Cookie: cookie });
    assert.equal(result.response.status, 200, path);
    return result.data;
  };
  await admin("connect", { token: "123:" + "x".repeat(32) });
  const muse = await admin("save", {
    name: "Demo", bot_id: 123, dm: "public", users: "", groups_mode: "off",
    groups: "", enabled: true, priority: 50,
  });
  const insert = sqlite.prepare(`INSERT INTO jobs(muse_id,source_bot,update_id,chat_id,message_id,payload)
    VALUES(?,123,?,42,?,'enc:v1:placeholder')`);
  for (let i = 0; i < 100; i++) insert.run(muse.id, 1000 + i, 1000 + i);
  const deliver = id => call(env, "/telegram/123", {
    update_id: id,
    message: {
      message_id: id, text: "queue-cap-secret-text",
      chat: { id: 42, type: "private" }, from: { id: 42 },
    },
  }, { "X-Telegram-Bot-Api-Secret-Token": webhookSecret });
  assert.equal((await deliver(2001)).response.status, 200);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM jobs WHERE done IS NULL").get().n, 100);
  sqlite.exec("DELETE FROM jobs");
  assert.equal((await deliver(2002)).response.status, 200);
  const payload = sqlite.prepare("SELECT payload FROM jobs").get().payload;
  assert.match(payload, /^enc:v1:v2\./);
  assert.ok(!payload.includes("queue-cap-secret-text"));
}

console.log("Security passed: secret strength, ciphertext versions, body/rate limits, queue cap and encrypted payload.");
