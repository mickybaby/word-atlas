import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { launch } from "./support.mjs";

const database = process.env.ATLAS_TEST_CATALOG_DATABASE_URL;
const endpoint = process.env.ATLAS_TEST_S3_ENDPOINT;

test("managed catalog edits and publishes entries and serves RustFS media", {
  skip: !database || !endpoint,
}, async (t) => {
  const image = await readFile(new URL("../../public/atlas/img/desk.webp", import.meta.url));
  const audio = await readFile(new URL("../../public/atlas/audio/uk/desk.mp3", import.meta.url));
  let imageCalls = 0;
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/images/generations")) {
      if (imageCalls++ === 0) { res.writeHead(503).end(); return; }
      res.end(JSON.stringify({ data: [{ b64_json: image.toString("base64") }] }));
    } else {
      const { topics } = JSON.parse(input.messages[1].content);
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ topic: topics[0].id }) } }] }));
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));

  const env = {
    ATLAS_DATABASE_URL: database,
    ATLAS_INITIAL_ADMIN_PASSWORD: "isolated-bootstrap-password",
    ATLAS_S3_ENDPOINT: endpoint,
    ATLAS_S3_BUCKET: "word-atlas-" + randomUUID(),
    ATLAS_S3_ACCESS_KEY: process.env.ATLAS_TEST_S3_ACCESS_KEY || "wa-test-access",
    ATLAS_S3_SECRET_KEY: process.env.ATLAS_TEST_S3_SECRET_KEY || "wa-test-secret",
    SUB2_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    SUB2_API_KEY: "fixture",
  };
  const service = await launch(t, env);
  let cookie;
  const api = (path, method = "GET", body, headers = {}) => service("/words/api/library" + path, {
    method,
    body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  });
  async function json(path, method = "GET", body, status = 200) {
    const result = await api(path, method, body);
    assert.equal(result.status, status, await result.clone().text());
    return result.json();
  }
  const login = await api("/login", "POST", { name: "admin", password: env.ATLAS_INITIAL_ADMIN_PASSWORD });
  assert.equal(login.status, 200, await login.clone().text());
  cookie = login.headers.get("set-cookie").split(";")[0];
  const change = await api("/password", "POST", { password: "new-isolated-password" });
  assert.equal(change.status, 200, await change.clone().text());
  cookie = change.headers.get("set-cookie").split(";")[0];
  const a = await json("/admin/topics","POST",{name:"Contract topic",position:450},201);
  const b = await json("/admin/topics","POST",{name:"Next topic"},201);
  await json("/admin/topics/" + a.id, "PATCH", { name:"Edited topic",position:451,enabled:true });
  const recommendation = await json("/admin/recommend","POST",{word:"fixture term"});
  assert.ok(recommendation.topic);
  const created = await json("/admin/entries","POST", { entry: {
    w:"synthetic sample term", cefr:"B1", topic:a.id, senses:[{pos:"n.",zh:"测试词"}],
    ex:[{en:"A synthetic sample term.",zh:"一个测试词。"}],
  } },201);
  const entryPath = "/admin/entries/" + created.id;
  const edited = await json(entryPath, "PATCH", { revision:created.revision,entry:created.entry,hint:"hint" });
  assert.equal((await api(entryPath, "PATCH", { revision:created.revision,entry:created.entry })).status,409);
  const uploaded = await api(entryPath + "/uk", "PUT", audio, { "x-atlas-revision": String(edited.revision) });
  assert.equal(uploaded.status,200,await uploaded.clone().text());
  const upload = await uploaded.json();
  assert.deepEqual(await json(entryPath + "/generate", "POST", { revision:upload.revision,kinds:["img"] }), {queued:true});
  async function waitFor(state) {
    for(let attempt=0;attempt<60;attempt++) {
      const jobs = (await json("/admin/jobs?q=synthetic+sample+term")).jobs;
      const job = jobs.find(job => job.state === state);
      if (job) return job;
      await delay(180);
    }
    assert.fail("public generation job did not reach " + state);
  }
  const failed = await waitFor("failed");
  await json("/admin/jobs/" + failed.id + "/retry","POST");
  await waitFor("ready");
  const generated = await json(entryPath);
  const published = await json(entryPath + "/publish", "POST", { revision:generated.revision });
  assert.equal(published.stage,"published");
  const index = await json("/catalog/index");
  assert.ok(index.words.find(word=>word[0]===created.id));
  const publicEntry = await json("/catalog/entry/"+created.id);
  assert.equal(publicEntry.m, 3);
  const downloaded = await service(publicEntry.media.img, { headers:{cookie,range:"bytes=0-7"} });
  assert.equal(downloaded.status,206);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),image.subarray(0,8));
  const invalidRange = await service(publicEntry.media.img,{headers:{cookie,range:"bytes=99999999-"}});
  assert.equal(invalidRange.status,416);
  assert.equal(await invalidRange.text(),"");
  const moved = await json("/admin/topics/" + a.id + "/migrate","POST",{target:b.id});
  assert.equal(moved.migrated,1);
  const current = await json(entryPath);
  assert.equal(current.entry.topic,b.id);
  assert.deepEqual(await json("/admin/entries/batch","POST",{action:"withdraw",items:[{id:created.id,revision:current.revision}]}),{updated:1});
  assert.equal((await json("/admin/entries?stage=withdrawn&q=synthetic")).total,1);

  const csv = "单词,难度,主题,提示\nunique sample,B2,Next topic,提示\nunique sample,B1,Next topic,\n123!!,A1,,\n";
  const preview = await json("/admin/imports/preview","POST",{csv});
  assert.deepEqual(preview.rows.map(row=>row.status),["new","duplicate","invalid"]);
  const imported = await json("/admin/imports","POST",{csv,filename:"fixture.csv"},201);
  assert.equal(imported.created,1);
  assert.equal((await json("/admin/imports/" + imported.id)).result.length,3);
  assert.ok((await json("/admin/imports")).imports.some(row=>row.id===imported.id && row.created===1));
});
