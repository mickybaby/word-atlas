import { createRateLimiter, recordMediaDenial } from "./rate-limit.mjs";
import { handlePreferences } from "./preferences.mjs";
import { handleProgress } from "./progress.mjs";
import { isIP } from "node:net";
import { createAccess, hashPassword, verifyPassword } from "./access.mjs";
import { createPersonalPostgres } from "./personal-postgres.mjs";
import { createAdmin } from "./admin.mjs";
import { createStorage } from "./storage.mjs";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  cleanEntry,
  createCatalog,
  createProviders,
  exampleText,
  importStages,
  mediaBits,
  mediaKinds,
  mediaType,
  stages,
  trimmed,
} from "./content.mjs";

const DAY = 86_400_000;
const MAX_ASSET = 8_000_000;
const MAX_AVATAR = 2 * 1024 * 1024;
const COOKIE = "word_atlas_session";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const active = (tasks) =>
  Object.values(tasks).some(
    ({ state }) => state === "queued" || state === "running",
  );
const fingerprint = (entry, kind) =>
  kind === "img"
    ? JSON.stringify([entry.w, entry.senses[0]?.zh, entry.senses[0]?.en])
    : kind === "uk" || kind === "us"
      ? JSON.stringify([entry.w, entry[kind]])
      : exampleText(entry, kind);
const assetMatch = (entry, source, kind) =>
  !!source && fingerprint(entry, kind) === fingerprint(source, kind);
const fault = (status, message) =>
  Object.assign(new Error(message), { status });

async function body(req, limit = 128_000) {
  if (Number(req.headers["content-length"]) > limit)
    throw fault(413, "文件或请求太大。");
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      req.resume();
      throw fault(413, "文件或请求太大。");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function json(req, limit) {
  try {
    const data = JSON.parse(await body(req, limit));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch (error) {
    if (error.status) throw error;
  }
  throw fault(400, "请求格式有误。");
}

export function createLibrary({
  root,
  base = "/",
  env = process.env,
  production = false,
}) {
  const prefix = `${base.replace(/\/$/, "")}/api/library`;
  const filename = resolve(
    root,
    env.ATLAS_DB || ".local/personal/atlas.sqlite",
  );
  if (
    ["public", "dist"].some(
      (dir) =>
        filename === resolve(root, dir) ||
        filename.startsWith(resolve(root, dir) + sep),
    )
  ) {
    throw new Error("ATLAS_DB must be outside public/ and dist/.");
  }
  const catalog = createCatalog(root, production ? "dist" : "public");
  const providers = createProviders(env, catalog);
  const storage = createStorage(env);
  const postgres = storage && createPersonalPostgres(storage, filename);
  const access = storage && createAccess(storage, env, production);
  const persistentLimit = storage && createRateLimiter(storage.pool);
  const admin = createAdmin({
    root,
    base,
    env,
    production,
    storage,
    catalog,
    json,
    body,
  });
  const registration = !!env.ATLAS_INVITE_CODE || !production;
  let db;
  let workers = 0;
  let pumpPending = false;
  let closed = false;
  function database() {
    if (postgres) return postgres;
    if (db) return db;
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(filename);
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, password TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS profiles (
        owner TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        nickname TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '',
        avatar BLOB, avatar_mime TEXT, avatar_version TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), expiry INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), stage TEXT NOT NULL,
        word_key TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        UNIQUE(owner, stage, word_key)
      );
      CREATE TABLE IF NOT EXISTS assets (
        item TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, kind TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(item, kind)
      );
      CREATE TABLE IF NOT EXISTS usage (owner TEXT NOT NULL, day INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(owner, day));
    `);
    return db;
  }
  let startup;
  function initialize() {
    return (startup ??= (async () => {
      await postgres?.ready();
      await access?.ready();
      database();
      await transaction(async () => {
        const rows = await database()
          .prepare("SELECT * FROM items WHERE stage='draft'")
          .all();
        for (const row of rows) {
          const item = decode(row);
          let changed = false;
          for (const task of Object.values(item.value.tasks)) {
            if (task.state === "running") {
              task.state = "failed";
              task.error = "生成服务已重启，请检查结果后重试。";
              changed = true;
            }
          }
          if (changed) await save(item);
        }
      });
      schedule();
    })().catch((error) => {
      startup = undefined;
      throw error;
    }));
  }
  const decode = (row) => row && { ...row, value: JSON.parse(row.data) };
  const get = async (owner, id, stage) =>
    decode(
      await database()
        .prepare("SELECT * FROM items WHERE owner=? AND id=? AND stage=?")
        .get(owner, id, stage),
    );
  const byWord = async (owner, stage, key) =>
    decode(
      await database()
        .prepare("SELECT * FROM items WHERE owner=? AND stage=? AND word_key=?")
        .get(owner, stage, key),
    );
  const list = async (owner, stage) =>
    (
      await database()
        .prepare(
          "SELECT * FROM items WHERE owner=? AND stage=? ORDER BY updated DESC",
        )
        .all(owner, stage)
    ).map(decode);
  const save = async (item) => {
    const oldRevision = item.revision++;
    const result = await database()
      .prepare(
        "UPDATE items SET data=?, updated=?, revision=? WHERE id=? AND owner=? AND revision=?",
      )
      .run(
        JSON.stringify(item.value),
        Date.now(),
        item.revision,
        item.id,
        item.owner,
        oldRevision,
      );
    if (!result.changes) throw fault(409, "草稿已更新，请刷新后再试。");
  };
  const insert = async (owner, id, stage, wordKey, value) =>
    database()
      .prepare(
        "INSERT INTO items (id, owner, stage, word_key, updated, data) VALUES (?,?,?,?,?,?)",
      )
      .run(id, owner, stage, wordKey, Date.now(), JSON.stringify(value));
  let pendingTransaction = Promise.resolve();
  const transaction = (fn) => {
    if (postgres) return postgres.transaction(fn);
    const task = pendingTransaction.then(async () => {
      const conn = database();
      conn.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn();
        conn.exec("COMMIT");
        return result;
      } catch (error) {
        conn.exec("ROLLBACK");
        throw error;
      }
    });
    pendingTransaction = task.catch(() => {});
    return task;
  };
  const hasAsset = async (id, kind) =>
    !!(await database()
      .prepare("SELECT 1 FROM assets WHERE item=? AND kind=?")
      .get(id, kind));
  const putAsset = async (id, kind, mime, bytes) =>
    database()
      .prepare(
        "INSERT INTO assets VALUES (?,?,?,?) ON CONFLICT(item,kind) DO UPDATE SET mime=excluded.mime, bytes=excluded.bytes",
      )
      .run(
        id,
        kind,
        mime,
        postgres
          ? await postgres.put(`item/${id}/${kind}`, mime, bytes)
          : bytes,
      );
  const dropAsset = async (id, kind) =>
    database()
      .prepare("DELETE FROM assets WHERE item=? AND kind=?")
      .run(id, kind);
  const savedSource = (item) =>
    item.value.target ? get(item.owner, item.value.target, "saved") : null;
  async function source(item, kind) {
    if (await hasAsset(item.id, kind)) return { id: item.id };
    const saved = await savedSource(item);
    const entry = item.value.entry;
    if (
      saved &&
      (await hasAsset(saved.id, kind)) &&
      assetMatch(entry, saved.value.entry, kind)
    )
      return { id: saved.id };
    const pub = catalog.get(item.value.publicId);
    return pub && pub.m & mediaBits[kind] && assetMatch(entry, pub, kind)
      ? { publicId: pub.id }
      : null;
  }
  async function present(item) {
    const entry = { ...item.value.entry, m: 0, media: {} };
    for (const kind of mediaKinds) {
      const asset = await source(item, kind);
      if (!asset) continue;
      entry.m |= mediaBits[kind];
      if (storage && asset.publicId) {
        entry.media[kind] =
          `${prefix}/media/${item.id}/${kind}?v=${item.revision}`;
        continue;
      }
      const publicPath =
        kind === "img"
          ? `img/${asset.publicId}.webp`
          : `audio/${kind}/${asset.publicId}.mp3`;
      entry.media[kind] = asset.id
        ? `${prefix}/media/${asset.id}/${kind}?v=${item.revision}`
        : `${base}atlas/${publicPath}`;
    }
    return {
      id: item.id,
      entry,
      tasks: item.value.tasks,
      hint: item.value.hint,
      revision: item.revision,
      target: item.value.target,
    };
  }

  async function changeEntry(item, next) {
    const old = item.value.entry;
    for (const kind of mediaKinds) {
      if (assetMatch(next, old, kind)) continue;
      await dropAsset(item.id, kind);
      if (item.value.tasks[kind]?.state !== "queued")
        delete item.value.tasks[kind];
      if (kind === "img") item.value.scene = "";
    }
    item.value.entry = next;
  }

  function assertEditable(item, revision) {
    if (!item) throw fault(404, "找不到这条词条。");
    if (active(item.value.tasks))
      throw fault(409, "这条词条正在生成，请稍候。");
    if (item.revision !== revision)
      throw fault(409, "草稿已更新，请刷新后再试。");
  }

  async function queue(item, selected) {
    if (!selected.length) return;
    for (const kind of selected) {
      if (!providers.flags[kind]) throw fault(503, "所选生成服务尚未配置。");
    }
    const day = Math.floor(Date.now() / DAY);
    const dailyLimit = Number(env.ATLAS_DAILY_GENERATIONS || 300);
    const total = (
      await database()
        .prepare(
          "SELECT COALESCE(SUM(count), 0) AS count FROM usage WHERE day=?",
        )
        .get(day)
    ).count;
    if (Number(total) + selected.length > dailyLimit)
      throw fault(429, "今天的生成额度已用完，请明天再试。");
    await database()
      .prepare("DELETE FROM usage WHERE day < ?")
      .run(day - 7);
    await database()
      .prepare(
        "INSERT INTO usage VALUES (?,?,?) ON CONFLICT(owner,day) DO UPDATE SET count=count+excluded.count",
      )
      .run(item.owner, day, selected.length);
    for (const kind of selected) item.value.tasks[kind] = { state: "queued" };
    await save(item);
  }

  function schedule() {
    if (pumpPending || closed) return;
    pumpPending = true;
    setImmediate(
      () =>
        void drain().catch((error) =>
          console.error("Personal generation queue:", error.code || error.name),
        ),
    );
  }
  async function drain() {
    try {
      if (closed) return;
      const pending = await database()
        .prepare(
          "SELECT * FROM items WHERE stage='draft' AND EXISTS (SELECT 1 FROM json_each(items.data, '$.tasks') WHERE json_extract(value, '$.state')='queued') ORDER BY updated",
        )
        .all();
      for (const row of pending) {
        if (workers >= 2) break;
        const item = decode(row);
        const tasks = item.value.tasks;
        if (Object.values(tasks).some(({ state }) => state === "running"))
          continue;
        const kind = stages.find((name) => tasks[name]?.state === "queued");
        if (kind)
          void generate(item, kind).catch((error) =>
            console.error("Personal generation:", error.code || error.name),
          );
      }
    } finally {
      pumpPending = false;
    }
  }

  async function generate(item, kind) {
    const { value } = item;
    workers++;
    value.tasks[kind] = { state: "running" };
    try {
      await save(item);
      if (!providers.flags[kind]) throw new Error("生成服务尚未配置。");
      if (kind === "text" || kind === "examples") {
        const onlyExamples = kind === "examples";
        if (onlyExamples && !value.entry.senses.length)
          throw new Error("请先填写主要义项。");
        const generated = await providers.text({
          word: value.entry.w,
          hint: value.hint,
          level: value.level,
          topic: value.topic,
          sense: onlyExamples ? value.entry.senses[0] : undefined,
        });
        const entry = cleanEntry(
          onlyExamples
            ? { ...value.entry, ex: generated.ex }
            : {
                ...generated,
                cefr: value.level || generated.cefr,
                topic: value.topic || generated.topic,
              },
          item.id,
          value.entry.w,
          catalog,
        );
        if (
          !entry.senses.length ||
          entry.ex.length !== 2 ||
          entry.ex.some((example) => !example.en || !example.zh)
        ) {
          throw new Error("生成的词条缺少释义或双语例句，请重试。");
        }
        if (closed) return;
        await transaction(async () => {
          await changeEntry(item, entry);
          if (!onlyExamples) value.scene = trimmed(generated.scene, 400);
          value.tasks[kind] = { state: "ready" };
          await save(item);
        });
      } else {
        if (value.tasks.text?.state === "failed" || !value.entry.senses.length)
          throw new Error("请先生成词条或填写释义。");
        const bytes = await providers.asset(kind, value.entry, value.scene);
        const mime = mediaType(kind, bytes);
        if (!mime || bytes.length > MAX_ASSET)
          throw new Error("生成素材的格式或大小有误。");
        if (closed) return;
        await transaction(async () => {
          await putAsset(item.id, kind, mime, bytes);
          value.tasks[kind] = { state: "ready" };
          await save(item);
        });
      }
    } catch (error) {
      if (!closed && error.status !== 409) {
        value.tasks[kind] = { state: "failed", error: error.message };
        await save(item);
      }
    } finally {
      workers--;
      schedule();
    }
  }

  async function account(user) {
    const profile = await database()
      .prepare(
        "SELECT nickname, bio, avatar_version FROM profiles WHERE owner=?",
      )
      .get(user.id);
    return {
      id: user.id,
      name: user.name,
      admin: user.role === "admin",
      role: user.role || "user",
      mustChangePassword: !!user.must_change,
      nickname: profile?.nickname ?? "",
      bio: profile?.bio ?? "",
      avatar: profile?.avatar_version
        ? `${prefix}/avatar/${user.id}/${profile.avatar_version}`
        : null,
    };
  }

  function readCookie(req) {
    const token = req.headers.cookie
      ?.split(/;\s*/)
      .find((value) => value.startsWith(COOKIE + "="))
      ?.slice(COOKIE.length + 1);
    return /^[a-f0-9]{64}$/.test(token || "") ? hash(token) : undefined;
  }
  async function session(req) {
    const id = readCookie(req);
    if (!id) return {};
    return {
      token: id,
      user: await database()
        .prepare(
          access
            ? "SELECT users.id, users.name, users.role, users.must_change FROM sessions JOIN users ON users.id=sessions.owner WHERE token=? AND expiry>? AND users.enabled"
            : "SELECT users.id, users.name FROM sessions JOIN users ON users.id=sessions.owner WHERE token=? AND expiry>?",
        )
        .get(id, Date.now()),
    };
  }
  function cookie(res, token, seconds, req) {
    const secure =
      production ||
      req.socket.encrypted ||
      env.ATLAS_ORIGIN?.startsWith("https:");
    res.setHeader(
      "Set-Cookie",
      `${COOKIE}=${token}; Path=${prefix}; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`,
    );
  }
  const windows = new Map();
  let lastMediaDenial = "";
  let mediaDenialMinute = -1;
  let nextSweep = 0;
  function clientIp(req) {
    const socket = req.socket.remoteAddress || "unknown";
    const forwarded = req.headers["x-real-ip"];
    return env.ATLAS_TRUST_LOCAL_PROXY === "true" &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket) &&
      typeof forwarded === "string" &&
      isIP(forwarded)
      ? forwarded
      : socket;
  }
  function limit(req, res, group, max, key = clientIp(req)) {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [k, value] of windows)
        if (value.until <= now) windows.delete(k);
      nextSweep = now + 60000;
    }
    const id = group + ":" + key;
    let value = windows.get(id);
    if (!value || value.until <= now) {
      // Bound memory under traffic with many distinct IP addresses.
      if (windows.size >= 20000 && !windows.has(id)) {
        res.setHeader("Retry-After", "60");
        throw fault(429, "访问过于频繁，请稍后再试。");
      }
      value = { n: 0, until: now + 60000 };
      windows.set(id, value);
    }
    if (++value.n <= max) return;
    res.setHeader(
      "Retry-After",
      String(Math.max(1, Math.ceil((value.until - now) / 1000))),
    );
    throw fault(429, "访问过于频繁，请稍后再试。");
  }

  async function limitAccess(req,res,limits) {
    if(!persistentLimit){
      for(const [group,key,max] of limits) limit(req,res,group,max,key);
      return;
    }
    const retry=await persistentLimit(limits);
    if (retry) {
      res.setHeader("Retry-After",String(retry));
      throw fault(429,"访问过于频繁，请稍后再试。");
    }
  }

  const secureMutation = (req) => {
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none")
      throw fault(403, "请从本站提交操作。");
    if (origin) {
      let accepted = false;
      try {
        const expected = env.ATLAS_ORIGIN
          ? new URL(env.ATLAS_ORIGIN).origin
          : null;
        const parsed = new URL(origin);
        accepted = expected
          ? parsed.origin === expected
          : parsed.host === req.headers.host;
      } catch {}
      if (!accepted) throw fault(403, "请从本站提交操作。");
    }
  };

  async function handle(req, res, route) {
    const method = req.method;
    const send = (data, status = 200) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    };
    if (method !== "GET" && method !== "HEAD") secureMutation(req);
    if (route.startsWith("/catalog/") && !admin)
      throw fault(404, "在线公共图鉴未启用。");
    const catalogRoute = route.startsWith("/catalog/");
    const mediaRoute =
      route.startsWith("/catalog/media/") ||
      route.startsWith("/media/") ||
      route.startsWith("/avatar/");
    if (access && mediaRoute) {
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      if (
        req.headers["sec-fetch-site"] === "cross-site" &&
        req.headers["sec-fetch-mode"] !== "navigate"
      ) {
        const key=clientIp(req);
        const minute=Math.floor(Date.now()/60000);
        // Record the first rejected embedding each minute without delaying the rejection.
        if(minute!==mediaDenialMinute){
          mediaDenialMinute=minute;
          lastMediaDenial="";
        }
        if(!lastMediaDenial){
          lastMediaDenial=key;
          void initialize().then(()=>recordMediaDenial(storage.pool,key)).catch(error=>{
            console.error("Media denial audit:",error.code || error.name);
          });
        }
        throw fault(403, "请在词光内访问媒体。");
      }
    }
    if (access && catalogRoute && !readCookie(req))
      throw fault(401, "请先登录。");
    await initialize();
    if (method === "GET" && route === "/session") {
      const { user } = await session(req);
      const mode = access
        ? await access.getMode()
        : registration
          ? env.ATLAS_INVITE_CODE
            ? "invite"
            : "open"
          : "closed";
      return send({
        user: user ? await account(user) : null,
        registration: mode !== "closed",
        managed: !!admin,
        invite: mode === "invite",
        capabilities: providers.flags,
      });
    }
    if (method === "POST" && (route === "/register" || route === "/login")) {
      await limitAccess(req,res,[["auth",clientIp(req),25]]);
      const input = await json(req);
      const name = trimmed(input.name, 65).toLowerCase();
      const password = typeof input.password === "string" ? input.password : "";
      if (
        !/^[a-z0-9][a-z0-9_.@+-]{2,63}$/.test(name) ||
        (!access && route === "/register" && name.length < 6)
      )
        throw fault(
          400,
          route === "/register"
            ? `用户名须为 ${access ? 3 : 6}–64 个字符，并以字母或数字开头。`
            : "请输入有效的用户名。",
        );
      if (password.length < 6 || password.length > 128)
        throw fault(400, "密码须为 6–128 个字符。");
      let user;
      if (route === "/register" && access) user = await access.register(input);
      else {
        user = access
          ? await access.findName(name)
          : await database()
              .prepare("SELECT * FROM users WHERE name=?")
              .get(name);
        if (route === "/register") {
          if (
            !registration ||
            (env.ATLAS_INVITE_CODE &&
              !timingSafeEqual(
                Buffer.from(hash(trimmed(input.invite, 512))),
                Buffer.from(hash(env.ATLAS_INVITE_CODE)),
              ))
          )
            throw fault(403, "注册需要有效的邀请码。");
          if (user) throw fault(409, "此用户名已被使用。");
          user = {
            id: randomUUID(),
            name,
            password: await hashPassword(password),
          };
          const result = await database()
            .prepare(
              "INSERT OR IGNORE INTO users (id,name,password) VALUES (?,?,?)",
            )
            .run(user.id, name, user.password);
          if (!result.changes) throw fault(409, "此用户名已被使用。");
        } else if (
          !(await verifyPassword(password, user?.password)) ||
          (access && !user.enabled)
        ) {
          throw fault(401, "用户名或密码不正确。");
        }
      }
      const previous = readCookie(req);
      const nextToken = randomBytes(32).toString("hex");
      const now = Date.now();
      if (access)
        user = await access.startSession(
          user,
          previous,
          hash(nextToken),
          now,
          now + 30 * DAY,
        );
      else
        await transaction(async () => {
          if (previous)
            await database()
              .prepare("DELETE FROM sessions WHERE token=?")
              .run(previous);
          await database()
            .prepare("DELETE FROM sessions WHERE expiry<=?")
            .run(now);
          await database()
            .prepare("INSERT INTO sessions VALUES (?,?,?)")
            .run(hash(nextToken), user.id, now + 30 * DAY);
        });
      cookie(res, nextToken, 30 * 86400, req);
      return send({ user: await account(user) });
    }
    const { user, token } = await session(req);
    if (method === "POST" && route === "/logout") {
      if (token)
        await database()
          .prepare("DELETE FROM sessions WHERE token=?")
          .run(token);
      cookie(res, "", 0, req);
      return send({});
    }
    if (!user) throw fault(401, "请先登录。");
    if (access && route === "/password" && method === "POST") {
      await limitAccess(req,res,[["password",clientIp(req),10],["password-account",user.id,8]]);
      const input = await json(req);
      const nextToken = randomBytes(32).toString("hex");
      const now = Date.now();
      const updated = await access.changePassword(
        user,
        token,
        input,
        hash(nextToken),
        now,
        now + 30 * DAY,
      );
      cookie(res, nextToken, 30 * 86400, req);
      return send({ user: await account(updated) });
    }
    if (user.must_change) throw fault(403, "请先修改初始密码。");
    if (access && route === "/preferences") {
      if (method === "PATCH") await limitAccess(req,res,[["preferences:account",user.id,180]]);
      return handlePreferences({pool:storage.pool,req,user,json,send,fault});
    }
    if (access && route === "/progress") {
      if (method === "PUT") await limitAccess(req,res,[["progress:account",user.id,180]]);
      return handleProgress({ pool:storage.pool, req, route, user, json, send, fault, catalogId:catalog.id });
    }
    if (access && (catalogRoute || mediaRoute)) {
      const group = mediaRoute
        ? "media"
        : route === "/catalog/index"
          ? "index"
          : "catalog";
      const limits = { media: [240, 600], index: [8, 24], catalog: [75, 200] }[
        group
      ];
      await limitAccess(req,res,[[group+":account",user.id,limits[0]],[group+":ip",clientIp(req),limits[1]]]);
    }
    if (await access?.manage(route, method, req, user, json, send)) return;
    if (await admin?.handle(req, res, route, user, send)) return;
    const owner = user.id;
    if (method === "POST" && route === "/profile") {
      const contentType = req.headers["content-type"] || "";
      if (!contentType.toLowerCase().startsWith("multipart/form-data;"))
        throw fault(400, "资料格式有误。");
      const payload = await body(req, MAX_AVATAR + 24_000);
      let form;
      try {
        form = await new Response(payload, {
          headers: { "Content-Type": contentType },
        }).formData();
      } catch {
        throw fault(400, "无法读取个人资料，请重试。");
      }

      if (form.get("owner") !== owner)
        throw fault(409, "账号已切换，请重新打开个人中心。");
      const nickname = form.get("nickname");
      const bio = form.get("bio");
      if (
        typeof nickname !== "string" ||
        nickname.length > 32 ||
        typeof bio !== "string" ||
        bio.length > 200
      ) {
        throw fault(400, "昵称最多 32 个字符，个人简介最多 200 个字符。");
      }
      const upload = form.get("avatar");
      const remove = form.get("removeAvatar") === "true";
      let asset = null;
      if (upload !== null) {
        if (
          typeof upload === "string" ||
          remove ||
          !upload.size ||
          upload.size > MAX_AVATAR
        ) {
          throw fault(400, "请选择一张不超过 2 MB 的图片。");
        }
        const bytes = Buffer.from(await upload.arrayBuffer());
        const mime = mediaType("img", bytes);
        if (!mime) throw fault(415, "头像仅支持 PNG、JPEG 或 WebP。");
        asset = { bytes, mime, version: hash(bytes).slice(0, 24) };
      }
      await transaction(async () => {
        await database()
          .prepare(
            `INSERT INTO profiles (owner, nickname, bio) VALUES (?, ?, ?)
            ON CONFLICT(owner) DO UPDATE SET nickname=excluded.nickname, bio=excluded.bio`,
          )
          .run(owner, nickname.trim(), bio.trim());
        if (asset || remove) {
          await database()
            .prepare(
              "UPDATE profiles SET avatar=?, avatar_mime=?, avatar_version=? WHERE owner=?",
            )
            .run(
              asset
                ? postgres
                  ? await postgres.put(
                      `avatar/${owner}`,
                      asset.mime,
                      asset.bytes,
                    )
                  : asset.bytes
                : null,
              asset?.mime ?? null,
              asset?.version ?? null,
              owner,
            );
        }
      });
      return send({ user: await account(user) });
    }

    const avatar = route.match(/^\/avatar\/([\da-f-]+)\/([\da-f]{24})$/);
    if (avatar && (method === "GET" || method === "HEAD")) {
      if (avatar[1] !== owner) throw fault(404, "找不到这个头像。");
      const result = await database()
        .prepare(
          "SELECT avatar, avatar_mime FROM profiles WHERE owner=? AND avatar_version=?",
        )
        .get(owner, avatar[2]);
      if (!result?.avatar) throw fault(404, "找不到这个头像。");
      res.setHeader("Content-Type", result.avatar_mime);
      const bytes = postgres
        ? await postgres.get(result.avatar)
        : Buffer.from(result.avatar);
      res.setHeader("Content-Length", bytes.byteLength);
      return res.end(method === "HEAD" ? undefined : bytes);
    }

    if (method === "GET" && route === "/saved")
      return send({
        owner,
        entries: await Promise.all((await list(owner, "saved")).map(present)),
      });
    if (method === "GET" && route === "/drafts")
      return send({
        owner,
        drafts: await Promise.all((await list(owner, "draft")).map(present)),
      });

    if (method === "POST" && route === "/import") {
      if (admin) throw fault(403, "请通过公共图鉴收藏词条，导入由管理员处理。");
      const input = await json(req);
      if (
        !Array.isArray(input.rows) ||
        input.rows.length < 1 ||
        input.rows.length > 50
      )
        throw fault(400, "每批可添加 1–50 个单词。");
      const requested = Array.isArray(input.generate)
        ? importStages.filter((kind) => input.generate.includes(kind))
        : [];
      const result = await transaction(async () => {
        let created = 0;
        let skipped = 0;
        for (const row of input.rows) {
          const word = trimmed(row?.word, 81);
          if (!/^[A-Za-z][A-Za-z0-9 .'’\-]{0,79}$/.test(word))
            throw fault(400, "请检查单词格式，每个词或短语最多 80 个字符。");
          const key = catalog.key(word);
          const saved = await byWord(owner, "saved", key);
          if (saved || (await byWord(owner, "draft", key))) {
            skipped++;
            continue;
          }
          const publicId = catalog.match(word);
          const pub = catalog.get(publicId);
          const id = randomUUID();
          const hint = trimmed(row.hint, 160);
          const level = trimmed(row.cefr);
          const topic = trimmed(row.topic);
          if (
            (level && !catalog.levels.includes(level)) ||
            (topic && !catalog.topics.includes(topic))
          )
            throw fault(400, "有单词使用了未知的难度或主题。");
          const entry = cleanEntry(
            { ...pub, cefr: level || pub?.cefr, topic: topic || pub?.topic },
            id,
            word,
            catalog,
          );
          const value = { entry, publicId, tasks: {}, hint, level, topic };
          await insert(owner, id, "draft", key, value);
          const kinds = requested.filter((kind) =>
            kind === "text"
              ? !pub || hint
              : !pub || hint || !(pub.m & mediaBits[kind]),
          );
          if (kinds.length) await queue(await get(owner, id, "draft"), kinds);
          created++;
        }
        return { created, skipped };
      });
      schedule();
      return send(result, 201);
    }
    if (method === "POST" && route === "/confirm") {
      const { drafts } = await json(req);
      if (!Array.isArray(drafts) || !drafts.length || drafts.length > 50)
        throw fault(400, "请选择 1–50 条草稿。");
      const ids = await transaction(async () => {
        const confirmed = [];
        for (const draft of drafts) {
          const item = await get(owner, trimmed(draft?.id), "draft");
          assertEditable(item, draft?.revision);
          const { entry, publicId, scene, hint, level, topic } = item.value;
          if (
            !entry.senses.length ||
            entry.ex.some((ex) => Boolean(ex.en) !== Boolean(ex.zh)) ||
            (entry.ex[1]?.en && !entry.ex[0]?.en)
          )
            throw fault(
              400,
              `${entry.w} 需要有释义，所填例句须同时有英文和译文。`,
            );
          const existing = await savedSource(item);
          const newId = existing?.id ?? randomUUID();
          const value = {
            entry: { ...entry, id: newId, ex: entry.ex.filter((ex) => ex.en) },
            publicId,
            scene,
            hint,
            level,
            topic,
            tasks: {},
          };
          if (existing) {
            for (const kind of mediaKinds) {
              if (!assetMatch(entry, existing.value.entry, kind))
                await dropAsset(newId, kind);
            }
            existing.value = value;
            await save(existing);
          } else await insert(owner, newId, "saved", item.word_key, value);
          await database()
            .prepare(
              "INSERT INTO assets SELECT ?,kind,mime,bytes FROM assets WHERE item=? ON CONFLICT(item,kind) DO UPDATE SET mime=excluded.mime,bytes=excluded.bytes",
            )
            .run(newId, item.id);
          await database()
            .prepare("DELETE FROM items WHERE id=? AND owner=?")
            .run(item.id, owner);
          confirmed.push(newId);
        }
        return confirmed;
      });
      return send({ ids });
    }

    const savedId = route.match(/^\/saved\/([\da-f-]+)\/edit$/)?.[1];
    if (method === "POST" && savedId) {
      const item = await get(owner, savedId, "saved");
      if (!item) throw fault(404, "找不到这条词条。");
      const existing = await byWord(owner, "draft", item.word_key);
      if (existing) return send({ id: existing.id });
      const id = randomUUID();
      await insert(owner, id, "draft", item.word_key, {
        ...item.value,
        entry: { ...item.value.entry, id },
        target: savedId,
        tasks: {},
      });
      return send({ id }, 201);
    }

    const draft = route.match(
      /^\/drafts\/([\da-f-]+)(?:\/(generate|img|uk|us|ex|ex2))?$/,
    );
    if (draft && ["PATCH", "PUT", "POST", "DELETE"].includes(method)) {
      const [, id, action] = draft;
      if (method === "PATCH" && !action) {
        const { entry, hint, revision } = await json(req);
        const item = await get(owner, id, "draft");
        assertEditable(item, revision);
        const next = cleanEntry(entry, id, item.value.entry.w, catalog);
        item.value.hint = trimmed(hint, 160);
        item.value.level = next.cefr;
        item.value.topic = next.topic;
        await transaction(async () => {
          await changeEntry(item, next);
          await save(item);
        });
        return send(await present(item));
      }
      if (method === "POST" && action === "generate") {
        if (admin) throw fault(403, "素材生成由管理员处理。");
        const { kinds, revision } = await json(req);
        const item = await get(owner, id, "draft");
        assertEditable(item, revision);
        const selected = Array.isArray(kinds)
          ? stages.filter((kind) => kinds.includes(kind))
          : [];
        if (!selected.length) throw fault(400, "请选择要重新生成的内容。");
        if (
          item.value.tasks.text?.state === "failed" &&
          item.value.entry.senses.length &&
          !selected.includes("text")
        ) {
          delete item.value.tasks.text;
        }
        await transaction(() => queue(item, selected));
        schedule();
        return send(await present(item));
      }
      if (method === "PUT" && mediaKinds.includes(action)) {
        const bytes = await body(req, MAX_ASSET);
        const item = await get(owner, id, "draft");
        assertEditable(item, Number(req.headers["x-atlas-revision"]));
        const mime = mediaType(action, bytes);
        if (!mime) throw fault(415, "请上传 PNG、JPEG、WebP 图片或 MP3 音频。");
        if (
          !fingerprint(item.value.entry, action) ||
          ((action === "ex" || action === "ex2") &&
            !exampleText(item.value.entry, action))
        ) {
          throw fault(400, "请先保存对应词条或例句。");
        }
        await transaction(async () => {
          await putAsset(id, action, mime, bytes);
          item.value.tasks[action] = { state: "ready" };
          await save(item);
        });
        return send(await present(item));
      }
      if (method === "DELETE" && !action) {
        const input = await json(req);
        assertEditable(await get(owner, id, "draft"), input.revision);
        await database()
          .prepare("DELETE FROM items WHERE owner=? AND id=? AND stage='draft'")
          .run(owner, id);
        return send({});
      }
    }

    const media = route.match(/^\/media\/([\da-f-]+)\/(img|uk|us|ex|ex2)$/);
    if (media && (method === "GET" || method === "HEAD")) {
      const asset = await database()
        .prepare(
          "SELECT mime, bytes FROM assets JOIN items ON items.id=assets.item WHERE items.owner=? AND assets.item=? AND assets.kind=?",
        )
        .get(owner, media[1], media[2]);
      let bytes;
      let mime = asset?.mime;
      if (asset) {
        bytes = postgres
          ? await postgres.get(asset.bytes)
          : Buffer.from(asset.bytes);
      } else if (storage) {
        const item =
          (await get(owner, media[1], "draft")) ??
          (await get(owner, media[1], "saved"));
        const original = item && (await source(item, media[2]));
        if (original?.publicId) {
          bytes = await storage.getBundled(original.publicId, media[2]);
          mime = media[2] === "img" ? "image/webp" : "audio/mpeg";
        }
      }
      if (!bytes) throw fault(404, "找不到这项素材。");
      const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
      let start = 0;
      let end = bytes.length - 1;
      res.setHeader("Accept-Ranges", "bytes");
      if (req.headers.range) {
        if (range && (range[1] || range[2])) {
          start = range[1]
            ? Number(range[1])
            : Math.max(0, bytes.length - Number(range[2]));
          if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
        }
        if (!range || (!range[1] && !range[2]) || start > end) {
          res.setHeader("Content-Range", `bytes */${bytes.length}`);
          return send({ error: "音频范围无效。" }, 416);
        }
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
      }
      const payload = bytes.subarray(start, end + 1);
      res.setHeader("Content-Type", mime);
      res.setHeader("Content-Length", payload.length);
      return res.end(method === "HEAD" ? undefined : payload);
    }
    throw fault(404, "找不到这个请求。");
  }

  return {
    start() {
      void initialize().catch((error) =>
        console.error("Personal library startup:", error.code || error.name),
      );
      void admin
        ?.start()
        .catch((error) =>
          console.error("Atlas catalog startup:", error.code || error.name),
        );
    },
    async stop() {
      closed = true;
      db?.close();
      admin?.stop();
      await storage?.close();
    },
    middleware(req, res, next) {
      const pathname = req.url?.split("?")[0] ?? "";
      if (access) {
        let path;
        try {
          path = decodeURIComponent(
            new URL(req.url ?? "/", "http://localhost").pathname,
          );
        } catch {
          return res.writeHead(400).end();
        }
        if (path === `${base}sw.js` && req.method === "GET") {
          const worker = production ? "dist/sw.js" : "public/sw.js";
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Content-Type", "text/javascript; charset=utf-8");
          return res.end(
            "self.ATLAS_MANAGED = true;\n" +
              readFileSync(resolve(root, worker), "utf8"),
          );
        }
        if (
          path.startsWith(base) &&
          /^(?:(?:public|dist)\/)?(?:atlas|local)(?:\/|$)/i.test(
            path.slice(base.length),
          )
        )
          return res.writeHead(404, { "Cache-Control": "no-store" }).end();
      }
      if (!pathname.startsWith(prefix + "/")) return next();
      res.setHeader("Cache-Control", "private, no-store");
      // Older service workers also refuse to store a response that varies on everything.
      res.setHeader("Vary", "*");
      res.setHeader("X-Content-Type-Options", "nosniff");
      void handle(req, res, pathname.slice(prefix.length)).catch((error) => {
        if (res.writableEnded || res.destroyed) return;
        if (!error.status)
          console.error(
            "Personal library request failed:",
            error.code || error.name,
          );
        res.statusCode = error.status || 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: error.status
              ? error.message
              : "个人词库暂时不可用，请稍后再试。",
          }),
        );
      });
    },
  };
}
