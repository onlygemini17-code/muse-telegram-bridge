import { BridgeError, receive } from "./telegram.js";
import { adminAuth, assertBridgeKey, botEnv, digest, hookSecret, timingSafeEqual } from "./security.js";
import { admin } from "./admin.js";
import { jobFile, poll, ready, report } from "./queue.js";
import { observeGroup } from "./groups.js";
import { ownerCommand, ownerRevision } from "./owner.js";
import { expireHistory } from "./private-context.js";
import { clientIp, rateLimit, rateLimitRequest } from "./limits.js";

const BODY_LIMITS = Object.freeze({
  admin: 64 * 1024,
  telegram: 256 * 1024,
  small: 4 * 1024,
  event: 256 * 1024,
});

function json(data, status = 200, retryAfter) {
  const headers = { "Cache-Control": "no-store" };
  if (retryAfter) headers["Retry-After"] = String(retryAfter);
  return Response.json(data, { status, headers });
}

async function readJson(request, limit = BODY_LIMITS.small, allowEmpty = false) {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    throw new BridgeError(413, "body_too_large");
  }
  if (!request.body) {
    if (allowEmpty) return {};
    throw new BridgeError(400, "invalid_json");
  }
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new BridgeError(413, "body_too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(400, "invalid_json");
  }
  if (!size && allowEmpty) return {};
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new BridgeError(400, "invalid_json");
  }
}

async function readUpload(request) {
  const limit = 8 * 1024 * 1024;
  const length = request.headers.get("Content-Length");
  if (!length) throw new BridgeError(411, "content_length_required");
  if (!/^\d+$/.test(length) || Number(length) > limit + BODY_LIMITS.event + 16 * 1024) {
    throw new BridgeError(413, "file_too_large");
  }
  let form, event;
  try {
    form = await request.formData();
    const rawEvent = form.get("event");
    if (typeof rawEvent !== "string" || new TextEncoder().encode(rawEvent).byteLength > BODY_LIMITS.event) {
      throw new BridgeError(413, "body_too_large");
    }
    event = JSON.parse(rawEvent);
    if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error();
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(400, "invalid_multipart");
  }
  const file = form.get("file");
  if (!(file instanceof File) || !file.size || form.getAll("file").length !== 1) {
    throw new BridgeError(400, "invalid_attachment");
  }
  if (file.size > limit) throw new BridgeError(413, "file_too_large");
  return { event, file };
}

function validTelegramUpdate(update) {
  if (!Number.isSafeInteger(update.update_id)) return false;
  const message = update.message;
  if (message !== undefined) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    if (!Number.isSafeInteger(message.message_id) || !message.chat ||
        !Number.isSafeInteger(message.chat.id) || typeof message.chat.type !== "string") return false;
    if (message.from !== undefined &&
        (!message.from || typeof message.from !== "object" || !Number.isSafeInteger(message.from.id))) return false;
    for (const field of ["text", "caption"]) {
      if (message[field] !== undefined && typeof message[field] !== "string") return false;
    }
    for (const field of ["entities", "caption_entities", "photo"]) {
      if (message[field] !== undefined && !Array.isArray(message[field])) return false;
    }
  }
  const member = update.my_chat_member;
  if (member !== undefined &&
      (!member || typeof member !== "object" || !member.chat ||
       !Number.isSafeInteger(member.chat.id) || typeof member.chat.type !== "string")) return false;
  return true;
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path.startsWith("/api/")) {
    const auth = await adminAuth(request, env, path, readJson);
    if (auth) return auth;
    await rateLimitRequest(env.DB, request, "admin", 300);
    if (path === "/api/state" && request.method === "GET") return json(await admin(env, path));
    if (request.method !== "POST") throw new BridgeError(405, "method_not_allowed");
    return json(await admin(env, path, await readJson(request, BODY_LIMITS.admin), url.origin));
  }
  if (request.method === "GET" || request.method === "HEAD") {
    if (path === "/admin" || path === "/admin/") return Response.redirect(url.origin + "/", 302);
    const asset = await env.ASSETS.fetch(request);
    const res = new Response(asset.body, asset);
    res.headers.set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
    res.headers.set("Referrer-Policy", "no-referrer");
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("Cache-Control", "no-cache");
    return res;
  }
  if (request.method !== "POST") return json({ error: "not_found" }, 404);
  assertBridgeKey(env);
  const hook = path.match(/^\/telegram(?:\/(\d+))?$/);
  if (hook) {
    const secret = hook[1] ? await hookSecret(env, hook[1]) : env.WEBHOOK_SECRET;
    if (!secret || !timingSafeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), secret)) {
      throw new BridgeError(403, "forbidden");
    }
    await rateLimit(env.DB, `telegram:bot:${hook[1] || "legacy"}:ip:${clientIp(request)}`, 600);
    const bot = await env.DB.prepare(`SELECT id,id AS bot_id,username,token_box,owner_id,revision
      FROM channels CROSS JOIN bridge_settings WHERE id=?`)
      .bind(Number(hook[1] || env.BOT_TOKEN?.split(":")[0] || 0)).first();
    if (!bot || Boolean(hook[1]) !== Boolean(bot.token_box)) throw new BridgeError(503, "bot_unavailable");
    const update = await readJson(request, BODY_LIMITS.telegram);
    // Acknowledge unsupported/malformed updates so Telegram does not retry a poison message forever.
    if (!validTelegramUpdate(update)) return json({ ok: true, ignored: true });
    if (!await observeGroup(env.DB, update, bot) && update.message) {
      const runtime = await botEnv(env, bot);
      const revision = ownerRevision(update.message, bot);
      if (!await ownerCommand(runtime, update.message, bot, revision)) {
        await receive(update, runtime, ctx, bot, revision);
      }
    }
    return json({ ok: true });
  }
  if (path === "/v1/ready") {
    const { signal_id } = await readJson(request, BODY_LIMITS.small);
    await rateLimitRequest(env.DB, request, "ready", 120);
    if (typeof signal_id === "string") {
      await rateLimit(env.DB, `ready:signal:${signal_id}`, 60);
    }
    return json(await ready(env.DB, signal_id));
  }
  if (!["/v1/check", "/v1/poll", "/v1/event", "/v1/file"].includes(path)) return json({ error: "not_found" }, 404);
  const key = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (!key || key.length > 512) throw new BridgeError(401, "unauthorized");
  await rateLimitRequest(env.DB, request, "muse-auth", 600);
  const hash = await digest(key);
  const muse = await env.DB.prepare(`SELECT m.id,m.bot_id,m.enabled,m.prompt,m.last_poll,m.signal_id,c.token_box,
    m.groups_mode,m.shared_groups,m.attachments,m.users
    FROM muses m JOIN channels c ON c.id=m.bot_id
    WHERE m.key_hash=? OR (m.id='main' AND m.key_hash IS NULL AND ?=1)`)
    .bind(hash, Number(timingSafeEqual(key, env.MUSE_KEY || ""))).first();
  if (!muse) throw new BridgeError(401, "unauthorized");
  const limits = {
    "/v1/check": 60,
    "/v1/poll": 300,
    "/v1/event": 600,
    "/v1/file": 60,
  };
  await rateLimit(env.DB, `muse:${muse.id}:${path}`, limits[path]);
  if (path === "/v1/check") {
    const { signal_id } = await readJson(request, BODY_LIMITS.small);
    if (!muse.signal_id || !timingSafeEqual(signal_id, muse.signal_id)) {
      throw new BridgeError(403, "signal_mismatch");
    }
    return json({ ok: true, enabled: Boolean(muse.enabled) });
  }
  const runtime = await botEnv(env, muse);
  if (path === "/v1/poll") {
    await readJson(request, BODY_LIMITS.small, true);
    return json(await poll(runtime, ctx, muse));
  }
  if (path === "/v1/file") return jobFile(runtime, await readJson(request, BODY_LIMITS.small), muse);
  if (request.headers.get("Content-Type")?.startsWith("multipart/form-data")) {
    if (!muse.attachments) throw new BridgeError(403, "attachments_disabled");
    const { event, file } = await readUpload(request);
    return json(await report(runtime, event, muse, file));
  }
  return json(await report(runtime, await readJson(request, BODY_LIMITS.event), muse));
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof BridgeError) {
        return json({ error: error.message, retry_after: error.retryAfter }, error.status, error.retryAfter);
      }
      // Never log Telegram URLs, message bodies or authorization headers.
      return json({ error: "temporarily_unavailable" }, 503, 3);
    }
  },
  async scheduled(event, env) {
    assertBridgeKey(env);
    // The existing five-minute cron now enforces retention continuously instead
    // of leaving expired context and plaintext-era rows until a daily run.
    await env.DB.batch([
      expireHistory(env.DB),
      env.DB.prepare("DELETE FROM login_limits WHERE expires<=unixepoch()"),
      env.DB.prepare("DELETE FROM rate_limits WHERE expires<=unixepoch()"),
      env.DB.prepare("DELETE FROM moderation_log WHERE created<=unixepoch()-604800"),
      env.DB.prepare("DELETE FROM group_messages WHERE created<=unixepoch()-21600"),
      env.DB.prepare("UPDATE jobs SET shared_reply=NULL WHERE shared_reply IS NOT NULL AND done<=unixepoch()-21600"),
      env.DB.prepare("DELETE FROM jobs WHERE done < unixepoch()-86400"),
      env.DB.prepare("DELETE FROM jobs WHERE done IS NULL AND created < unixepoch()-86400 AND until_ts<=unixepoch()"),
    ]);
  },
};
