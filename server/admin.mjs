import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import {
  cleanEntry,
  createProviders,
  exampleText,
  mediaBits,
  mediaKinds,
  mediaType,
  trimmed,
} from "./content.mjs";

const entries = "word_atlas.entries";
const topics = "word_atlas.topics";
const imports = "word_atlas.imports";
const jobs = "word_atlas.jobs";
const lock = 851842;
const wordPattern = /^[A-Za-z][A-Za-z0-9 .'’\-]{0,79}$/;
const states = ["published", "draft", "withdrawn"];
const stages = ["text", "examples", ...mediaKinds];
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const label = (entry) =>
  [entry.senses[0]?.pos, entry.senses[0]?.zh].filter(Boolean).join(" ");
const contentKey = (entry, kind) =>
  kind === "img"
    ? JSON.stringify([entry.w, entry.senses[0]?.zh, entry.senses[0]?.en])
    : ["uk", "us"].includes(kind)
      ? JSON.stringify([entry.w, entry[kind]])
      : exampleText(entry, kind);

export function createAdmin({
  root,
  base,
  env,
  production,
  storage,
  catalog,
  json,
  body,
}) {
  if (!storage) return null;
  const { pool } = storage;
  const dir = join(root, production ? "dist" : "public", "atlas");
  const prefix = `${base}api/library`;
  const bundled = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
  const bundledOrder = new Map(bundled.words.map(([id], order) => [id, order]));
  const levels = bundled.cefr;
  const isAdmin = (user) => user?.role === "admin";
  let initialization;
  let running = false;
  let stopped = false;
  let timer;

  async function seed(client) {
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS word_atlas;
      CREATE TABLE IF NOT EXISTS word_atlas.settings (key text PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS ${topics} (
        id text PRIMARY KEY, name text NOT NULL UNIQUE, position integer NOT NULL, enabled boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS ${entries} (
        id text PRIMARY KEY, word_key text NOT NULL UNIQUE, entry jsonb NOT NULL,
        topic text NOT NULL REFERENCES ${topics}(id), stage text NOT NULL CHECK (stage IN ('draft','published','withdrawn')),
        assets jsonb NOT NULL DEFAULT '{}', revision integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS atlas_entries_stage_topic ON ${entries}(stage, topic);
      CREATE TABLE IF NOT EXISTS ${imports} (
        id text PRIMARY KEY, filename text NOT NULL, author text NOT NULL, result jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${jobs} (
        id text PRIMARY KEY, entry_id text NOT NULL REFERENCES ${entries}(id), kind text NOT NULL,
        state text NOT NULL DEFAULT 'queued', error text, started_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
      );
      CREATE UNIQUE INDEX IF NOT EXISTS atlas_active_job ON ${jobs}(entry_id, kind)
        WHERE state IN ('queued', 'running');
    `);
    if (
      (
        await client.query(
          "SELECT 1 FROM word_atlas.settings WHERE key='seed-v1'",
        )
      ).rowCount
    )
      return;
    await client.query(
      `INSERT INTO ${topics} (id,name,position) SELECT * FROM jsonb_to_recordset($1)
      AS t(id text,name text,position integer) ON CONFLICT DO NOTHING`,
      [
        JSON.stringify(
          bundled.topics.map(([id, name], index) => ({
            id,
            name,
            position: (index + 1) * 10,
          })),
        ),
      ],
    );
    const seen = new Set();
    for (let i = 0; i < Math.ceil(bundled.words.length / bundled.chunk); i++) {
      const chunk = JSON.parse(
        readFileSync(join(dir, "entries", `${i}.json`), "utf8"),
      );
      const payload = chunk.map((entry) => {
        const key = catalog.key(entry.w);
        const word_key = seen.has(key) ? key + ":" + entry.id : key;
        seen.add(key);
        const assets = Object.fromEntries(
          mediaKinds
            .filter((kind) => entry.m & mediaBits[kind])
            .map((kind) => [kind, { bundled: entry.id }]),
        );
        return { id: entry.id, word_key, topic: entry.topic, entry, assets };
      });
      await client.query(
        `INSERT INTO ${entries} (id,word_key,entry,topic,stage,assets)
        SELECT id,word_key,entry,topic,'published',assets FROM jsonb_to_recordset($1)
        AS e(id text,word_key text,entry jsonb,topic text,assets jsonb) ON CONFLICT DO NOTHING`,
        [JSON.stringify(payload)],
      );
    }
    await client.query("INSERT INTO word_atlas.settings VALUES ('seed-v1')");
  }
  function ready() {
    return (initialization ??= storage
      .transaction(seed, lock)
      .catch((error) => {
        initialization = undefined;
        throw error;
      }));
  }
  const transact = (fn) => storage.transaction(fn, lock);
  const allTopics = async (db = pool) =>
    (
      await db.query(`SELECT t.*,
    count(e.id) FILTER (WHERE e.stage='published')::int AS published,
    count(e.id) FILTER (WHERE e.stage='draft')::int AS drafts
    FROM ${topics} t LEFT JOIN ${entries} e ON e.topic=t.id GROUP BY t.id ORDER BY t.position,t.name`)
    ).rows;
  const get = async (id, db = pool) =>
    (await db.query(`SELECT * FROM ${entries} WHERE id=$1`, [id])).rows[0];
  const url = (id, kind, asset, thumb = false) =>
    asset?.key
      ? `${prefix}/catalog/media/${encodeURIComponent(id)}/${kind}?v=${encodeURIComponent(asset.key.split("/").slice(-2).join("-"))}${kind === "img" && thumb && asset.thumb ? "&size=thumb" : ""}`
      : null;
  function output(row) {
    const media = Object.fromEntries(
      mediaKinds.flatMap((kind) =>
        row.assets[kind]?.key
          ? [[kind, url(row.id, kind, row.assets[kind])]]
          : [],
      ),
    );
    const m = Object.keys(media).reduce(
      (bits, kind) => bits | mediaBits[kind],
      0,
    );
    return {
      id: row.id,
      stage: row.stage,
      revision: row.revision,
      updatedAt: row.updated_at,
      entry: { ...row.entry, topic: row.topic, m, media },
    };
  }
  function requireEntry(row, revision) {
    if (!row) fail(404, "找不到词条。");
    if (revision !== undefined && row.revision !== revision)
      fail(409, "词条已更新，请刷新后重试。");
  }
  const config = (rows, current) => ({
    levels,
    topics: rows.filter((t) => t.enabled || t.id === current).map((t) => t.id),
  });
  function normalizeEntry(input, id, current, rows) {
    const word = trimmed(input?.w, 81);
    if (!wordPattern.test(word))
      fail(400, "请输入有效的英文单词或短语，最多 80 个字符。");
    if (!levels.includes(input.cefr)) fail(400, "请选择 A1–C2 难度。");
    if (!config(rows, current).topics.includes(input.topic))
      fail(400, "请选择已启用的主题。");
    return cleanEntry(input, id, word, config(rows, current));
  }
  function publishable(entry) {
    if (
      !entry.senses.length ||
      entry.ex.some((ex) => !!ex.en !== !!ex.zh) ||
      (entry.ex[1]?.en && !entry.ex[0]?.en)
    )
      fail(400, "发布前请填写释义，并为使用的例句填写英文和译文。");
  }
  const retain = (row, entry) =>
    Object.fromEntries(
      Object.entries(row.assets).filter(
        ([kind]) => contentKey(row.entry, kind) === contentKey(entry, kind),
      ),
    );
  const activeJobs = async (db, id) =>
    (
      await db.query(
        `SELECT 1 FROM ${jobs}
    WHERE entry_id=$1 AND state IN ('queued','running') LIMIT 1`,
        [id],
      )
    ).rowCount;
  const update = async (db, id, entry, assets, stage) =>
    output(
      (
        await db.query(
          `UPDATE ${entries}
    SET entry=$2, word_key=CASE WHEN entry->>'w'=$3 THEN word_key ELSE $6 END, topic=$4,
    assets=$5, stage=COALESCE($7,stage), revision=revision+1, updated_at=now() WHERE id=$1 RETURNING *`,
          [
            id,
            entry,
            entry.w,
            entry.topic,
            assets,
            catalog.key(entry.w),
            stage ?? null,
          ],
        )
      ).rows[0],
    );

  async function importRows(db, input) {
    if (typeof input.csv !== "string" || !input.csv.trim())
      fail(400, "请上传 CSV 文件。");
    let parsed;
    try {
      parsed = parse(input.csv, {
        bom: true,
        skip_empty_lines: true,
        relax_column_count: true,
        trim: true,
        info: true,
      });
    } catch (error) {
      fail(400, `无法读取 CSV，请检查第 ${error.lines || 1} 行。`);
    }
    if (parsed.length < 2 || parsed.length > 501)
      fail(400, "每批可导入 1–500 行词条。");
    const header = parsed.shift().record.map((field) => field.toLowerCase());
    const aliases = {
      word: ["word", "单词"],
      cefr: ["cefr", "难度"],
      topic: ["topic", "主题"],
      hint: ["hint", "提示", "义项提示"],
    };
    const cols = Object.fromEntries(
      Object.entries(aliases).map(([name, values]) => [
        name,
        header.findIndex((col) => values.includes(col)),
      ]),
    );
    if (
      cols.word < 0 ||
      header.filter((col) => aliases.word.includes(col)).length !== 1
    )
      fail(400, "CSV 需要一列 word 或「单词」。");
    const topicRows = await allTopics(db);
    const enabled = topicRows.filter((topic) => topic.enabled);
    const keys = parsed.map(({ record }) =>
      catalog.key(record[cols.word] || ""),
    );
    const existing = new Map(
      (
        await db.query(
          `SELECT id,word_key,stage FROM ${entries} WHERE word_key=ANY($1)`,
          [keys],
        )
      ).rows.map((e) => [e.word_key, e]),
    );
    const seen = new Set();
    let previous = 1;
    return parsed.map(({ record, info }, index) => {
      const line = Math.max(
        previous + 1,
        info.lines - record.join("").split("\n").length + 1,
      );
      previous = info.lines;
      const word = record[cols.word] || "";
      const cefr = (record[cols.cefr] || "").toUpperCase();
      const topic = record[cols.topic] || "";
      const match = enabled.find(
        (item) => item.id === topic || item.name === topic,
      );
      const hint = trimmed(record[cols.hint], 160);
      const result = { line, word, cefr, topic, hint, status: "new" };
      const duplicate = existing.get(keys[index]);
      if (!wordPattern.test(word))
        return {
          ...result,
          status: "invalid",
          message: "单词或短语格式有误。",
        };
      if (duplicate)
        return {
          ...result,
          status: "duplicate",
          entryId: duplicate.id,
          message: "词库中已存在。",
        };
      if (record.length !== header.length)
        return {
          ...result,
          status: "invalid",
          message: "字段数量与表头不一致。",
        };
      if (cefr && !levels.includes(cefr))
        return { ...result, status: "invalid", message: "难度应为 A1–C2。" };
      if (topic && !match)
        return {
          ...result,
          status: "invalid",
          message: "主题不存在或未启用。",
        };
      if (seen.has(keys[index]))
        return { ...result, status: "duplicate", message: "此文件中重复。" };
      const defaultTopic =
        enabled.find((item) => item.id === "thinking") || enabled[0];
      if (!defaultTopic)
        return { ...result, status: "invalid", message: "请先启用一个主题。" };
      seen.add(keys[index]);
      return { ...result, topicId: match?.id || defaultTopic.id };
    });
  }

  async function enqueue(db, id, kinds) {
    const rows = await allTopics(db);
    const providers = createProviders(env, config(rows));
    if (
      !Array.isArray(kinds) ||
      !kinds.length ||
      !kinds.every((kind) => stages.includes(kind))
    )
      fail(400, "请选择要生成的内容。");
    if (kinds.some((kind) => !providers.flags[kind]))
      fail(503, "所选生成服务尚未配置。");
    for (const kind of new Set(kinds))
      await db.query(
        `INSERT INTO ${jobs} (id,entry_id,kind) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [randomUUID(), id, kind],
      );
  }

  async function pump() {
    if (running || stopped || !initialization) return;
    running = true;
    try {
      await initialization;
      const work = await transact(async (db) => {
        await db.query(`UPDATE ${jobs} SET state='failed',error='生成工作已中断，请重试。',finished_at=now()
          WHERE state='running' AND started_at<now()-interval '10 minutes'`);
        const job = (
          await db.query(`SELECT j.* FROM ${jobs} j WHERE j.state='queued'
          AND NOT EXISTS (SELECT 1 FROM ${jobs} active WHERE active.entry_id=j.entry_id AND active.state='running')
          ORDER BY j.created_at,j.id LIMIT 1`)
        ).rows[0];
        if (!job) return null;
        await db.query(
          `UPDATE ${jobs} SET state='running',started_at=now() WHERE id=$1`,
          [job.id],
        );
        return {
          job,
          row: await get(job.entry_id, db),
          topicRows: await allTopics(db),
        };
      });
      if (!work) return;
      const { job, row, topicRows } = work;
      const providers = createProviders(env, config(topicRows, row.topic));
      try {
        const kind = job.kind;
        if (!providers.flags[kind]) fail(503, "所选生成服务尚未配置。");
        let next = row.entry;
        let assets = row.assets;
        if (kind === "text" || kind === "examples") {
          const sense = kind === "examples" ? row.entry.senses[0] : undefined;
          if (kind === "examples" && !sense) fail(400, "请先填写释义。");
          const result = await providers.text({
            word: row.entry.w,
            sense,
            hint: row.entry.hint,
          });
          const validTopic = config(topicRows, row.topic).topics.includes(
            result.topic,
          )
            ? result.topic
            : row.topic;
          next = {
            ...cleanEntry(
              kind === "examples"
                ? { ...row.entry, ex: result.ex }
                : { ...row.entry, ...result, topic: validTopic },
              row.id,
              row.entry.w,
              config(topicRows, row.topic),
            ),
            scene: trimmed(result.scene ?? row.entry.scene, 400),
            hint: row.entry.hint,
          };
          publishable(next);
          assets = retain(row, next);
        } else {
          if (!row.entry.senses.length || !exampleText(row.entry, kind))
            fail(400, "请先填写释义及对应例句。");
          const bytes = await providers.asset(kind, row.entry, row.entry.scene);
          const mime = mediaType(kind, bytes);
          if (!mime || bytes.length > 8_000_000)
            throw new Error("生成素材的格式或大小有误。");
          assets = {
            ...assets,
            [kind]: await putAsset(row.id, kind, mime, bytes),
          };
        }
        await transact(async (db) => {
          requireEntry(await get(row.id, db), row.revision);
          await update(db, row.id, next, assets);
          await db.query(
            `UPDATE ${jobs} SET state='ready',finished_at=now() WHERE id=$1`,
            [job.id],
          );
        });
      } catch (error) {
        await pool.query(
          `UPDATE ${jobs} SET state='failed',error=$2,finished_at=now() WHERE id=$1`,
          [
            job.id,
            error.$metadata
              ? "无法写入 RustFS，请检查连接后重试。"
              : trimmed(error.message, 300),
          ],
        );
      }
    } catch (error) {
      console.error("Atlas generation:", error.code || error.name);
    } finally {
      running = false;
    }
  }
  async function putAsset(id, kind, mime, bytes) {
    const digest = createHash("sha256").update(bytes).digest("hex");
    const key = `catalog/${id}/${kind}/${digest}`;
    await storage.put(key, mime, bytes);
    return { key, mime };
  }

  async function catalogApi(req, res, route, user, send) {
    const method = req.method;
    if (!["GET", "HEAD"].includes(method)) fail(405, "不支持此操作。");
    if (route === "/catalog/index") {
      const [ts, result] = await Promise.all([
        allTopics(),
        pool.query(`SELECT id,
        entry->>'w' AS word, entry->>'uk' AS uk, entry->>'us' AS us, entry->>'cefr' AS cefr,
        entry->'senses'->0 AS sense, jsonb_array_length(entry->'ex') AS examples, topic, assets
        FROM ${entries} WHERE stage='published' ORDER BY word_key,id`),
      ]);
      result.rows.sort(
        (a, b) =>
          (bundledOrder.get(a.id) ?? Infinity) -
            (bundledOrder.get(b.id) ?? Infinity) ||
          a.word.localeCompare(b.word),
      );
      const indexes = new Map(ts.map(({ id }, i) => [id, i]));
      const words = result.rows.map((row) => [
        row.id,
        row.word,
        [row.sense?.pos, row.sense?.zh].filter(Boolean).join(" "),
        row.uk || row.us,
        Math.max(0, levels.indexOf(row.cefr)),
        indexes.get(row.topic),
        mediaKinds.reduce(
          (m, k) => m | (row.assets[k]?.key ? mediaBits[k] : 0),
          0,
        ),
      ]);
      const media = result.rows
        .map((row) => [
          row.id,
          ...mediaKinds.map((kind) =>
            url(row.id, kind, row.assets[kind], true),
          ),
        ])
        .filter((row) => row.slice(1).some(Boolean));
      return send({
        id: bundled.id,
        name: bundled.name,
        count: words.length,
        topics: ts.map((t) => [t.id, t.name]),
        cefr: levels,
        words,
        media,
        examples: result.rows.reduce((n, row) => n + row.examples, 0),
        illustrated: words.filter((w) => w[6] & mediaBits.img).length,
      });
    }
    const match = route.match(
      /^\/catalog\/(entry|media)\/([a-z0-9_.-]+)(?:\/(img|uk|us|ex|ex2))?$/,
    );
    if (!match) fail(404, "找不到词条。");
    const [, type, id, kind] = match;
    const row = await get(id);
    if (!row || (row.stage !== "published" && !isAdmin(user)))
      fail(404, "找不到词条。");
    if (type === "entry" && !kind) return send(output(row).entry);
    const asset = row.assets[kind];
    if (type !== "media" || !asset?.key) fail(404, "找不到素材。");
    const thumb =
      kind === "img" &&
      new URL(req.url, "http://localhost").searchParams.get("size") === "thumb";
    const bytes = await storage.get(
      thumb && asset.thumb ? asset.thumb : asset.key,
    );
    const mime = asset.mime || (kind === "img" ? "image/webp" : "audio/mpeg");
    const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    const size = bytes.length;
    const start = range?.[1]
      ? Number(range[1])
      : range?.[2]
        ? Math.max(0, size - Number(range[2]))
        : 0;
    const end =
      range?.[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    res.setHeader("Accept-Ranges", "bytes");
    if (req.headers.range && ((!range?.[1] && !range?.[2]) || start > end)) {
      res.setHeader("Content-Range", `bytes */${size}`);
      return res.writeHead(416).end();
    }
    if (range) {
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Length", end - start + 1);
    res.end(method === "HEAD" ? undefined : bytes.subarray(start, end + 1));
  }
  async function api(req, res, route, user, send) {
    if (!route.startsWith("/admin/") && !route.startsWith("/catalog/"))
      return false;
    if (route.startsWith("/admin/") && !isAdmin(user))
      fail(user ? 403 : 401, user ? "需要管理员权限。" : "请先登录。");
    await ready();
    if (route.startsWith("/catalog/")) {
      await catalogApi(req, res, route, user, send);
      return true;
    }
    const method = req.method;
    const query = new URL(req.url, "http://localhost").searchParams;
    if (route === "/admin/topics" && method === "GET")
      send({
        topics: await allTopics(),
        levels,
        capabilities: createProviders(env, { topics: [] }).flags,
      });
    else if (route === "/admin/topics" && method === "POST") {
      const input = await json(req);
      const name = trimmed(input.name, 81);
      if (
        !name ||
        name.length > 80 ||
        (input.position != null &&
          !(
            Number.isInteger(input.position) &&
            Math.abs(input.position) <= 1000000
          ))
      )
        fail(400, "请输入主题名称和有效排序。");
      const item = await transact(async (db) => {
        const position =
          input.position ??
          Number(
            (
              await db.query(
                `SELECT COALESCE(max(position),0) n FROM ${topics}`,
              )
            ).rows[0].n,
          ) + 10;
        return (
          await db.query(
            `INSERT INTO ${topics} VALUES ($1,$2,$3,$4) RETURNING *`,
            [randomUUID(), name, position, input.enabled !== false],
          )
        ).rows[0];
      });
      send(item, 201);
    } else if (route === "/admin/recommend" && method === "POST") {
      const input = await json(req);
      const word = trimmed(input.word, 81);
      if (!wordPattern.test(word)) fail(400, "请输入有效的英文单词或短语。");
      const choices = await allTopics();
      const catalogOptions = config(choices);
      const providers = createProviders(env, catalogOptions);
      if (!providers.flags.text) fail(503, "文本生成服务尚未配置。");
      const match = await providers.recommendTopic({
        word,
        hint: trimmed(input.hint, 160),
        topics: choices.filter((t) => t.enabled),
      });
      if (!catalogOptions.topics.includes(match))
        fail(422, "AI 暂未匹配到已有主题，请手动选择或创建主题。");
      send({ topic: match });
    } else if (route === "/admin/entries/batch" && method === "POST") {
      const input = await json(req);
      if (
        !["publish", "withdraw"].includes(input.action) ||
        !Array.isArray(input.items) ||
        !input.items.length ||
        input.items.length > 20 ||
        new Set(input.items.map((item) => item?.id)).size !== input.items.length
      )
        fail(400, "请选择 1–20 条词条。");
      await transact(async (db) => {
        for (const entry of input.items) {
          const item = await get(entry?.id, db);
          requireEntry(item, entry?.revision ?? null);
          if (await activeJobs(db, item.id))
            fail(409, "有词条正在生成，请稍后再操作。");
          if (input.action === "publish") publishable(item.entry);
          else if (item.stage !== "published")
            fail(400, "只有已发布词条可以下架。");
          await update(
            db,
            item.id,
            item.entry,
            item.assets,
            input.action === "publish" ? "published" : "withdrawn",
          );
        }
      });
      send({ updated: input.items.length });
    } else if (route === "/admin/entries" && method === "GET") {
      const stage = query.get("stage") || "published";
      if (!states.includes(stage)) fail(400, "词条状态有误。");
      const page = Math.max(
        1,
        Math.min(100000, Math.floor(Number(query.get("page")) || 1)),
      );
      const q = trimmed(query.get("q"), 80).replace(/[\\%_]/g, "\\$&");
      const args = [
        stage,
        q,
        query.get("topic") || "",
        query.get("level") || "",
        query.get("media") || "",
      ];
      const where = `WHERE stage=$1 AND (word_key ILIKE '%' || $2 || '%' OR (entry->'senses')::text ILIKE '%' || $2 || '%')
        AND ($3='' OR topic=$3) AND ($4='' OR entry->>'cefr'=$4)
        AND ($5='' OR ($5='missing-image' AND NOT jsonb_exists(assets,'img'))
          OR ($5='missing-audio' AND NOT jsonb_exists_all(assets,ARRAY['uk','us','ex','ex2'])))`;
      const [list, count] = await Promise.all([
        pool.query(
          `SELECT * FROM ${entries} ${where} ORDER BY updated_at DESC,word_key,id LIMIT 20 OFFSET $6`,
          [...args, (page - 1) * 20],
        ),
        pool.query(`SELECT count(*)::int total FROM ${entries} ${where}`, args),
      ]);
      send({ items: list.rows.map(output), total: count.rows[0].total, page });
    } else if (route === "/admin/entries" && method === "POST") {
      const input = await json(req);
      const id = randomUUID();
      const item = await transact(async (db) => {
        const entry = normalizeEntry(
          input.entry,
          id,
          undefined,
          await allTopics(db),
        );
        entry.hint = trimmed(input.hint, 160);
        const result = await db.query(
          `INSERT INTO ${entries}(id,word_key,entry,topic,stage) VALUES($1,$2,$3,$4,'draft') RETURNING *`,
          [id, catalog.key(entry.w), entry, entry.topic],
        );
        return output(result.rows[0]);
      });
      send(item, 201);
    } else if (route === "/admin/imports" && method === "GET") {
      send({
        imports: (
          await pool.query(`SELECT id,filename,author,created_at,
        (SELECT count(*)::int FROM jsonb_array_elements(result) x WHERE x->>'status'='new') AS created,
        (SELECT count(*)::int FROM jsonb_array_elements(result) x WHERE x->>'status'='duplicate') AS duplicates,
        (SELECT count(*)::int FROM jsonb_array_elements(result) x WHERE x->>'status'='invalid') AS invalid
        FROM ${imports} ORDER BY created_at DESC LIMIT 100`)
        ).rows,
      });
    } else if (
      ["/admin/imports/preview", "/admin/imports"].includes(route) &&
      method === "POST"
    ) {
      let input;
      try {
        input = JSON.parse(await body(req, 500_000));
      } catch (error) {
        if (error.status) throw error;
        fail(400, "无法读取导入请求。");
      }
      if (!input || typeof input !== "object") fail(400, "无法读取导入请求。");
      if (route.endsWith("/preview"))
        send({ rows: await importRows(pool, input) });
      else
        send(
          await transact(async (db) => {
            const rows = await importRows(db, input);
            let created = 0;
            for (const row of rows) {
              if (row.status !== "new") continue;
              const id = randomUUID();
              const entry = {
                ...cleanEntry(
                  { cefr: row.cefr, topic: row.topicId },
                  id,
                  row.word,
                  { levels, topics: [row.topicId] },
                ),
                hint: row.hint,
              };
              await db.query(
                `INSERT INTO ${entries}(id,word_key,entry,topic,stage) VALUES($1,$2,$3,$4,'draft')`,
                [id, catalog.key(row.word), entry, row.topicId],
              );
              row.entryId = id;
              created++;
            }
            const id = randomUUID();
            await db.query(
              `INSERT INTO ${imports}(id,filename,author,result) VALUES($1,$2,$3,$4)`,
              [
                id,
                trimmed(input.filename, 180) || "词条.csv",
                user.name,
                JSON.stringify(rows),
              ],
            );
            return { id, rows, created };
          }),
          201,
        );
    } else if (route === "/admin/jobs" && method === "GET") {
      send({
        jobs: (
          await pool.query(
            `SELECT j.*, e.entry->>'w' word FROM ${jobs} j JOIN ${entries} e ON e.id=j.entry_id
        WHERE ($1='' OR j.state=$1) AND ($2='' OR j.kind=$2)
        AND ($3='' OR strpos(lower(e.entry->>'w'),lower($3))>0 OR strpos(j.id,$3)>0)
        ORDER BY j.created_at DESC LIMIT 100`,
            [
              query.get("state") || "",
              query.get("kind") || "",
              trimmed(query.get("q"), 80),
            ],
          )
        ).rows,
      });
    } else {
      const match = route.match(
        /^\/admin\/(entries|topics|imports|jobs)\/([a-z0-9_.-]+)(?:\/([a-z0-9-]+))?$/,
      );
      if (!match) fail(404, "找不到这个请求。");
      const [, area, id, action] = match;
      if (area === "topics" && method === "PATCH" && !action) {
        const input = await json(req);
        const name = trimmed(input.name, 81);
        if (
          !name ||
          name.length > 80 ||
          !(
            Number.isInteger(input.position) &&
            Math.abs(input.position) <= 1000000
          ) ||
          typeof input.enabled !== "boolean"
        )
          fail(400, "请检查主题名称、排序和状态。");
        send(
          await transact(async (db) => {
            const touched = await db.query(
              `UPDATE ${topics} SET name=$2,position=$3,enabled=$4 WHERE id=$1 RETURNING *`,
              [id, name, input.position, input.enabled],
            );
            if (!touched.rowCount) fail(404, "找不到主题。");
            if (
              !(await db.query(`SELECT 1 FROM ${topics} WHERE enabled LIMIT 1`))
                .rowCount
            )
              fail(400, "请至少保留一个已启用主题。");
            return touched.rows[0];
          }),
        );
      } else if (
        area === "topics" &&
        action === "migrate" &&
        method === "POST"
      ) {
        const { target } = await json(req);
        send(
          await transact(async (db) => {
            const choices = await allTopics(db);
            if (
              !choices.some((t) => t.id === id) ||
              target === id ||
              !choices.some((t) => t.id === target && t.enabled)
            )
              fail(400, "请选择另一个已启用的目标主题。");
            if (
              (
                await db.query(
                  `SELECT 1 FROM ${jobs} j JOIN ${entries} e ON e.id=j.entry_id
            WHERE e.topic=$1 AND j.state IN ('queued','running') LIMIT 1`,
                  [id],
                )
              ).rowCount
            )
              fail(409, "该主题还有生成任务，请稍后迁移。");
            const result = await db.query(
              `UPDATE ${entries} SET topic=$2,entry=jsonb_set(entry,'{topic}',to_jsonb($2::text)),
            revision=revision+1,updated_at=now() WHERE topic=$1`,
              [id, target],
            );
            return { migrated: result.rowCount };
          }),
        );
      } else if (area === "entries" && method === "GET" && !action) {
        const item = await get(id);
        requireEntry(item);
        send(output(item));
      } else if (area === "entries" && method === "PATCH" && !action) {
        const input = await json(req);
        send(
          await transact(async (db) => {
            const item = await get(id, db);
            requireEntry(item, input.revision ?? null);
            if (await activeJobs(db, id))
              fail(409, "词条正在生成，请稍后再保存。");
            const entry = normalizeEntry(
              input.entry,
              id,
              item.topic,
              await allTopics(db),
            );
            entry.hint = trimmed(input.hint, 160);
            entry.scene =
              contentKey(item.entry, "img") === contentKey(entry, "img")
                ? item.entry.scene
                : "";
            if (item.stage === "published") publishable(entry);
            return update(db, id, entry, retain(item, entry));
          }),
        );
      } else if (
        area === "entries" &&
        method === "POST" &&
        ["publish", "withdraw", "generate"].includes(action)
      ) {
        const input = await json(req);
        send(
          await transact(async (db) => {
            const item = await get(id, db);
            requireEntry(item, input.revision ?? null);
            if (action === "generate") {
              await enqueue(db, id, input.kinds);
              return { queued: true };
            }
            if (await activeJobs(db, id))
              fail(409, "词条正在生成，请稍后再操作。");
            if (action === "publish") publishable(item.entry);
            else if (item.stage !== "published")
              fail(400, "只有已发布词条可以下架。");
            return update(
              db,
              id,
              item.entry,
              item.assets,
              action === "publish" ? "published" : "withdrawn",
            );
          }),
        );
      } else if (
        area === "entries" &&
        method === "PUT" &&
        mediaKinds.includes(action)
      ) {
        const bytes = await body(req, 8_000_000);
        const mime = mediaType(action, bytes);
        if (!mime) fail(415, "请上传 PNG、JPEG、WebP 或 MP3 文件。");
        const revision = Number(req.headers["x-atlas-revision"]);
        const item = await get(id);
        requireEntry(item, revision);
        if (!exampleText(item.entry, action)) fail(400, "请先保存对应例句。");
        const asset = await putAsset(id, action, mime, bytes);
        send(
          await transact(async (db) => {
            const current = await get(id, db);
            requireEntry(current, revision);
            if (await activeJobs(db, id))
              fail(409, "词条正在生成，请稍后上传。");
            return update(db, id, current.entry, {
              ...current.assets,
              [action]: asset,
            });
          }),
        );
      } else if (area === "imports" && method === "GET" && !action) {
        const record = (
          await pool.query(`SELECT * FROM ${imports} WHERE id=$1`, [id])
        ).rows[0];
        if (!record) fail(404, "找不到导入批次。");
        send(record);
      } else if (area === "jobs" && action === "retry" && method === "POST") {
        await transact(async (db) => {
          const job = (
            await db.query(
              `SELECT * FROM ${jobs} WHERE id=$1 AND state='failed'`,
              [id],
            )
          ).rows[0];
          if (!job) fail(404, "找不到可重试的生成任务。");
          await enqueue(db, job.entry_id, [job.kind]);
        });
        send({ queued: true });
      } else fail(404, "找不到这个请求。");
    }
    return true;
  }
  return {
    isAdmin,
    async start() {
      await ready();
      timer = setInterval(() => void pump(), 1600);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    async handle(...args) {
      try {
        return await api(...args);
      } catch (error) {
        if (error.code === "23505") fail(409, "同名词条或主题已存在。");
        throw error;
      }
    },
  };
}
