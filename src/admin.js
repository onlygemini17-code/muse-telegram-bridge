import { BridgeError, telegram } from "./telegram.js";
import { digest, hookSecret, newKey, seal, botEnv } from "./security.js";
import { directory, prepareScan, probe, saveGroup } from "./groups.js";

const invalid = msg => { throw new BridgeError(400, msg); };

function ids(text, group) {
  const values = [...new Set(String(text || "").split(/[\s,，]+/).filter(Boolean))];
  const pattern = group ? /^-[1-9]\d{0,15}$/ : /^[1-9]\d{0,15}$/;
  if (values.length > 500 || values.some(v => !pattern.test(v) || !Number.isSafeInteger(Number(v)))) {
    invalid(group ? "群 ID 应为负整数，最多 500 个" : "用户 ID 应为正整数，最多 500 个");
  }
  return values;
}

function settings(data) {
  const { dm, groups_mode, enabled, priority } = data;
  const name = String(data.name || "").trim();
  const prompt = String(data.prompt || "").trim();
  const users = ids(data.users, false);
  const groups = ids(data.groups, true);
  const shared = ids(data.shared_groups, true);
  if (shared.length && (groups_mode === "off" || (groups.length && shared.some(id => !groups.includes(id))))) {
    invalid("互看群必须在当前 Muse 的群聊范围内");
  }
  if (data.attachments !== undefined && typeof data.attachments !== "boolean") invalid("请选择附件开关");
  if (!name || name.length > 48 || prompt.length > 6000) invalid("请检查名称或提示词长度");
  if (![dm, groups_mode].every(mode => ["off", "list", "public"].includes(mode))) invalid("请选择访问范围");
  if ([dm, groups_mode].includes("list") && !users.length) invalid("请填写白名单用户 ID");
  if (typeof enabled !== "boolean" || !Number.isInteger(priority) || priority < 0 || priority > 100) invalid("优先级范围为 0 到 100");
  return [name, Number(enabled), dm, groups_mode, JSON.stringify(users), JSON.stringify(groups), priority, prompt,
    JSON.stringify(shared), Number(data.attachments ?? false)];
}

async function overview(db) {
  const [settings, channels, muses] = await db.batch([
    db.prepare("SELECT CAST(owner_id AS TEXT) AS owner_id FROM bridge_settings"),
    db.prepare("SELECT id,username,connected,token_box IS NULL AS legacy FROM channels ORDER BY rowid"),
    db.prepare(`SELECT m.id,m.name,m.bot_id,m.enabled,m.dm,m.groups_mode,m.users,m.groups,
      m.priority,m.prompt,m.shared_groups,m.attachments,m.last_poll,m.signal_id,m.key_hash IS NULL AS original_key,
      (SELECT count(*) FROM jobs j WHERE j.muse_id=m.id AND j.done IS NULL) AS pending,
      (SELECT count(*) FROM jobs j WHERE j.muse_id=m.id AND j.done IS NOT NULL) AS completed
      FROM muses m ORDER BY m.created,m.rowid`),
  ]);
  return { ...settings.results[0], ...await directory(db), channels: channels.results, muses: muses.results.map(m => ({
    ...m, users: JSON.parse(m.users), groups: JSON.parse(m.groups), shared_groups: JSON.parse(m.shared_groups),
  })) };
}

async function connect(env, data, origin) {
  const token = String(data.token || "").trim();
  let bot, runtime;
  if (token) {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) invalid("请填写有效的 BotFather Token");
    runtime = { BOT_TOKEN: token };
    bot = await telegram(runtime, "getMe");
    const exists = await env.DB.prepare("SELECT token_box FROM channels WHERE id=?").bind(bot.id).first();
    if (exists && !exists.token_box) invalid("请在 Cloudflare 修改原机器人的 BOT_TOKEN，再点击重新绑定");
    await env.DB.prepare(`INSERT INTO channels(id,username,token_box) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET username=excluded.username,token_box=excluded.token_box,connected=0`)
      .bind(bot.id, bot.username.toLowerCase(), await seal(env, bot.id, token)).run();
  } else {
    const row = await env.DB.prepare("SELECT id AS bot_id,token_box FROM channels WHERE id=?").bind(data.id).first();
    if (!row) invalid("找不到机器人");
    runtime = await botEnv(env, row);
    bot = await telegram(runtime, "getMe");
  }
  const legacy = !token && runtime === env;
  const path = legacy ? "/telegram" : "/telegram/" + bot.id;
  await telegram(runtime, "setWebhook", {
    url: origin + path, secret_token: legacy ? env.WEBHOOK_SECRET : await hookSecret(env, bot.id),
    allowed_updates: ["message", "my_chat_member"], max_connections: 4, drop_pending_updates: false,
  });
  await env.DB.prepare("UPDATE channels SET username=?,connected=1 WHERE id=?")
    .bind(bot.username.toLowerCase(), bot.id).run();
  return { id: bot.id, username: bot.username };
}

export async function admin(env, path, data, origin) {
  const db = env.DB;
  if (path === "/api/state") return overview(db);
  if (path === "/api/owner") {
    const id = data.owner_id;
    if (typeof id !== "string" || (id !== "" && (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))))) {
      invalid("请填写一个 Telegram 数字用户 ID，留空可解除绑定");
    }
    await db.prepare("UPDATE bridge_settings SET owner_id=?, revision=revision+1 WHERE owner_id IS NOT ?")
      .bind(id ? Number(id) : null, id ? Number(id) : null).run();
    return { owner_id: id || null };
  }
  if (path === "/api/connect") return connect(env, data, origin);
  if (path === "/api/scan") return prepareScan(env, data.bot_id, origin);
  if (path === "/api/probe") return probe(env, data);
  if (path === "/api/group") return saveGroup(db, data);
  if (path === "/api/moderation-log") {
    const { results } = await db.prepare(`SELECT * FROM moderation_log WHERE chat_id=?
      ORDER BY created DESC,message_id DESC LIMIT 30`).bind(data.chat_id).all();
    return { entries: results };
  }
  if (path === "/api/save") {
    if (data.id && data.shared_groups === undefined) {
      const row = await db.prepare("SELECT shared_groups FROM muses WHERE id=?").bind(data.id).first();
      if (!row) invalid("该 Muse 已不存在");
      const groups = ids(data.groups, true);
      data.shared_groups = data.groups_mode === "off" ? [] : JSON.parse(row.shared_groups)
        .filter(id => !groups.length || groups.includes(id));
    }
    const values = settings(data);
    if (data.id) {
      const saved = await db.prepare(`UPDATE muses SET name=?,enabled=?,dm=?,groups_mode=?,users=?,groups=?,
        priority=?,prompt=?,shared_groups=?,attachments=? WHERE id=? RETURNING id`).bind(...values, data.id).first();
      if (!saved) invalid("该 Muse 已不存在");
      return saved;
    }
    const key = newKey();
    const id = crypto.randomUUID();
    const added = await db.prepare(`INSERT INTO muses
      (name,enabled,dm,groups_mode,users,groups,priority,prompt,shared_groups,attachments,id,key_hash,signal_id,bot_id)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,id FROM channels WHERE id=? AND connected=1 RETURNING id`)
      .bind(...values, id, await digest(key), crypto.randomUUID(), data.bot_id ?? null).first();
    if (!added) invalid("请先连接 Telegram 机器人");
    return { id, key };
  }
  if (path === "/api/signal") {
    if (typeof data.enabled !== "boolean") invalid("请选择检测开关");
    const updated = await db.prepare(`UPDATE muses SET signal_id=CASE WHEN ? THEN
      coalesce(signal_id,?) ELSE NULL END WHERE id=? RETURNING signal_id`)
      .bind(Number(data.enabled), crypto.randomUUID(), data.id).first();
    if (!updated) invalid("找不到 Muse");
    return updated;
  }
  if (path === "/api/rotate") {
    const key = data.key === undefined ? newKey() : data.key;
    if (typeof key !== "string" || !/^[A-Za-z0-9._~+\/-]{16,128}$/.test(key)) {
      invalid("密钥须为 16 至 128 位字母、数字或 . _ ~ + / -");
    }
    const hash = await digest(key);
    if (key === env.MUSE_KEY || await db.prepare("SELECT 1 FROM muses WHERE key_hash=?").bind(hash).first()) {
      invalid("该密钥已在使用，请换一个");
    }
    const updated = await db.prepare("UPDATE muses SET key_hash=?,last_poll=NULL WHERE id=? RETURNING id")
      .bind(hash, data.id).first();
    if (!updated) invalid("找不到 Muse");
    return { id: data.id, key };
  }
  if (path === "/api/remove") {
    const deleted = await db.prepare(`DELETE FROM muses WHERE id=? AND id!='main' AND enabled=0
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE muse_id=muses.id AND done IS NULL) RETURNING id`)
      .bind(data.id).first();
    if (!deleted) invalid("仅可删除已暂停、无待处理任务的新增 Muse");
    return { ok: true };
  }
  throw new BridgeError(404, "not_found");
}
