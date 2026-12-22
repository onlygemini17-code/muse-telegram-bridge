import { BridgeError } from "./telegram.js";

const utf8 = new TextEncoder();
const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
function base64(data) {
  // A full multilingual reply can exceed the runtime's argument limit.
  const bytes = new Uint8Array(data);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
export const newKey = () => base64(crypto.getRandomValues(new Uint8Array(32)))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
export const digest = async s => base64(await crypto.subtle.digest("SHA-256", utf8.encode(s)));

export function assertBridgeKey(env) {
  if (typeof env.BRIDGE_KEY !== "string" || env.BRIDGE_KEY.length < 32) {
    throw new BridgeError(503, "BRIDGE_KEY must be at least 32 characters");
  }
}

export function assertAdminSecrets(env) {
  assertBridgeKey(env);
  if (typeof env.ADMIN_PASSWORD !== "string" || env.ADMIN_PASSWORD.length < 16) {
    throw new BridgeError(503, "ADMIN_PASSWORD must be at least 16 characters");
  }
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = utf8.encode(a), right = utf8.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

async function legacyCipher(env) {
  assertBridgeKey(env);
  const raw = await crypto.subtle.digest("SHA-256", utf8.encode("token:" + env.BRIDGE_KEY));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function cipher(env, id) {
  assertBridgeKey(env);
  const material = await crypto.subtle.importKey(
    "raw", utf8.encode(env.BRIDGE_KEY), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256",
    salt: utf8.encode("muse-relay:v2"),
    info: utf8.encode("encryption:" + String(id)),
  }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function seal(env, id, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(String(id)) },
    await cipher(env, id), utf8.encode(token));
  return "v2." + base64(iv) + "." + base64(encrypted);
}

export async function unseal(env, id, box) {
  const parts = String(box).split(".");
  const versioned = parts[0] === "v2";
  const [iv, data] = versioned ? parts.slice(1) : parts;
  if (!iv || !data || parts.length !== (versioned ? 3 : 2)) throw new Error("invalid_ciphertext");
  const raw = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes(iv), additionalData: utf8.encode(String(id)) },
    versioned ? await cipher(env, id) : await legacyCipher(env), bytes(data));
  return new TextDecoder().decode(raw);
}

const JSON_BOX = "enc:v1:";
export async function sealJson(env, id, value) {
  return JSON_BOX + await seal(env, id, JSON.stringify(value));
}

export async function openJson(env, id, value) {
  if (typeof value !== "string") throw new Error("invalid_encrypted_json");
  // Legacy rows are read only during migration; all new writes use sealJson.
  return JSON.parse(value.startsWith(JSON_BOX)
    ? await unseal(env, id, value.slice(JSON_BOX.length)) : value);
}

export const jobPayloadId = job =>
  `job-payload:${job.muse_id}:${job.source_bot}:${job.chat_id}:${job.message_id}:${job.thread_id ?? 0}`;
export const sharedReplyId = jobId => `shared-reply:${jobId}`;
export const groupMessageId = (chatId, messageId) => `group-message:${chatId}:${messageId}`;

export async function botEnv(env, row) {
  assertBridgeKey(env);
  if (!row.token_box) {
    if (!env.BOT_TOKEN?.startsWith(row.bot_id + ":")) throw new BridgeError(503, "原机器人 Token 与绑定不符");
    return env;
  }
  return { DB: env.DB, BRIDGE_KEY: env.BRIDGE_KEY, BOT_TOKEN: await unseal(env, row.bot_id, row.token_box) };
}

async function sign(key, text) {
  const k = await crypto.subtle.importKey("raw", utf8.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64(await crypto.subtle.sign("HMAC", k, utf8.encode(text)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function derivedSign(env, purpose, text) {
  assertBridgeKey(env);
  const key = await digest(`muse-relay:v2:${purpose}:${env.BRIDGE_KEY}`);
  return sign(key, text);
}

// Keep the existing webhook derivation so already-bound bots do not need rebinding.
export const hookSecret = (env, id) => {
  assertBridgeKey(env);
  return sign(env.BRIDGE_KEY, "webhook:" + id);
};
const session = (env, exp) => derivedSign(env, "admin-session", "admin:" + exp + ":" + env.ADMIN_PASSWORD);
const cookie = (value, seconds) => ({
  "Set-Cookie": `__Host-muse=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Strict`,
  "Cache-Control": "no-store",
});

export async function adminAuth(req, env, path, readJson) {
  assertAdminSecrets(env);
  if (req.method === "POST" && (req.headers.get("Origin") !== new URL(req.url).origin ||
      !req.headers.get("Content-Type")?.startsWith("application/json"))) throw new BridgeError(403, "来源无效");
  const now = Math.floor(Date.now() / 1000);
  if (path === "/api/logout" && req.method === "POST") {
    return Response.json({ ok: true }, { headers: cookie("", 0) });
  }
  if (path === "/api/login" && req.method === "POST") {
    const ip = await digest(req.headers.get("CF-Connecting-IP") || "local");
    const { password } = await readJson(req, 4096);
    // Reserve the attempt atomically before checking it, closing the parallel-login race.
    const row = await env.DB.prepare(`INSERT INTO login_limits VALUES(?,1,unixepoch()+300)
      ON CONFLICT(ip_hash) DO UPDATE SET
        fails=CASE WHEN expires<=unixepoch() THEN 1 ELSE fails+1 END,
        expires=CASE WHEN expires<=unixepoch() THEN excluded.expires ELSE expires END
      RETURNING fails,expires`).bind(ip).first();
    if (row.fails > 8 && row.expires > now) {
      throw new BridgeError(429, "尝试过多，请稍后再试", row.expires - now);
    }
    if (typeof password !== "string" || !timingSafeEqual(await digest(password), await digest(env.ADMIN_PASSWORD))) {
      throw new BridgeError(401, "管理密码不正确");
    }
    await env.DB.prepare("DELETE FROM login_limits WHERE ip_hash=?").bind(ip).run();
    const exp = now + 43200;
    return Response.json({ ok: true }, { headers: cookie(exp + "." + await session(env, exp), 43200) });
  }
  const match = req.headers.get("Cookie")?.match(/(?:^|;\s*)__Host-muse=(\d+)\.([\w-]+)(?:;|$)/);
  if (!match || Number(match[1]) <= now || !timingSafeEqual(match[2], await session(env, match[1]))) {
    throw new BridgeError(401, "请重新登录");
  }
}
