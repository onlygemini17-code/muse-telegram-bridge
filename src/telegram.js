import { groupMessageId, jobPayloadId, sealJson } from "./security.js";
import { QUEUE_LIMITS, rateLimit } from "./limits.js";

export class BridgeError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export async function telegram(env, method, params = {}) {
  const multipart = params instanceof FormData;
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: multipart ? undefined : { "Content-Type": "application/json" },
    body: multipart ? params : JSON.stringify(params),
    signal: AbortSignal.timeout(multipart ? 30000 : 8000),
    redirect: "manual",
  });
  const data = await response.json();
  if (data.ok) return data.result;
  if (method === "editMessageText" && data.description?.includes("message is not modified")) return;
  if (data.error_code === 429) {
    throw new BridgeError(429, "telegram_rate_limit", data.parameters?.retry_after ?? 5);
  }
  if (data.error_code === 401) throw new BridgeError(503, "invalid_bot_token");
  throw new BridgeError(502, `telegram_${method}_${data.error_code}`);
}

const DOWNLOAD_LIMIT = 20 * 1024 * 1024;

function attachmentOf(m) {
  const kind = ["photo", "animation", "document", "video", "audio", "voice"].find(k => m[k]);
  if (!kind) return null;
  const file = kind === "photo" ? m.photo.at(-1) : m[kind];
  if (!file?.file_id) return null;
  return {
    file_id: file.file_id, kind, name: file.file_name ?? null,
    mime_type: kind === "photo" ? "image/jpeg" : file.mime_type ?? null,
    size: file.file_size ?? null, too_large: file.file_size > DOWNLOAD_LIMIT,
  };
}

export async function download(env, attachment) {
  if (attachment.too_large) throw new BridgeError(413, "file_too_large");
  const file = await telegram(env, "getFile", { file_id: attachment.file_id });
  if (file.file_size > DOWNLOAD_LIMIT) throw new BridgeError(413, "file_too_large");
  if (!file.file_path || !/^[A-Za-z0-9._~+\/-]+$/.test(file.file_path) ||
      file.file_path.split("/").includes("..")) {
    throw new BridgeError(502, "file_unavailable");
  }
  const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`, {
    redirect: "manual", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok || !response.body) throw new BridgeError(502, "file_unavailable");
  if (Number(response.headers.get("Content-Length")) > DOWNLOAD_LIMIT) {
    await response.body.cancel();
    throw new BridgeError(413, "file_too_large");
  }
  let downloaded = 0;
  const capped = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      downloaded += chunk.byteLength;
      if (downloaded > DOWNLOAD_LIMIT) throw new BridgeError(413, "file_too_large");
      controller.enqueue(chunk);
    },
  }));
  return new Response(capped, { headers: {
    "Content-Type": "application/octet-stream", "Content-Disposition": "attachment",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  } });
}

function parseMessage(m, bot, fullChat) {
  const isPrivate = m.chat.type === "private";
  const isGroup = m.chat.type === "group" || m.chat.type === "supergroup";
  if (!isPrivate && !isGroup) return null;

  const text = m.text ?? m.caption ?? "";
  const entities = m.entities ?? m.caption_entities ?? [];
  const reply = m.reply_to_message;
  const toBot = reply?.from?.id === bot.id;
  // Telegram offsets and JS string indexes both count UTF-16 code units.
  const mentions = entities.filter(e =>
    (e.type === "text_mention" && e.user?.id === bot.id) ||
    (e.type === "mention" && text.slice(e.offset, e.offset + e.length).toLowerCase() === "@" + bot.username)
  );
  if (isGroup && !toBot && !mentions.length && !fullChat) return null;
  let prompt = text;
  for (const e of mentions.sort((a, b) => b.offset - a.offset)) {
    prompt = prompt.slice(0, e.offset) + prompt.slice(e.offset + e.length);
  }
  return {
    text: prompt.trim() || text,
    from_id: m.from.id,
    date: m.date,
    trigger: toBot ? "reply" : mentions.length ? "mention" : isGroup ? "group" : "private",
    quoted: m.quote?.text ?? reply?.text ?? reply?.caption ?? null,
    reply_to_id: reply?.message_id ?? null,
  };
}

export function selectMuse(m, rules) {
  const dm = m.chat.type === "private";
  // Specific audiences win. Ties keep the first rule in priority order.
  let best = null, score = -1;
  for (const rule of rules) {
    const mode = dm ? rule.dm : rule.groups_mode;
    if (mode === "off") continue;
    if (mode === "list" && !JSON.parse(rule.users).includes(String(m.from.id))) continue;
    const groups = dm ? [] : JSON.parse(rule.groups);
    if (groups.length && !groups.includes(String(m.chat.id))) continue;
    const rank = (groups.length ? 2 : 0) + (mode === "list" ? 1 : 0);
    if (rank > score) {
      score = rank;
      best = rule;
    }
  }
  return best;
}

async function recordGroupInput(env, m, thread, attachment) {
  const raw = m.text ?? m.caption ?? "";
  const text = [...raw].slice(0, 1500).join("");
  const body = await sealJson(env, groupMessageId(m.chat.id, m.message_id), {
    text, truncated: text !== raw, file_kind: attachment?.kind ?? null,
    name: [m.from.first_name, m.from.last_name].filter(Boolean).join(" "),
    username: m.from.username ?? null,
  });
  await env.DB.prepare(`INSERT INTO group_messages(chat_id,message_id,thread_id,from_id,is_bot,name,username,body)
    SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM chat_groups WHERE chat_id=? AND full_chat=1)
      AND NOT EXISTS(SELECT 1 FROM moderation_log WHERE chat_id=? AND message_id=? AND outcome='success' AND action!='mute')
      AND (SELECT count(*) FROM group_messages WHERE chat_id=?) < 1000
    ON CONFLICT(chat_id,message_id) DO NOTHING`)
    .bind(m.chat.id, m.message_id, thread, m.from.id, Number(Boolean(m.from.is_bot)),
      "", null, body, m.chat.id, m.chat.id, m.message_id, m.chat.id).run();
}

export async function receive(update, env, ctx, bot, ownerRevision) {
  const m = update.message;
  if (!m?.from || m.sender_chat) return;
  const attachment = attachmentOf(m);
  if (!(m.text || m.caption || attachment)) return;
  const db = env.DB;
  const group = m.chat.type === "group" || m.chat.type === "supergroup";
  const thread = m.is_topic_message ? m.message_thread_id : null;
  const { results } = await db.prepare(`SELECT m.id,m.bot_id,m.dm,m.groups_mode,m.users,m.groups,m.attachments,
    g.full_chat,g.revision,g.turns,g.moderator_id,b.can_send,b.read_all,
    CAST(g.chat_id AS TEXT) IN (SELECT value FROM json_each(m.shared_groups)) AS participant
    FROM muses m LEFT JOIN chat_groups g ON g.chat_id=?
    LEFT JOIN group_bots b ON b.chat_id=g.chat_id AND b.bot_id=m.bot_id
    WHERE (m.bot_id=? OR m.id=g.moderator_id) AND m.enabled=1
    ORDER BY m.priority DESC,m.created,m.rowid`).bind(m.chat.id, bot.id).all();
  const local = results.filter(r => r.bot_id === bot.id);
  const listening = r => r.full_chat && r.participant && r.can_send;
  const moderator = group && !m.from.is_bot && selectMuse(m, results.filter(r =>
    r.id === r.moderator_id && listening(r) && r.read_all && (m.text || m.caption || r.attachments)));
  const listener = group && selectMuse(m, local.filter(listening));
  if (m.from.is_bot && !listener) return;
  const payload = parseMessage(m, bot, listener);
  if (!payload) return;
  if (ownerRevision != null) payload.owner_revision = ownerRevision;
  if (listener) {
    const { results: bots } = await db.prepare("SELECT id,username FROM channels").all();
    // Native bot updates include progress edits and duplicate the bridge's own final replies.
    if (bots.some(b => b.id === m.from.id)) return;
    await recordGroupInput(env, m, thread, attachment);
    if (payload.trigger === "group") {
      const raw = m.text ?? m.caption ?? "";
      const addressed = (m.entities ?? m.caption_entities ?? []).some(e => bots.some(b =>
        (e.type === "text_mention" && e.user?.id === b.id) ||
        (e.type === "mention" && raw.slice(e.offset + 1, e.offset + e.length).toLowerCase() === b.username)));
      if (addressed || bots.some(b => b.id === m.reply_to_message?.from?.id)) return;
      if (moderator && moderator.bot_id !== bot.id) return;
    }
    if (m.from.is_bot) {
      // One response to an external bot after a human spoke. Bot traffic alone cannot sustain a loop.
      const last = await db.prepare(`SELECT is_bot FROM group_messages WHERE chat_id=? AND thread_id IS ?
        AND message_id<? AND created>unixepoch()-600 ORDER BY message_id DESC LIMIT 1`)
        .bind(m.chat.id, thread, m.message_id).first();
      if (!last || last.is_bot) return;
      payload.trigger = "external_bot";
    }
  }
  const ambient = payload.trigger === "group" || payload.trigger === "external_bot";
  const muse = ambient ? moderator || listener : selectMuse(m, local);
  if (!muse) return;
  if (ambient) payload.sender_name = m.from.first_name ?? m.from.username ?? "";
  if (muse.attachments && attachment) payload.attachment = attachment;
  if (!payload.text && !payload.attachment) return;
  const revision = muse.participant && (ambient || muse.turns || muse.id === muse.moderator_id) ? muse.revision : null;
  try {
    await rateLimit(db, `job:chat:${m.chat.id}:user:${m.from.id}`, ambient ? 60 : 120);
    await rateLimit(db, `job:chat:${m.chat.id}`, 300);
    await rateLimit(db, `job:muse:${muse.id}`, 300);
  } catch (error) {
    // Telegram has already authenticated the webhook. Acknowledge excess work
    // instead of asking Telegram to retry it into the same queue.
    if (error instanceof BridgeError && error.status === 429) return;
    throw error;
  }
  const identity = {
    muse_id: muse.id, source_bot: bot.id, chat_id: m.chat.id,
    message_id: m.message_id, thread_id: thread,
  };
  const encryptedPayload = await sealJson(env, jobPayloadId(identity), payload);
  const result = await db.prepare(`INSERT INTO jobs(muse_id,source_bot,update_id,chat_id,message_id,thread_id,payload,discussion_rev,ambient)
    SELECT ?,?,?,?,?,?,?,?,?
    WHERE (SELECT count(*) FROM jobs WHERE muse_id=? AND done IS NULL) < ?
      AND (SELECT count(*) FROM jobs WHERE chat_id=? AND done IS NULL) < ?
      AND (SELECT count(*) FROM jobs WHERE done IS NULL) < ?
    ON CONFLICT DO NOTHING`)
    .bind(muse.id, bot.id, update.update_id, m.chat.id, m.message_id, thread, encryptedPayload,
      revision, Number(ambient), muse.id, QUEUE_LIMITS.perMuse,
      m.chat.id, QUEUE_LIMITS.perChat, QUEUE_LIMITS.global).run();
  if (result.meta.changes && !ambient) ctx.waitUntil(typing(env, { chat_id: m.chat.id, thread_id: thread }));
}

export async function typing(env, job) {
  try {
    await telegram(env, "sendChatAction", {
      chat_id: job.chat_id, message_thread_id: job.thread_id ?? undefined, action: "typing",
    });
  } catch {
    // Typing is transient. Its failure must not interrupt queue delivery.
  }
}

function splitText(text) {
  const chunks = [];
  while (text.length > 4000) {
    let end = text.lastIndexOf("\n", 3999) + 1;
    if (end < 2000) end = 4000;
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    chunks.push(text.slice(0, end));
    text = text.slice(end);
  }
  chunks.push(text);
  return chunks.filter(part => part.trim());
}

export async function publish(env, job, event, upload) {
  const ids = JSON.parse(job.reply_ids);
  const reply = { message_id: job.message_id, allow_sending_without_reply: true };
  if (upload && !job.file_message_id) {
    const form = new FormData();
    form.set("chat_id", String(job.chat_id));
    if (job.thread_id != null) form.set("message_thread_id", String(job.thread_id));
    form.set("reply_parameters", JSON.stringify(reply));
    form.set(event.file_kind, upload);
    const sent = await telegram(env, event.file_kind === "photo" ? "sendPhoto" : "sendDocument", form);
    await env.DB.prepare("UPDATE jobs SET file_message_id=? WHERE id=? AND lease=? AND muse_id=?")
      .bind(sent.message_id, job.id, job.lease, job.muse_id).run();
  }
  const trace = event.tools?.length ? "🛠 " + event.tools.join(" → ") : "";
  const body = [trace, event.text.trim()].filter(Boolean).join("\n\n") || (ids.length ? "附件已发送。" : "");
  const final = event.type === "done";
  const parts = splitText(final ? body : body + " ▌");
  if (!final && parts.length > 1) parts.splice(0, parts.length, parts[0] + " … ▌");
  for (const [index, text] of parts.entries()) {
    const base = { chat_id: job.chat_id, text, link_preview_options: { is_disabled: true } };
    if (ids[index]) {
      await telegram(env, "editMessageText", { ...base, message_id: ids[index] });
    } else {
      const sent = await telegram(env, "sendMessage", {
        ...base,
        message_thread_id: job.thread_id ?? undefined,
        reply_parameters: reply,
      });
      ids.push(sent.message_id);
      // Save each Telegram ID before the next request, including multi-part retries.
      await env.DB.prepare("UPDATE jobs SET reply_ids=? WHERE id=? AND lease=? AND muse_id=?")
        .bind(JSON.stringify(ids), job.id, job.lease, job.muse_id).run();
    }
  }
}
