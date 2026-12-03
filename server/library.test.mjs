import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { createLibrary } from "./library.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("private imports generate, retry and commit only for their owner", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "atlas-library-test-"));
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
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.host === "model.test") {
      if (url.pathname.endsWith("/images/generations")) {
        if (++imageRequests === 1) return new Response(null, { status: 503 });
        return Response.json({
          data: [{ b64_json: image.toString("base64") }],
        });
      }
      const request = JSON.parse(init.body);
      assert.match(request.messages[1].content, /specimenword/);
      const content = JSON.parse(request.messages[1].content).primarySense
        ? { ex: fixture.ex }
        : { entries: [fixture] };
      return Response.json({
        choices: [{ message: { content: JSON.stringify(content) } }],
      });
    }
    if (url.host === "api.elevenlabs.io") {
      voiceRequests++;
      return new Response(audio);
    }
    return fetchHttp(input, init);
  });
  const env = {
    ATLAS_DB: join(folder, "atlas.sqlite"),
    SUB2_BASE_URL: "https://model.test/v1",
    SUB2_API_KEY: "fixture",
    ELEVENLABS_API_KEY: "fixture",
  };
  const app = createLibrary({ root, base: "/words/", env });
  app.start();
  const server = createServer((req, res) =>
    app.middleware(req, res, () => res.writeHead(404).end()),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    app.stop();
    server.close();
    await once(server, "close");
    await rm(folder, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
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
      body: { name, password: "sample" },
    });
    assert.equal(result.status, 200);
    assert.match(result.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    return result.headers.get("set-cookie").split(";")[0];
  }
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
      const { user } = await (await api("/session", { cookie: alice })).json();
      const form = new FormData();
      form.set("owner", user.id);
      form.set("nickname", "词汇探索者");
      form.set("bio", "在学习英语。");
      form.set(
        "avatar",
        new Blob([image], { type: "image/webp" }),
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
      assert.deepEqual(Buffer.from(await own.arrayBuffer()), image);
      assert.equal((await asset(bob)).status, 404);
      assert.equal((await asset()).status, 401);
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
