import assert from "node:assert/strict";
import worker from "../src/index.js";
import { database } from "./database.mjs";

const { DB, sqlite } = database();
const env = { DB, ADMIN_PASSWORD: crypto.randomUUID(), BRIDGE_KEY: crypto.randomUUID() };
const origin = "https://relay.example.org";
let cookie = "";
async function api(path, body) {
  const request = new Request(origin + "/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(request, env, {});
  assert.equal(res.status, 200, path);
  if (path === "login") cookie = res.headers.get("Set-Cookie").split(";")[0];
  return res.json();
}

await api("login", { password: env.ADMIN_PASSWORD });
const empty = await api("state");
assert.equal(empty.owner_id, null);
for (const field of ["channels", "muses", "groups"]) assert.deepEqual(empty[field], []);

const calls = [];
globalThis.fetch = async (url, init) => {
  const method = url.split("/").pop();
  calls.push([method, JSON.parse(init.body)]);
  return Response.json({ ok: true, result: method === "getMe" ? { id: 123, username: "demo_bot" } : true });
};
const token = "123:" + crypto.randomUUID();
await api("connect", { token });
assert.deepEqual(calls.map(([method]) => method), ["getMe", "setWebhook"]);
assert.equal(calls[1][1].url, origin + "/telegram/123");
assert.notEqual(sqlite.prepare("SELECT token_box FROM channels").get().token_box, token);
const muse = await api("save", {
  name: "Demo", bot_id: 123, dm: "list", users: "42", groups_mode: "off", enabled: true, priority: 50,
});
const state = await api("state");
assert.equal(state.muses[0].id, muse.id);
assert.ok(muse.key);
assert.equal(sqlite.prepare("SELECT count(*) n FROM pragma_table_info('muses') WHERE name='key_box'").get().n, 0);
assert.ok(!JSON.stringify(sqlite.prepare("SELECT * FROM muses WHERE id=?").get(muse.id)).includes(muse.key));
assert.ok(!JSON.stringify(state).includes(muse.key));
await worker.scheduled({ scheduledTime: Date.UTC(2026, 0, 1, 2, 17) }, env);
console.log("Fresh install passed: empty database, login, mock webhook, first Muse and cleanup.");
