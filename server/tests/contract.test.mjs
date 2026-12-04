import assert from "node:assert/strict";
import { test } from "node:test";
import { launch } from "./support.mjs";

function request(api, path, { cookie, body, method = "GET", headers = {} } = {}) {
  return api("/words/api/library" + path, {
    method,
    ...(body instanceof FormData ? { body } : body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  });
}

test("Rust preserves managed sessions and study synchronization in PostgreSQL", {
  skip: !process.env.ATLAS_TEST_DATABASE_URL,
}, async (t) => {
  const api = await launch(t, {
    ATLAS_DATABASE_URL: process.env.ATLAS_TEST_DATABASE_URL,
    ATLAS_INITIAL_ADMIN_PASSWORD: "bootstrap-fixture",
  });
  const forged = encodeURIComponent(JSON.stringify({ id: "made-up", role: "admin", name: "existing" }));
  assert.equal((await request(api, "/drafts", { headers: { "x-atlas-account": forged } })).status, 401);
  const rejected = await request(api, "/login", {
    method: "POST", body: { name: "admin", password: "bootstrap-fixture" },
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(rejected.status, 403);
  const status = await request(api, "/session");
  assert.equal(status.status, 200, await status.clone().text());
  assert.equal((await status.json()).managed, true);
  assert.equal(status.headers.get("cache-control"), "private, no-store");
  assert.equal(status.headers.get("vary"), "*");
  assert.equal((await api("/words/atlas/index.json")).status, 404);
  assert.match(await (await api("/words/sw.js")).text(), /^self\.ATLAS_MANAGED = true;/);
  const embed = await request(api, "/catalog/media/desk/img", { headers: {
    "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors",
  } });
  assert.equal(embed.status, 403);
  assert.equal(embed.headers.get("cross-origin-resource-policy"), "same-origin");


  const login = await request(api, "/login", { method: "POST", body: { name: "admin", password: "bootstrap-fixture" } });
  assert.equal(login.status, 200, await login.clone().text());
  const { user } = await login.json();
  assert.equal(user.mustChangePassword, true);
  const first = login.headers.get("set-cookie").split(";")[0];
  const prefs = "/preferences?owner=" + user.id;
  assert.equal((await request(api, prefs, { cookie: first })).status, 403);
  const tooShort = await request(api, "/password", { method: "POST", cookie: first, body: { password: "sample7" } });
  assert.equal(tooShort.status, 400);
  assert.match((await tooShort.json()).error, /8–128/);
  const changed = await request(api, "/password", { method: "POST", cookie: first, body: { password: "rotated-password" } });
  assert.equal(changed.status, 200, await changed.clone().text());
  const cookie = changed.headers.get("set-cookie").split(";")[0];
  assert.equal((await request(api, prefs, { cookie: first })).status, 401);

  const save = await request(api, prefs, { method: "PATCH", cookie, body: { dailyNew: 8, theme: "dark" } });
  assert.equal(save.status, 200, await save.clone().text());
  assert.deepEqual(await save.json(), { preferences: { dailyNew: 8, theme: "dark" } });
  assert.equal((await request(api, prefs, { method: "PATCH", cookie, body: { theme: "unknown" } })).status, 400);

  const dataset = "account-" + user.id;
  const path = `/progress?owner=${user.id}&dataset=${dataset}`;
  const payload = {
    mutationId: "61843c61-ea2f-435b-9a3c-53b0a2df18a6",
    revision: 0,
    progress: { version: 2, datasetId: dataset, cards: {}, days: {}, bookmarks: [], mistakes: [], typing: [], session: null },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await request(api, path, { method: "PUT", cookie, body: payload });
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal((await result.json()).revision, 1);
  }
  const conflicting = await request(api, path, { method: "PUT", cookie, body: { ...payload, mutationId: "1" + payload.mutationId.slice(1) } });
  assert.equal(conflicting.status, 409);
  const setMode = await request(api, "/admin/registration", { method: "PATCH", cookie, body: { mode: "invite" } });
  assert.equal(setMode.status, 200, await setMode.clone().text());
  const addInvite = await request(api, "/admin/invites", { method: "POST", cookie, body: {
    note: "contract test", maxUses: 1, expiresAt: new Date(Date.now() + 3600000).toISOString(),
  } });
  assert.equal(addInvite.status, 201, await addInvite.clone().text());
  const invite = await addInvite.json();
  const invites = await request(api, "/admin/invites?status=active", { cookie });
  assert.equal(invites.status, 200, await invites.clone().text());
  assert.equal((await invites.json()).invites[0].code, invite.code);
  const registration = { name: "member-test", password: "valid-password", invite: invite.code.toLowerCase() };
  const register = await request(api, "/register", { method: "POST", body: registration });
  assert.equal(register.status, 200, await register.clone().text());
  const memberCookie = register.headers.get("set-cookie").split(";")[0];
  const member = (await register.json()).user;
  const exhausted = await request(api, "/register", { method: "POST", body: { ...registration, name: "other-user" } });
  assert.equal(exhausted.status, 400);
  const uses = await request(api, `/admin/invites/${invite.id}/uses`, { cookie });
  assert.equal(uses.status, 200, await uses.clone().text());
  assert.equal((await uses.json()).total, 1);
  const users = await request(api, "/admin/users?q=member-test", { cookie });
  assert.equal(users.status, 200, await users.clone().text());
  assert.equal((await users.json()).users[0].id, member.id);
  const update = await request(api, `/admin/users/${member.id}`, { method: "PATCH", cookie, body: { role: "member", enabled: true } });
  assert.equal(update.status, 200, await update.clone().text());
  assert.equal((await request(api, "/drafts", { cookie: memberCookie })).status, 401);
  const topics = await request(api, "/admin/topics", { cookie });
  assert.equal(topics.status, 200, await topics.clone().text());
  const logout = await request(api, "/logout", { method: "POST", cookie });
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await request(api, prefs, { cookie })).status, 401);
});
