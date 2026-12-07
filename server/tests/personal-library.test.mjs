import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { launch } from "./support.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

const database = process.env.ATLAS_TEST_PERSONAL_DATABASE_URL;
const endpoint = process.env.ATLAS_TEST_S3_ENDPOINT;

test("private imports generate, retry and commit only for their owner in PostgreSQL", {
  skip: !database || !endpoint,
}, async (t) => {
  const image = await readFile(join(root, "public/atlas/img/desk.webp"));
  const audio = await readFile(join(root, "public/atlas/audio/uk/desk.mp3"));
  const fetchHttp = globalThis.fetch;
  let imageRequests = 0;
  let voiceRequests = 0;
  const fixture = {
    uk: "/test/",
    us: "/test/",
    senses: [{ pos: "n.", zh: "测试词", en: "A sample word" }],
    ex: [
      { en: "This is an example.", zh: "这是一个例子。" },
      { en: "This is another example.", zh: "这是另一个例子。" },
    ],
    cefr: "A2",
    topic: "education",
    scene: "A desk in a school",
    tip: "一条用法提示",
  };
  const provider = createServer(async (req, res) => {
    const reply = (body, type = "application/json", status = 200) => {
      res.writeHead(status, { "Content-Type": type }).end(body);
    };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.endsWith("/images/generations")) {
      if (++imageRequests === 1) return reply("", "text/plain", 503);
      return reply(JSON.stringify({ data: [{ b64_json: image.toString("base64") }] }));
    }
    if (req.url.includes("/text-to-speech/")) {
      voiceRequests++;
      return reply(audio, "audio/mpeg");
    }
    const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.match(request.messages[1].content, /specimenword/);
    const content = JSON.parse(request.messages[1].content).primarySense
      ? { ex: fixture.ex }
      : { entries: [fixture] };
    reply(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const providerOrigin = `http://127.0.0.1:${provider.address().port}`;
  const service = await launch(t, {
    ATLAS_DATABASE_URL: database,
    ATLAS_PERSONAL_ONLY: "true",
    ATLAS_S3_ENDPOINT: endpoint,
    ATLAS_S3_BUCKET: "word-atlas-" + randomUUID(),
    ATLAS_S3_ACCESS_KEY: process.env.ATLAS_TEST_S3_ACCESS_KEY || "wa-test-access",
    ATLAS_S3_SECRET_KEY: process.env.ATLAS_TEST_S3_SECRET_KEY || "wa-test-secret",
    SUB2_BASE_URL: providerOrigin + "/v1",
    SUB2_API_KEY: "fixture",
    ELEVENLABS_API_KEY: "fixture",
    ATLAS_VOICE_URL: providerOrigin + "/v1",
  });
  const { origin } = service;
  async function api(path, { cookie, method = "GET", body, ...rest } = {}) {
    return fetchHttp(origin + "/words/api/library" + path, {
      method,
      body: JSON.stringify(body),
      ...rest,
      headers: {
        "content-type": "application/json",
        ...(cookie && { cookie }),
        ...rest.headers,
      },
    });
  }
  async function auth(name, path = "/register") {
    const result = await api(path, {
      method: "POST",
      body: { name, password: "sample-8" },
    });
    assert.equal(result.status, 200);
    assert.match(result.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    return result.headers.get("set-cookie").split(";")[0];
  }
  const shortPassword = await api("/register", {
    method: "POST",
    body: { name: "abc", password: "sample7" },
  });
  assert.equal(shortPassword.status, 400);
  assert.match((await shortPassword.json()).error, /8–128/);
  await auth("abc");

  async function request(path, cookie, body, method = "POST") {
    const result = await api(path, { cookie, method, body });
    const data = await result.json();
    assert.ok(result.ok, data.error);
    return data;
  }
  async function loadDraft(cookie, condition) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { drafts } = await (await api("/drafts", { cookie })).json();
      const draft = drafts.find(({ entry }) => entry.w === "specimenword");
      if (draft && condition(draft)) return draft;
      await wait(20);
    }
    assert.fail("generation did not finish");
  }
  const alice = await auth("alice1");
  const bob = await auth("bobby1");
  await t.test(
    "profiles and avatar images are scoped to the active account",
    async () => {
      // A valid WebP with a large optional chunk simulates an original over the old 2 MB limit.
      const extra = Buffer.alloc(8 + 3 * 1024 * 1024);
      extra.write("JUNK");
      extra.writeUInt32LE(extra.length - 8, 4);
      const original = Buffer.concat([image, extra]);
      original.writeUInt32LE(original.length - 8, 4);
      const { user } = await (await api("/session", { cookie: alice })).json();
      const form = new FormData();
      form.set("owner", user.id);
      form.set("nickname", "词汇探索者");
      form.set("bio", "在学习英语。");
      form.set(
        "avatar",
        new Blob([original], { type: "image/webp" }),
        "avatar.webp",
      );
      const sendProfile = (cookie) =>
        fetchHttp(origin + "/words/api/library/profile", {
          method: "POST",
          headers: { cookie },
          body: form,
        });
      assert.equal((await sendProfile(bob)).status, 409);
      const response = await sendProfile(alice);
      assert.equal(response.status, 200);
      const { user: saved } = await response.json();
      assert.equal(saved.nickname, "词汇探索者");
      assert.equal(saved.bio, "在学习英语。");
      assert.equal(saved.name, "alice1");

      const asset = (cookie) =>
        fetchHttp(origin + saved.avatar, { headers: cookie ? { cookie } : {} });
      const own = await asset(alice);
      assert.equal(own.headers.get("content-type"), "image/webp");
      const compressed = Buffer.from(await own.arrayBuffer());
      assert.equal(compressed.toString("ascii", 8, 12), "WEBP");
      assert.ok(compressed.length < original.length / 4);
      assert.equal((await asset(bob)).status, 404);
      assert.equal((await asset()).status, 401);
      form.set("avatar", new Blob([original.subarray(0, 32)], { type: "image/webp" }), "broken.webp");
      assert.equal((await sendProfile(alice)).status, 400);
      const newSession = await auth("alice1", "/login");
      assert.deepEqual(
        (await (await api("/session", { cookie: newSession })).json()).user,
        saved,
      );

      form.delete("avatar");
      form.set("removeAvatar", "true");
      const removed = await sendProfile(alice);
      assert.equal((await removed.json()).user.avatar, null);
      assert.equal((await asset(alice)).status, 404);
    },
  );
  assert.equal((await api("/drafts")).status, 401);
  assert.equal(
    (
      await api("/import", {
        cookie: alice,
        method: "POST",
        headers: { origin: "https://elsewhere.test" },
        body: { rows: [{ word: "desk" }] },
      })
    ).status,
    403,
  );
  assert.deepEqual(
    await request("/import", alice, {
      rows: [
        { word: "desk" },
        { word: "specimenword", cefr: "B2", topic: "work", hint: "测试义项" },
      ],
      generate: ["text", "img", "uk", "us", "ex", "ex2"],
    }),
    { created: 2, skipped: 0 },
  );
  assert.deepEqual(
    await request("/import", alice, { rows: [{ word: "specimenword" }] }),
    { created: 0, skipped: 1 },
  );

  let draft = await loadDraft(
    alice,
    ({ tasks }) => tasks.ex2?.state === "ready",
  );
  assert.equal(draft.tasks.img.state, "failed");
  assert.equal(draft.entry.cefr, "B2");
  assert.equal(draft.entry.topic, "work");
  assert.equal(draft.entry.tip, fixture.tip);
  assert.equal(voiceRequests >= 4, true);
  assert.equal(
    (
      await api(`/drafts/${draft.id}/generate`, {
        cookie: bob,
        method: "POST",
        body: { revision: draft.revision, kinds: ["img"] },
      })
    ).status,
    404,
  );
  await request(`/drafts/${draft.id}/generate`, alice, {
    revision: draft.revision,
    kinds: ["img"],
  });
  draft = await loadDraft(alice, ({ tasks }) => tasks.img?.state === "ready");
  assert.equal(
    (
      await fetchHttp(origin + draft.entry.media.img, {
        headers: { cookie: bob },
      })
    ).status,
    404,
  );
  const recording = await fetchHttp(origin + draft.entry.media.uk, {
    headers: { cookie: alice, range: "bytes=0-9" },
  });
  assert.equal(recording.status, 206);
  assert.equal(recording.headers.get("cache-control"), "private, no-store");
  assert.equal(recording.headers.get("vary"), "*");
  assert.deepEqual(
    Buffer.from(await recording.arrayBuffer()),
    audio.subarray(0, 10),
  );
  await request(`/drafts/${draft.id}/generate`, alice, {
    revision: draft.revision,
    kinds: ["examples"],
  });
  draft = await loadDraft(
    alice,
    ({ tasks }) => tasks.examples?.state === "ready",
  );
  assert.equal(draft.entry.tip, fixture.tip);
  assert.ok(draft.entry.media.ex);
  const draftId = draft.id;
  const entry = {
    ...draft.entry,
    ex: [{ ...draft.entry.ex[0], en: "A revised example." }, draft.entry.ex[1]],
  };
  const oldRevision = draft.revision;
  draft = await request(
    `/drafts/${draftId}`,
    alice,
    { revision: oldRevision, entry, hint: draft.hint },
    "PATCH",
  );
  assert.equal(draft.entry.media.ex, undefined);
  assert.ok(draft.entry.media.ex2);
  assert.equal(
    (
      await api("/confirm", {
        cookie: alice,
        method: "POST",
        body: { drafts: [{ id: draftId, revision: oldRevision }] },
      })
    ).status,
    409,
  );
  const {
    ids: [savedId],
  } = await request("/confirm", alice, {
    drafts: [{ id: draftId, revision: draft.revision }],
  });
  const {
    entries: [saved],
  } = await (await api("/saved", { cookie: alice })).json();
  assert.equal(saved.id, savedId);
  assert.ok(saved.entry.media.img.includes(savedId));
  assert.equal(
    (
      await fetchHttp(origin + saved.entry.media.img, {
        headers: { cookie: alice },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetchHttp(origin + saved.entry.media.img, {
        headers: { cookie: bob },
      })
    ).status,
    404,
  );
  assert.equal((await fetchHttp(origin + saved.entry.media.img)).status, 401);
  assert.deepEqual(
    (await (await api("/saved", { cookie: bob })).json()).entries,
    [],
  );
  const { id: editId } = await request(`/saved/${savedId}/edit`, alice);
  const edit = await loadDraft(alice, ({ id }) => id === editId);
  assert.ok(edit.entry.media.uk.includes(savedId));
  assert.deepEqual(
    (
      await request("/confirm", alice, {
        drafts: [{ id: editId, revision: edit.revision }],
      })
    ).ids,
    [savedId],
  );
  const secondDevice = await auth("alice1", "/login");
  assert.equal(
    (await (await api("/saved", { cookie: secondDevice })).json()).entries[0]
      .id,
    savedId,
  );
});
