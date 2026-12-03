import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createStorage } from "../server/storage.mjs";

const storage = createStorage(process.env);
if (!storage) throw new Error("Set ATLAS_DATABASE_URL and ATLAS_S3_*.");
const source = new URL("../public/atlas/", import.meta.url);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
let cursor = "";
let confirmed = 0;
let failed = 0;

async function file(kind, id, thumbnail = false) {
  const name =
    kind === "img"
      ? `${thumbnail ? "thumb" : "img"}/${id}.webp`
      : `audio/${kind}/${id}.mp3`;
  return readFile(fileURLToPath(new URL(name, source)));
}

async function copy(row) {
  const mime = row.kind === "img" ? "image/webp" : "audio/mpeg";
  const bytes = await file(row.kind, row.bundled);
  const prefix = `bundled/${row.bundled}/${row.kind}`;
  const key = `${prefix}/${hash(bytes)}`;
  await storage.put(key, mime, bytes);
  const asset = { key, mime, bundled: row.bundled };
  if (row.kind === "img") {
    try {
      const thumbnail = await file(row.kind, row.bundled, true);
      asset.thumb = `${prefix}/thumb/${hash(thumbnail)}`;
      await storage.put(asset.thumb, mime, thumbnail);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return { ...row, asset };
}

try {
  await storage.ensureBucket();
  const {
    rows: [initial],
  } = await storage.pool.query(`
    SELECT count(*) FILTER (WHERE a.value ? 'key')::int AS migrated, count(*)::int AS total
    FROM word_atlas.entries e CROSS JOIN LATERAL jsonb_each(e.assets) a
    WHERE a.value ? 'bundled'`);
  confirmed = initial.migrated;
  console.log(`RustFS 迁移开始，已迁移 ${confirmed} / ${initial.total} 项`);
  for (;;) {
    const { rows } = await storage.pool.query(
      `
      SELECT e.id, a.key kind, a.value->>'bundled' bundled
      FROM word_atlas.entries e CROSS JOIN LATERAL jsonb_each(e.assets) a
      WHERE e.id>$1 AND a.value ? 'bundled' AND NOT a.value ? 'key'
        AND e.id IN (
          SELECT id FROM word_atlas.entries
          WHERE id>$1 AND EXISTS(SELECT 1 FROM jsonb_each(assets) t WHERE t.value ? 'bundled' AND NOT t.value ? 'key')
          ORDER BY id LIMIT 90
        )
      ORDER BY e.id,a.key`,
      [cursor],
    );
    if (!rows.length) break;
    cursor = rows.at(-1).id;
    const copied = [];
    let position = 0;
    await Promise.all(
      Array.from({ length: 36 }, async () => {
        while (position < rows.length) {
          const row = rows[position++];
          try {
            copied.push(await copy(row));
          } catch (error) {
            failed++;
            if (failed <= 10)
              console.error(
                "RustFS media migration:",
                row.id,
                row.kind,
                error.code || error.name,
              );
          }
        }
      }),
    );
    if (copied.length) {
      const {
        rows: [summary],
      } = await storage.transaction(
        (db) =>
          db.query(
            `
        WITH incoming AS (
          SELECT t.id, t.kind, t.bundled, t.asset
          FROM jsonb_to_recordset($1) AS t(id text, kind text, bundled text, asset jsonb)
        ), changes AS (
          SELECT e.id, jsonb_object_agg(t.kind,t.asset) AS assets, count(*) AS count
          FROM incoming t JOIN word_atlas.entries e ON e.id=t.id
          WHERE e.assets->t.kind->>'bundled'=t.bundled AND NOT (e.assets->t.kind) ? 'key'
          GROUP BY e.id
        ), updated AS (
          UPDATE word_atlas.entries e SET assets=e.assets || c.assets
          FROM changes c WHERE e.id=c.id RETURNING c.count
        )
        SELECT COALESCE(sum(count),0)::int AS migrated FROM updated`,
            [JSON.stringify(copied)],
          ),
        851842,
      );
      confirmed += summary.migrated;
    }
    console.log(
      `RustFS 已迁移 ${confirmed} / ${initial.total} 项，失败 ${failed} 项`,
    );
  }
  if (failed) process.exitCode = 1;
} finally {
  await storage.close();
}
