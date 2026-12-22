import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { database } from "./database.mjs";
import worker from "../src/index.js";
import { hookGuide } from "../public/hook-guide.js";

// No external calls. Use SQLite for the D1 statements and fake all Telegram responses.
const { sqlite, DB } = database(`
  INSERT INTO bot VALUES(1,100,'oldbot','["42"]');
  INSERT INTO jobs(id,chat_id,message_id,done) VALUES(10,42,5,unixepoch());
`);
const env = { DB, ADMIN_PASSWORD: "local-admin-password-123", BRIDGE_KEY: "local-bridge-key-1234567890abcdef", MUSE_KEY: "old",
  BOT_TOKEN: "100:example", WEBHOOK_SECRET: "test" };
const pending = [];
const ctx = { waitUntil: p => pending.push(p) };
let webhook, subscribed;
const sent = [], replies = [];
const uploads = [], downloads = [];
let throttleText = false;
const management = [];
let adminRights = true, targetStatus = "member", failAction = false;
globalThis.fetch = async (url, init) => {
  if (url.includes("/file/bot")) {
    downloads.push(url);
    return new Response(new Uint8Array([0, 1, 255]), { headers: { "X-Private": "hidden" } });
  }
  if (init.body instanceof FormData) {
    uploads.push({ url, form: init.body });
    return Response.json({ ok: true, result: { message_id: 88 } });
  }
  const data = JSON.parse(init.body);
  if (url.endsWith("/getFile")) {
    assert.equal(data.file_id, "telegram-private-id");
    return Response.json({ ok: true, result: { file_path: "docs/file.bin", file_size: 3 } });
  }
  if (url.endsWith("/sendMessage") && throttleText) {
    throttleText = false;
    return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } });
  }
  if (url.endsWith("/setWebhook")) {
    subscribed = data.allowed_updates;
    if (url.includes("bot200:")) webhook = data.secret_token;
  }
  if (url.endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: {
    url: origin + "/telegram", allowed_updates: ["message"] } });
  if (url.endsWith("/getChat")) return Response.json({ ok: true, result: {
    type: "supergroup", id: data.chat_id, title: "讨论小组", permissions: { can_send_messages: true, can_send_photos: true } } });
  if (url.endsWith("/getChatMember")) return Response.json({ ok: true, result: {
    user: { id:data.user_id, is_bot:[100,200].includes(data.user_id) },
    status: data.user_id === 100 ? "administrator" : targetStatus,
    can_restrict_members: adminRights, can_delete_messages: adminRights } });
  if (/\/(deleteMessage|restrictChatMember|banChatMember)$/.test(url)) {
    management.push([url.split("/").at(-1),data]);
    if (failAction) throw new Error("lost response");
    return Response.json({ ok:true, result:true });
  }
  if (url.includes("bot100:") && url.endsWith("/getMe")) return Response.json({ ok: true, result: { id:100, username:"oldbot" } });
  if (url.endsWith("/sendMessage")) { sent.push(data.chat_id); replies.push(data); }
  const result = url.endsWith("/getMe") ? { id: 200, username: "newbot" } : { message_id: 55 };
  return Response.json({ ok: true, result });
};
const origin = "https://sample.invalid";
async function request(path, body, headers = {}, expected = 200) {
  const req = new Request(origin + path, { method: body ? "POST" : "GET",
    headers: { origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  const data = await res.json();
  assert.equal(res.status, expected, path + " " + (data.error || ""));
  return { data, cookie: res.headers.get("Set-Cookie")?.split(";")[0] };
}
await request("/api/state", undefined, {}, 401);
const { cookie } = await request("/api/login", { password: env.ADMIN_PASSWORD });
const admin = async (name, body) => (await request("/api/" + name, body, { cookie })).data;
assert.equal((await admin("state")).muses[0].completed, 1);
const opts = { name: "support", bot_id: 100, enabled: true, priority: 100, dm: "public",
  groups_mode: "public", users: "", groups: "-99", prompt: "collect feedback" };
const service = await admin("save", opts);
await admin("connect", { token: "200:" + "x".repeat(32) });
const other = await admin("save", { ...opts, bot_id: 200 });
await request("/api/key", { id: service.id }, {}, 401);
await request("/api/key", { id: service.id }, { cookie, origin: "https://untrusted.invalid" }, 403);
await request("/api/key", { id: service.id }, { cookie }, 404);
await request("/api/rotate", { id: service.id }, {}, 401);
assert.doesNotMatch(JSON.stringify(await admin("state")), /key_box|key_hash/);
assert.ok(!JSON.stringify(await admin("state")).includes(service.key));
assert.equal(sqlite.prepare("SELECT count(*) n FROM pragma_table_info('muses') WHERE name='key_box'").get().n, 0);
assert.ok(sqlite.prepare("SELECT key_hash FROM muses WHERE id=?").get(service.id).key_hash);
assert.ok(!JSON.stringify(sqlite.prepare("SELECT * FROM muses WHERE id=?").get(service.id)).includes(service.key));
const deliver = (id, from, chat, text, entities = [], second = false, reply = undefined) =>
  request(second ? "/telegram/200" : "/telegram", { update_id: id, message: { message_id: id, text, entities,
    chat: { id: chat, type: chat < 0 ? "supergroup" : "private" }, from: { id: from }, reply_to_message: reply } },
    { "X-Telegram-Bot-Api-Secret-Token": second ? webhook : "test" });
const auth = key => ({ Authorization: "Bearer " + key });
const poll = async key => (await request("/v1/poll", {}, auth(key))).data.job;
const initialMuses = (await admin("state")).muses;
assert.equal(initialMuses.find(m => m.id === "main").signal_id, null);
const initialSignal = id => initialMuses.find(m => m.id === id).signal_id;
assert.ok(initialSignal(service.id) && initialSignal(other.id));
assert.notEqual(initialSignal(service.id), initialSignal(other.id));
const toggle = (m, enabled) => admin("signal", { id: m.id, enabled });
const signal = { signal_id: initialSignal(service.id) };
assert.deepEqual(await toggle(service, true), signal);
const secondSignal = await toggle(other, true);
const probe = async (body, ready) => assert.deepEqual((await request("/v1/ready", body)).data, { ready });
await probe(signal, false);
await probe({}, false);
await request("/api/signal", { id: service.id, enabled: false }, {}, 401);
for (const path of ["poll", "event", "file", "check"]) {
  await request("/v1/" + path, signal, {}, 401);
  await request("/v1/" + path, signal, auth(signal.signal_id), 401);
}
await request("/v1/check", signal, auth(other.key), 403);
assert.deepEqual((await request("/v1/check", signal, auth(service.key))).data, { ok: true, enabled: true });
const guide = hookGuide(origin, service.id, signal.signal_id);
const script = guide.split("#!/usr/bin/env bash")[1].split("\n\n")[0];
assert.ok(script.includes(signal.signal_id) && script.includes(origin + "/v1/ready"));
assert.doesNotMatch(script, /Authorization|MUSE_KEY|\/v1\/poll|\/v1\/event/);
const credentialGuide = hookGuide(origin, service.id, null);
assert.doesNotMatch(credentialGuide, /signal_id|\/v1\/check/);
const setupGuide = readFileSync("Muse接入说明.md", "utf8");
const backfillGuide = readFileSync("Muse后台补查.md", "utf8");
for (const instructions of [guide, credentialGuide, setupGuide, backfillGuide]) {
  assert.ok(!instructions.includes(service.key));
  assert.match(instructions, /Telegram 后台补查/);
  assert.match(instructions, /没有才新建/);
  assert.match(instructions, /每 5 分钟/);
  assert.match(instructions, /poll 用 yield_ms=90000，event 用 yield_ms=45000，file 和 event-file 用 yield_ms=120000/);
  assert.match(instructions, /process\.poll 等待同一进程/);
  assert.match(instructions, /本轮不再领取/);
}
await deliver(11, 42, 42, "private");
await deliver(11, 42, 42, "private");
await probe(signal, false);
await deliver(12, 77, 77, "help");
const encryptedPayload = sqlite.prepare("SELECT payload FROM jobs WHERE chat_id=77 AND message_id=12").get().payload;
assert.match(encryptedPayload, /^enc:v1:v2\./);
assert.ok(!encryptedPayload.includes("help"));
const queueSnapshot = () => JSON.stringify(sqlite.prepare(
  "SELECT id,muse_id,done,lease,attempt,seq FROM jobs ORDER BY id").all());
const queueBeforeProbe = queueSnapshot();
await probe(signal, true);
await probe(signal, true);
await probe(secondSignal, false);
await request("/v1/check", signal, auth(service.key));
assert.equal(queueSnapshot(), queueBeforeProbe);
assert.equal((await admin("state")).muses.find(m => m.id === service.id).last_poll, null);
await admin("save", { ...opts, id: service.id, enabled: false });
await probe(signal, false);
await admin("save", { ...opts, id: service.id });
await probe(signal, true);
await deliver(12, 77, 77, "other", [], true);
await deliver(13, 77, -99, "ignore");
await deliver(14, 77, -88, "@oldbot ignore", [{ type:"mention", offset:0, length:7 }]);
await deliver(15, 77, -99, "@oldbot report", [{ type:"mention", offset:0, length:7 }]);
await deliver(16, 42, -88, "answer", [], false, { from: { id: 100 }, text: "old" });
const primary = await poll("old"), support = await poll(service.key);
assert.equal(support.attempt, 1);
await probe(signal, true);
await probe(secondSignal, true);
assert.equal(primary.text, "private");
assert.equal(support.text, "help");
assert.equal(support.system_prompt, "collect feedback");
assert.equal(support.group, null);
assert.equal((await poll(other.key)).text, "other");
const reportJob = await poll(service.key);
await probe(signal, false);
await probe(secondSignal, false);
sqlite.exec("SAVEPOINT ordering");
await deliver(17, 77, 77, "behind active lease");
await probe(signal, false);
sqlite.prepare("UPDATE jobs SET until_ts=0 WHERE id=?").run(support.id);
await probe(signal, true);
sqlite.prepare("UPDATE jobs SET attempt=5 WHERE muse_id=?").run(service.id);
await probe(signal, false);
sqlite.exec("ROLLBACK TO ordering; RELEASE ordering");
await toggle(service, false);
await request("/v1/check", signal, auth(service.key), 403);
assert.notEqual((await toggle(service, true)).signal_id, signal.signal_id);
assert.equal(reportJob.text, "report");
assert.equal(reportJob.group.chat_id, -99);
assert.deepEqual(reportJob.group.actions, []);
assert.deepEqual(reportJob.group_context, []);
assert.equal(reportJob.can_send_file, false);
assert.equal((await poll("old")).trigger, "reply");
const final = { id: primary.id, lease: primary.lease, seq: 1, type: "done", text: "sent" };
await request("/v1/event", final, auth(service.key), 409);
await request("/v1/event", final, auth("old"));
await request("/v1/event", final, auth("old"));
assert.deepEqual(sent, [42]);
assert.equal(sqlite.prepare("SELECT count(*) n FROM jobs").get().n, 6);

const event = (job, text, seq = 1, type = "done") => ({ id: job.id, lease: job.lease, seq, type, text });
const finish = (key, job, text) => request("/v1/event", event(job, text), auth(key));
// A new consumer must be able to answer without any local session state.
sqlite.exec("SAVEPOINT private_history");
await deliver(1001, 42, 42, "上次说了什么？", [], false, { from: { id: 100 }, text: "sent" });
const follow = await poll("old");
assert.equal(follow.session_id, primary.session_id);
assert.deepEqual(follow.private_context.map(t => [t.user.text, t.assistant.text]), [["private", "sent"]]);
assert.equal(follow.text, "上次说了什么？");
assert.equal(follow.quoted, "sent");
assert.match(follow.system_prompt, /private_context/);
assert.deepEqual(primary.private_context, []);
assert.deepEqual(reportJob.private_context, []);
assert.equal(reportJob.private_summary, "");
assert.equal(reportJob.summarize_private, false);
const stored = id => sqlite.prepare("SELECT payload,shared_reply,private_box FROM jobs WHERE id=?").get(id);
assert.equal(stored(primary.id).payload, null);
assert.equal(stored(primary.id).shared_reply, null);
assert.ok(stored(primary.id).private_box);
assert.doesNotMatch(stored(primary.id).private_box, /private|sent/);
await request("/v1/event", event(follow, "进度", 1, "progress"), auth("old"));
assert.equal(stored(follow.id).private_box, null);
const longReply = "中".repeat(31998) + "🌍";
await request("/v1/event", { ...event(follow, longReply, 2), tools: ["搜索"] }, auth("old"));
await deliver(1002, 42, 42, "继续");
const continued = await poll("old");
assert.equal(continued.private_context[1].assistant.text, longReply);
assert.equal(continued.private_context[1].assistant.truncated, false);
assert.doesNotMatch(JSON.stringify(continued.private_context), /搜索|进度|lease/);
await finish("old", continued, "ok");
await request("/telegram", { update_id: 1003, message: { message_id: 1003, from: { id: 42 },
  chat: { id: 42, type: "private" }, text: "另一个话题", is_topic_message: true, message_thread_id: 9 } },
  { "X-Telegram-Bot-Api-Secret-Token": "test" });
const topic = await poll("old");
assert.deepEqual(topic.private_context, []);
await finish("old", topic, "话题内");
sqlite.exec("UPDATE muses SET enabled=0 WHERE id='main'");
await deliver(1004, 42, 42, "同一个人，另一位助手");
const rerouted = await poll(service.key);
assert.deepEqual(rerouted.private_context, []);
await finish(service.key, rerouted, "另一位助手");
await deliver(1005, 43, 43, "不同用户");
const stranger = await poll(service.key);
assert.deepEqual(stranger.private_context, []);
await finish(service.key, stranger, "独立会话");
sqlite.exec("UPDATE muses SET enabled=1 WHERE id='main'");
const historySize = () => sqlite.prepare("SELECT count(*) n FROM jobs WHERE private_session=? AND private_box IS NOT NULL")
  .get(primary.session_id).n;
// Three turns completed above. The two retained turns never advance the next block.
const hidden = "用户决定下周去杭州";
for (let i = 4; i <= 49; i++) {
  await deliver(1100 + i, 42, 42, "问" + i);
  const job = await poll("old");
  assert.equal(job.summarize_private, i % 12 === 0);
  assert.ok(job.private_context.length <= 12);
  if (i === 12) {
    assert.equal(job.private_context.length, 11);
    assert.equal(job.private_context[1].assistant.text, longReply);
    assert.match(job.system_prompt, /顶层字段 private_summary/);
    const done = { ...event(job, "答12"), private_summary: hidden };
    await request("/v1/event", done, auth("old"));
    await request("/v1/event", done, auth("old"));
    assert.equal(historySize(), 3);
    assert.equal(replies.at(-1).text, "答12");
    assert.ok(!stored(primary.id).private_box.includes(hidden));
    continue;
  }
  if (i === 13 || i === 25 || i === 49) {
    assert.deepEqual(job.private_context.map(t => t.user.text), ["问" + (i-2), "问" + (i-1)]);
    if (i === 13) {
      assert.equal(job.private_summary, hidden);
      sqlite.exec("SAVEPOINT summary_expiry");
      sqlite.prepare("UPDATE jobs SET done=unixepoch()-86400 WHERE id=?").run(primary.id);
      sqlite.prepare("UPDATE jobs SET until_ts=0 WHERE id=?").run(job.id);
      const renewed = await poll("old");
      assert.equal(renewed.private_summary, "");
      assert.equal(renewed.private_context.length, 2);
      sqlite.exec("ROLLBACK TO summary_expiry; RELEASE summary_expiry");
    }
    if (i === 25) {
      assert.ok(job.private_summary.includes(hidden));
      assert.match(job.private_summary, /问13.*答13[\s\S]*问24.*答24/);
    }
    if (i === 49) {
      assert.ok(!job.private_summary.includes(hidden));
      assert.match(job.private_summary, /问48.*答48/);
    }
  }
  assert.ok(!job.system_prompt.includes(hidden));
  await finish("old", job, "答" + i);
}
assert.equal(historySize(), 6);
assert.ok(!JSON.stringify(replies).includes(hidden));
sqlite.prepare("UPDATE jobs SET done=unixepoch()-86400 WHERE private_session=?").run(primary.session_id);
await deliver(1021, 42, 42, "一天后");
const expiredDM = await poll("old");
assert.deepEqual(expiredDM.private_context, []);
assert.equal(expiredDM.private_summary, "");
const daily = { scheduledTime: Date.UTC(2026, 11, 19, 2, 17) };
const regular = { scheduledTime: Date.UTC(2026, 11, 19, 2, 22) };
await worker.scheduled(regular, env);
assert.equal(historySize(), 0);
assert.ok(stored(topic.id).private_box);
sqlite.exec("ROLLBACK TO private_history; RELEASE private_history");
const group = (id, second, thread, extra = {}, chat = -99) => {
  const bot = second ? 200 : 100;
  return request(second ? "/telegram/200" : "/telegram", { update_id: id, message: {
    message_id: id, chat: { id: chat, type: "supergroup" }, from: { id: second ? 78 : 77 },
    is_topic_message: Boolean(thread), message_thread_id: thread,
    reply_to_message: { from: { id: bot }, message_id: 5 }, ...extra,
  } }, { "X-Telegram-Bot-Api-Secret-Token": second ? webhook : "test" });
};
const configure = (m, shared_groups, attachments = true) =>
  admin("save", { ...opts, id: m.id, groups: "-99,-98", shared_groups, attachments });
await request("/api/save", { ...opts, shared_groups: "-98" }, { cookie }, 400);
await configure(service, "-99,-98");
await configure(other, "-99,-98");
assert.deepEqual((await admin("state")).muses.find(m => m.id === service.id).shared_groups, ["-99", "-98"]);
await finish(service.key, reportJob, "general topic");
await group(20, false, 7, { text: "private input for A" });
const a = await poll(service.key);
assert.deepEqual(a.group_context, []);
await request("/v1/event", event(a, "work in progress", 1, "progress"), auth(service.key));
await group(21, true, 7, { text: "before done" });
const before = await poll(other.key);
assert.deepEqual(before.group_context, []);
await finish(other.key, before, "reply B");
const doneA = { ...event(a, "public final", 2), tools: ["tool-private"] };
await request("/v1/event", doneA, auth(service.key));
const encryptedShared = sqlite.prepare("SELECT shared_reply FROM jobs WHERE id=?").get(a.id).shared_reply;
assert.match(encryptedShared, /^enc:v1:v2\./);
assert.ok(!encryptedShared.includes("public final"));
await request("/v1/event", doneA, auth(service.key));
await group(22, true, 7, { text: "bot ignored", from: { id: 100, is_bot: true } });
assert.equal(await poll(other.key), null);
await group(23, true, 7, { text: "what did A say?" });
const b = await poll(other.key);
assert.equal(b.group_context.length, 1);
assert.equal(b.group_context[0].text, "public final");
assert.equal(b.group_context[0].username, "oldbot");
assert.doesNotMatch(JSON.stringify(b.group_context), /private|progress|reply B/);
await finish(other.key, b, "next reply");
for (const [id, thread, chat] of [[24, 8, -99], [25, 7, -98]]) {
  await group(id, true, thread, { text: "isolated" }, chat);
  const job = await poll(other.key);
  assert.deepEqual(job.group_context, []);
  await finish(other.key, job, "another topic");
}
await configure(service, "");
await group(26, true, 7, { text: "source opted out" });
const noSource = await poll(other.key);
assert.deepEqual(noSource.group_context, []);
await finish(other.key, noSource, "noSource");
await configure(service, "-99");
await configure(other, "");
await group(27, true, 7, { text: "recipient opted out" });
const noRecipient = await poll(other.key);
assert.deepEqual(noRecipient.group_context, []);
await finish(other.key, noRecipient, "not shared");
await configure(other, "-99");

const document = { file_id: "telegram-private-id", file_name: "表格.csv", mime_type: "text/csv", file_size: 3 };
await group(30, true, 7, { document, reply_to_message: undefined });
assert.equal(await poll(other.key), null);
await group(31, true, 7, { document });
const fileJob = await poll(other.key);
assert.equal(fileJob.text, "");
assert.equal(fileJob.attachments[0].name, "表格.csv");
assert.equal(fileJob.attachments[0].downloadable, true);
assert.doesNotMatch(JSON.stringify(fileJob), /telegram-private-id|file_id/);
const fileRef = { id: fileJob.id, lease: fileJob.lease };
await request("/v1/file", fileRef, auth(service.key), 409);
await request("/v1/file", fileRef, auth("old"), 403);
await request("/v1/file", { ...fileRef, lease: "stale" }, auth(other.key), 409);
const fileResponse = await worker.fetch(new Request(origin + "/v1/file", {
  method: "POST", headers: auth(other.key), body: JSON.stringify({ ...fileRef, file_id: "ignore-this" }),
}), env, ctx);
assert.equal(fileResponse.status, 200);
assert.equal(fileResponse.headers.has("X-Private"), false);
assert.deepEqual([...new Uint8Array(await fileResponse.arrayBuffer())], [0, 1, 255]);
assert.equal(downloads.length, 1);
assert.match(downloads[0], /file\/bot200:/);

async function upload(key, data, expected = 200, size = 3) {
  const form = new FormData();
  form.set("event", JSON.stringify(data));
  form.set("file", new File([new Uint8Array(size)], "result.bin"));
  const req = new Request(origin + "/v1/event", { method: "POST", headers: auth(key), body: form });
  req.headers.set("Content-Length", String((await req.clone().arrayBuffer()).byteLength));
  const response = await worker.fetch(req, env, ctx);
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}
const docEvent = { ...event(fileJob, "finished"), file_kind: "document", chat_id: 888 };
await upload("old", docEvent, 403);
await upload(service.key, docEvent, 409);
await upload(other.key, { ...docEvent, type: "progress" }, 400);
await upload(other.key, { ...docEvent, file_kind: "video" }, 400);
await upload(other.key, docEvent, 413, 8 * 1024 * 1024 + 1);
await request("/v1/event", docEvent, auth(other.key), 400);
assert.equal(uploads.length, 0);
throttleText = true;
await upload(other.key, docEvent, 429);
await upload(other.key, docEvent);
assert.equal((await upload(other.key, docEvent)).duplicate, true);
assert.equal(uploads.length, 1);
assert.match(uploads[0].url, /bot200:.*\/sendDocument$/);
assert.equal(uploads[0].form.get("document").size, 3);
assert.equal(uploads[0].form.get("chat_id"), "-99");
assert.equal(uploads[0].form.get("message_thread_id"), "7");
assert.equal(JSON.parse(uploads[0].form.get("reply_parameters")).message_id, 31);
await request("/v1/file", fileRef, auth(other.key), 409);
assert.equal(sqlite.prepare("SELECT payload FROM jobs WHERE id=?").get(fileJob.id).payload, null);

await group(32, false, 7, { photo: [{ file_id: "small" }, { file_id: "large", file_size: 22000000 }] });
const photo = await poll(service.key);
assert.equal(photo.attachments[0].downloadable, false);
assert.equal(photo.group_context.at(-1).file_kind, "document");
assert.equal(photo.group_context.some(m => m.text === "not shared"), false);
await request("/v1/file", { id: photo.id, lease: photo.lease }, auth(service.key), 413);
await upload(service.key, { ...event(photo, ""), file_kind: "photo" });
assert.match(uploads.at(-1).url, /sendPhoto$/);
assert.equal(uploads.at(-1).form.get("photo").size, 3);
await configure(service, "-99", false);
await group(33, false, 7, { document });
assert.equal(await poll(service.key), null);
await group(34, false, 7, { document, caption: "caption" });
const caption = await poll(service.key);
assert.equal(caption.text, "caption");
assert.deepEqual(caption.attachments, []);
await finish(service.key, caption, "x".repeat(1501));
await group(35, true, 7, { text: "truncate" });
const contextJob = await poll(other.key);
assert.equal(contextJob.group_context.at(-1).text.length, 1500);
assert.equal(contextJob.group_context.at(-1).truncated, true);
await finish(other.key, contextJob, "done");
for (let i = 0; i < 10; i++) {
  await group(40 + i, false, 9, { text: "prompt" });
  await finish(service.key, await poll(service.key), "reply " + i);
}
await group(50, true, 9, { text: "recent" });
const recent = await poll(other.key);
assert.deepEqual(recent.group_context.map(m => m.text), Array.from({ length: 8 }, (_, i) => "reply " + (i + 2)));
await finish(other.key, recent, "received");
await request("/telegram/200", { update_id: 51, message: { message_id: 51, from: { id: 84 },
  chat: { id: 84, type: "private" }, voice: { file_id: "telegram-private-id" } } },
  { "X-Telegram-Bot-Api-Secret-Token": webhook });
const voice = await poll(other.key);
assert.equal(voice.attachments[0].kind, "voice");
assert.deepEqual(voice.group_context, []);
sqlite.prepare("UPDATE jobs SET until_ts=unixepoch()-1 WHERE id=?").run(voice.id);
await request("/v1/file", { id: voice.id, lease: voice.lease }, auth(other.key), 409);
const again = await poll(other.key);
assert.equal(again.attempt, 2);
await finish(other.key, again, "private reply");
assert.equal(sqlite.prepare("SELECT shared_reply FROM jobs WHERE id=?").get(again.id).shared_reply, null);
await deliver(1051, 84, 84, "刚才发的是什么？", [], true);
const voiceFollow = await poll(other.key);
assert.equal(voiceFollow.private_context[0].user.file_kind, "voice");
assert.equal(voiceFollow.private_context[0].assistant.text, "private reply");
assert.doesNotMatch(JSON.stringify(voiceFollow), /telegram-private-id|file_id/);
await finish(other.key, voiceFollow, "语音");
sqlite.exec("UPDATE jobs SET done=unixepoch()-21601 WHERE shared_reply IS NOT NULL");
await group(36, true, 7, { text: "expired" });
const expired = await poll(other.key);
assert.deepEqual(expired.group_context, []);
await worker.scheduled(regular, env);
assert.equal(sqlite.prepare("SELECT count(*) n FROM jobs WHERE shared_reply IS NOT NULL").get().n, 0);
await finish(other.key, expired, "done");
await admin("scan", { bot_id: 100 });
assert.deepEqual(subscribed, ["message", "my_chat_member"]);
const countBeforeScan = sqlite.prepare("SELECT count(*) n FROM jobs").get().n;
await group(59, false, 1, { text: "/muse_scan@oldbot" }, -1234);
assert.equal(sqlite.prepare("SELECT count(*) n FROM jobs").get().n, countBeforeScan);
assert.ok((await admin("state")).groups.some(g => g.chat_id === -1234));
const options = { chat_id: -99, turns: 3, participants: [service.id, other.id] };
await request("/api/group", options, { cookie }, 400);
for (const bot_id of [100, 200]) await admin("probe", { bot_id, chat_id: -99 });
const directory = await admin("state");
assert.equal(directory.groups.find(g => g.chat_id === -99).title, "讨论小组");
const rights = directory.memberships.filter(b => b.chat_id === -99).sort((a,b) => a.bot_id - b.bot_id);
assert.deepEqual(rights.map(r => [r.can_send,r.can_photo,r.can_document,r.read_all]), [[1,1,1,1],[1,1,0,0]]);
await request("/api/group", { ...options, turns: 7 }, { cookie }, 400);
await admin("group", options);
await admin("save", { ...opts, id: service.id, name: "Muse A" });
assert.ok((await admin("state")).muses.find(m => m.id === service.id).shared_groups.includes("-99"));
await group(60, false, 11, { text: "do not relay this input" });
const root = await poll(service.key);
await finish(service.key, root, "opinion A");
await finish(service.key, root, "opinion A");
const turnB = await poll(other.key);
assert.equal(turnB.trigger, "discussion");
assert.equal(turnB.thread_id, 11);
assert.deepEqual(turnB.discussion, { speaker: "Muse A", turn: 2, total: 3 });
assert.equal(turnB.quoted, "opinion A");
assert.equal(turnB.can_send_file, false);
assert.doesNotMatch(JSON.stringify(turnB), /do not relay/);
assert.match(turnB.session_id, /discussion\/60$/);
await finish(other.key, turnB, "opinion B");
const turnA = await poll(service.key);
assert.equal(turnA.discussion.turn, 3);
assert.equal(turnA.quoted, "opinion B");
await finish(service.key, turnA, "conclusion");
assert.equal(await poll(other.key), null);
await group(61, false, 11, { text: "cancel" });
await finish(service.key, await poll(service.key), "before cancellation");
const cancelled = await poll(other.key);
await admin("group", { ...options, turns: 0, participants: [] });
await request("/v1/event", event(cancelled, "too late"), auth(other.key), 409);
assert.equal((await admin("state")).muses.find(m => m.id === other.id).shared_groups.length, 0);
await admin("group", options);
await admin("save", { ...opts, id: other.id, groups_mode: "list", users: "78" });
await group(62, false, 11, { text: "not on B whitelist" });
await finish(service.key, await poll(service.key), "no follow-up");
assert.equal(await poll(other.key), null);
await admin("save", { ...opts, id: other.id });
await group(63, false, 11, { text: "permission changed" });
await finish(service.key, await poll(service.key), "pending");
await request("/telegram/200", { update_id: 6300, my_chat_member: { chat: { id:-99,type:"supergroup",title:"讨论小组" },
  new_chat_member: { status:"left" } } }, { "X-Telegram-Bot-Api-Secret-Token": webhook });
assert.equal(await poll(other.key), null);
assert.equal((await admin("state")).memberships.find(b => b.chat_id === -99 && b.bot_id === 200).status, "left");
await admin("probe", { bot_id:200, chat_id:-99 });
await request("/api/group", { ...options, full_chat:true, turns:0, participants:[other.id] }, {cookie}, 400);
await admin("group", { ...options, full_chat:true });
const ordinary = (id, text, second = false, from = { id:77, first_name:"User" }, thread = 22) =>
  group(id, second, thread, { text, from, reply_to_message:undefined });
await ordinary(70, "ordinary message");
await ordinary(70, "ordinary message", true);
const storedGroup = sqlite.prepare("SELECT name,username,body FROM group_messages WHERE chat_id=-99 AND message_id=70").get();
assert.equal(storedGroup.name, "");
assert.equal(storedGroup.username, null);
assert.match(storedGroup.body, /^enc:v1:v2\./);
assert.ok(!storedGroup.body.includes("ordinary message"));
const ordinaryA = await poll(service.key);
assert.equal(ordinaryA.trigger, "group");
assert.equal(ordinaryA.can_skip, true);
assert.equal(await poll(other.key), null);
await finish(service.key, ordinaryA, "first speaker");
const responseB = await poll(other.key);
assert.equal(responseB.discussion.turn, 2);
assert.ok(responseB.group_context.some(m => m.source === "human" && m.text === "ordinary message"));
const skip = (m,job) => request("/v1/event", { id:job.id, lease:job.lease, seq:1, type:"skip" }, auth(m.key));
await skip(other,responseB);
assert.equal(await poll(service.key),null);
const size = sent.length;
await ordinary(71,"just reading");
await skip(service, await poll(service.key));
assert.equal(sent.length, size);
await ordinary(72,"bridge bot echo",false,{id:200,is_bot:true});
assert.equal(await poll(service.key),null);
const guest = { id:500, is_bot:true, first_name:"bot" };
await ordinary(73,"outside perspective",false,guest);
const external = await poll(service.key);
assert.equal(external.trigger,"external_bot");
assert.ok(external.group_context.some(m=>m.text==="just reading"));
await finish(service.key,external,"single answer");
await ordinary(74,"more bot input",false,guest);
assert.equal(await poll(service.key),null);
assert.equal(await poll(other.key),null);
await ordinary(75,"new topic",false,undefined,23);
const newTopic = await poll(service.key);
assert.equal(newTopic.group_context.length,0);
await skip(service,newTopic);
await ordinary(76,"back to topic");
const history = await poll(service.key);
assert.ok(history.group_context.some(m=>m.source==="bot" && m.text==="more bot input"));
assert.ok(!history.group_context.some(m=>m.text==="bridge bot echo"));
await skip(service,history);
await admin("group", { ...options, turns:0, full_chat:false });
assert.equal(sqlite.prepare("SELECT count(*) n FROM group_messages").get().n,0);
await ordinary(77,"disabled");
assert.equal(await poll(service.key),null);
const guard = { ...options, full_chat:true, prompt:"只讨论摄影", rules:"清理广告",
  moderator_id:service.id, actions:["delete","mute","ban"] };
for (const patch of [{ rules:" " },{ moderator_id:other.id },{ actions:["promote"] },{full_chat:false},
  { moderator_id:null },{ prompt:"long".repeat(1501) }]) {
  await request("/api/group", { ...guard,...patch }, {cookie}, 400);
}
await admin("group",guard);
const saved = (await admin("state")).groups.find(g=>g.chat_id===-99);
assert.equal(saved.prompt,guard.prompt);
assert.deepEqual(saved.actions,guard.actions);
const act = (j,action="delete")=>({ id:j.id,lease:j.lease,seq:1,type:"moderate",action,reason:"违规广告" });
const manage = (e,status=200)=>request("/v1/event",e,auth(service.key),status);
await ordinary(80,"spam",true);
assert.equal(await poll(other.key),null);
await ordinary(80,"spam");
const flagged = await poll(service.key);
assert.match(flagged.system_prompt,/collect feedback[\s\S]*只讨论摄影[\s\S]*清理广告/);
assert.equal(flagged.group.title,"讨论小组");
assert.equal(flagged.group.status,"administrator");
assert.deepEqual(flagged.group.actions,guard.actions);
await manage({...act(flagged),user_id:78},400);
await manage({...act(flagged),chat_id:-123},400);
await request("/v1/event",act(flagged),auth(other.key),409);
await manage(act(flagged,"unban"),403);
adminRights=false;
await manage(act(flagged),403);
adminRights=true;
targetStatus="administrator";
await manage(act(flagged,"ban"),403);
targetStatus="member";
assert.equal(management.length,0);
assert.equal((await manage(act(flagged))).data.moderation,"success");
assert.equal((await manage(act(flagged))).data.duplicate,true);
assert.deepEqual(management,[["deleteMessage",{chat_id:-99,message_id:80}]]);
await ordinary(80,"spam",true);
assert.equal(await poll(other.key),null);
await ordinary(81,"another");
const muted = await poll(service.key);
assert.ok(!muted.group_context.some(x=>x.text==="spam"));
await manage(act(muted,"mute"));
const [method,args] = management.at(-1);
assert.equal(method,"restrictChatMember");
assert.equal(args.permissions.can_send_messages,false);
assert.ok(Math.abs(args.until_date-Date.now()/1000-3600)<3);
await group(82,false,22,{text:"direct"});
await manage(act(await poll(service.key),"ban"));
assert.deepEqual(management.at(-1),["banChatMember",{chat_id:-99,user_id:77}]);
await ordinary(83,"normal");
await finish(service.key,await poll(service.key),"discussion");
const peer=await poll(other.key);
assert.deepEqual(peer.group.actions,[]);
assert.equal(peer.group.rules,guard.rules);
await request("/v1/event",act(peer),auth(other.key),403);
await skip(other,peer);
await ordinary(84,"outside bot",false,guest);
const outsider=await poll(service.key);
assert.deepEqual(outsider.group.actions,[]);
await manage(act(outsider),403);
await skip(service,outsider);
await ordinary(85,"network error");
failAction=true;
const lost=act(await poll(service.key));
assert.equal((await manage(lost)).data.moderation,"unknown");
await manage(lost);
failAction=false;
assert.equal(management.length,4);
await request("/telegram",{update_id:6301,my_chat_member:{chat:{id:-888,type:"group",title:"普通群"},
  new_chat_member:{status:"administrator",can_restrict_members:true}}},{"X-Telegram-Bot-Api-Secret-Token":"test"});
await admin("save",{...opts,id:service.id,groups:"-99,-888"});
const basic = {...guard,chat_id:-888,turns:0,participants:[service.id],actions:["mute"]};
await request("/api/group",basic,{cookie},400);
await admin("group",{...basic,actions:["delete"],prompt:"普通群提示",rules:"普通群规则"});
await group(88,false,0,{text:"basic",chat:{type:"group",id:-888,title:"普通群"}},-888);
const basicJob=await poll(service.key);
assert.equal(basicJob.group.title,"普通群");
assert.match(basicJob.system_prompt,/普通群提示/);
assert.doesNotMatch(basicJob.system_prompt,/只讨论摄影/);
await manage(act(basicJob,"ban"),403);
await finish(service.key,basicJob,"ok");
const log=await admin("moderation-log",{chat_id:-99});
assert.equal(log.entries.length,4);
assert.equal(log.entries[0].outcome,"unknown");
assert.equal((await admin("moderation-log",{chat_id:-98})).entries.length,0);
await group(86,false,22,{text:"revoked"});
const stale = await poll(service.key);
await admin("group",{...guard,moderator_id:null,actions:[]});
await manage(act(stale),403);
await finish(service.key,stale,"no action");
await deliver(87,79,79,"private");
const privateJob=await poll(service.key);
assert.equal(privateJob.system_prompt,opts.prompt);
await manage(act(privateJob),403);
await finish(service.key,privateJob,"ok");
assert.equal(management.length,4);
// Global authority is opt-in, tied to the authenticated sender and independent of automatic moderation.
assert.equal((await admin("state")).owner_id, null);
await request("/api/owner", { owner_id:"77" }, {}, 401);
await request("/api/owner", { owner_id:"77" }, { cookie, origin:"https://untrusted.invalid" }, 403);
for (const owner_id of [null, 77, "0", "42,77", "-99", "@name", "9007199254740992"]) {
  await request("/api/owner", { owner_id }, {cookie}, 400);
}
const bindOwner = owner_id => admin("owner", { owner_id });
const ownerId = 5678901234;
await bindOwner(String(ownerId));
assert.equal((await admin("state")).owner_id, String(ownerId));
await deliver(900,ownerId,ownerId,"/muse_id");
assert.match(replies.at(-1).text,/5678901234，已绑定/);
const original = { from:{ id:79 }, message_id:300, text:"quoted" };
const direct = (n,text,extra={},second=false) => group(n,second,22,{
  from:{id:ownerId}, date:Math.floor(Date.now()/1000), text, reply_to_message:original, ...extra,
},-777);
await direct(901,"请把他封禁");
await direct(901,"请把他封禁");
assert.deepEqual(management.slice(4),[["banChatMember",{ chat_id:-777,user_id:79 }]]);
assert.equal(replies.at(-1).message_thread_id,22);
const audit=(await admin("moderation-log",{chat_id:-777})).entries[0];
assert.equal(audit.actor_id,ownerId);
assert.equal(audit.target_message_id,300);
assert.equal(audit.user_id,79);
assert.equal(audit.outcome,"success");
await direct(902,"/delete@OldBot");
await direct(902,"/delete@OldBot");
assert.equal(management.length,6);
assert.deepEqual(management.at(-1),["deleteMessage",{chat_id:-777,message_id:300}]);
await direct(903,"/mute 88",{reply_to_message:undefined});
assert.equal(management.at(-1)[0],"restrictChatMember");
assert.equal(management.at(-1)[1].user_id,88);
const countActions=management.length;
for (const [i,extra] of [
  { from:{id:79,first_name:String(ownerId)} }, { from:{id:ownerId,is_bot:true} }, { sender_chat:{id:-777} },
  { forward_origin:{type:"user"} }, { via_bot:{id:500} }, { date:1 }, { reply_to_message:undefined },
  { reply_to_message:{...original,from:{id:ownerId}} }, { reply_to_message:{...original,sender_chat:{id:-777}} },
  { reply_to_message:{...original,chat:{id:-99}} }, { reply_to_message:{...original,from:{id:100,is_bot:true}} },
].entries()) await direct(910+i,"/ban",extra);
await direct(930,"不要封禁他");
await direct(931,"/ban 42");
await direct(932,"/ban@NewBot");
await direct(940,"/delete",{reply_to_message:{message_id:300}});
await direct(941,"/delete",{reply_to_message:undefined});
targetStatus="administrator";
await direct(933,"封禁他");
targetStatus="member";
adminRights=false;
await direct(934,"/ban");
adminRights=true;
assert.equal(management.length,countActions);
await admin("group",guard);
await ordinary(935,"整理讨论",false,{id:ownerId});
const ownerJob=await poll(service.key);
assert.equal(ownerJob.is_owner,true);
assert.match(ownerJob.system_prompt,/全局最高权限/);
assert.deepEqual(ownerJob.group.actions,[]);
await manage(act(ownerJob,"ban"),403);
await finish(service.key,ownerJob,"summary");
const nextSpeaker=await poll(other.key);
assert.equal(nextSpeaker.is_owner,false);
assert.doesNotMatch(nextSpeaker.system_prompt,/全局最高权限/);
await skip(other,nextSpeaker);
await group(936,false,22,{text:"转发",from:{id:ownerId},forward_origin:{type:"user"}});
const forwarded=await poll(service.key);
assert.equal(forwarded.is_owner,false);
assert.deepEqual(forwarded.group.actions,[]);
await finish(service.key,forwarded,"ok");
await skip(other,await poll(other.key));
await deliver(937,ownerId,ownerId,"private owner");
const ownerDM=await poll(service.key);
assert.equal(ownerDM.is_owner,true);
assert.match(ownerDM.session_id,/\/owner\/\d+$/);
await finish(service.key,ownerDM,"ok");
await deliver(938,ownerId,ownerId,"pending");
await bindOwner("");
await bindOwner(String(ownerId));
const revoked=await poll(service.key);
assert.equal(revoked.is_owner,false);
assert.notEqual(revoked.session_id,ownerDM.session_id);
assert.deepEqual(revoked.private_context, []);
await finish(service.key,revoked,"ok");
await bindOwner("");
await direct(939,"/ban");
assert.equal(management.length,countActions);
assert.equal((await admin("state")).owner_id,null);
sqlite.exec("UPDATE moderation_log SET created=unixepoch()-604801");
await worker.scheduled(daily,env);
assert.equal((await admin("moderation-log",{chat_id:-99})).entries.length,0);
// Keys are hash-only: authentication never recreates a reversible copy and
// the removed reveal endpoint stays unavailable after create/rotate.
await request("/v1/check", {}, auth("wrong"), 401);
const activeSignal = await toggle(service, true);
await request("/v1/check", activeSignal, auth(service.key));
await request("/api/key", { id: service.id }, { cookie }, 404);
for (const key of ["", "short", "contains spaces and more", other.key]) {
  await request("/api/rotate", { id: service.id, key }, { cookie }, 400);
}
const customKey = "sample-custom-key-for-test";
assert.equal((await admin("rotate", { id: service.id, key: customKey })).key, customKey);
await request("/api/key", { id: service.id }, { cookie }, 404);
await request("/v1/check", activeSignal, auth(customKey));
await request("/v1/poll", {}, auth(service.key), 401);
const rotated = await admin("rotate", { id: service.id });
assert.ok(rotated.key && rotated.key !== customKey);
await request("/api/key", { id: service.id }, { cookie }, 404);
await request("/v1/check", activeSignal, auth(customKey), 401);
await request("/v1/check", activeSignal, auth(rotated.key));
assert.equal(await poll("old"), null);
console.log("OK: migrations, routing, private history, isolation, attachments, discovery, permissions, full chat, skip, discussion, group prompts, moderation, global owner commands, revocation and cleanup");
