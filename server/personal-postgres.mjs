import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function createPersonalPostgres(storage, filename) {
  const context = new AsyncLocalStorage();
  const lock = 851843;
  const transaction = (run) =>
    storage.transaction((client) => context.run(client, run), lock);
  const connection = () => context.getStore() || storage.pool;
  const translate = (sql) => {
    let index = 0;
    const withoutIgnore = sql.replace("INSERT OR IGNORE", "INSERT");
    return (
      withoutIgnore
        .replaceAll("?", () => `$${++index}`)
        .replace(
          /\b(users|profiles|sessions|items|assets|usage)\b/g,
          "word_atlas_personal.$1",
        )
        .replace(
          "word_atlas_personal.usage.count+excluded.count",
          "usage.count+excluded.count",
        )
        .replace(
          /json_each\(word_atlas_personal\.items\.data, '\$\.tasks'\) WHERE json_extract\(value, '\$\.state'\)='queued'/,
          "jsonb_each((items.data::jsonb)->'tasks') WHERE value->>'state'='queued'",
        ) + (withoutIgnore !== sql ? " ON CONFLICT DO NOTHING" : "")
    );
  };
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const put = async (prefix, mime, bytes) => {
    const key = `personal/${prefix}/${digest(bytes)}`;
    await storage.put(key, mime, bytes);
    return key;
  };
  let initializing;
  return {
    transaction,
    prepare(sql) {
      const statement = translate(sql);
      return {
        async get(...params) {
          return (await connection().query(statement, params)).rows[0];
        },
        async all(...params) {
          return (await connection().query(statement, params)).rows;
        },
        async run(...params) {
          return {
            changes: (await connection().query(statement, params)).rowCount,
          };
        },
      };
    },
    put,
    get: (key) => storage.get(key),
    ready() {
      return (initializing ??= transaction(async () => {
        const db = connection();
        await db.query(`
          CREATE SCHEMA IF NOT EXISTS word_atlas_personal;
          CREATE TABLE IF NOT EXISTS word_atlas_personal.settings (key text PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS word_atlas_personal.users (id text PRIMARY KEY, name text UNIQUE NOT NULL, password text NOT NULL);
          CREATE TABLE IF NOT EXISTS word_atlas_personal.profiles (
            owner text PRIMARY KEY REFERENCES word_atlas_personal.users(id) ON DELETE CASCADE,
            nickname text NOT NULL DEFAULT '', bio text NOT NULL DEFAULT '',
            avatar text, avatar_mime text, avatar_version text
          );
          CREATE TABLE IF NOT EXISTS word_atlas_personal.sessions (token text PRIMARY KEY, owner text NOT NULL REFERENCES word_atlas_personal.users(id), expiry bigint NOT NULL);
          CREATE TABLE IF NOT EXISTS word_atlas_personal.items (
            id text PRIMARY KEY, owner text NOT NULL REFERENCES word_atlas_personal.users(id), stage text NOT NULL,
            word_key text NOT NULL, updated bigint NOT NULL, data text NOT NULL, revision integer NOT NULL DEFAULT 1, UNIQUE(owner, stage, word_key)
          );
          CREATE TABLE IF NOT EXISTS word_atlas_personal.assets (
            item text NOT NULL REFERENCES word_atlas_personal.items(id) ON DELETE CASCADE,
            kind text NOT NULL, mime text NOT NULL, bytes text NOT NULL, PRIMARY KEY(item, kind)
          );
          CREATE TABLE IF NOT EXISTS word_atlas_personal.user_preferences (
            owner text PRIMARY KEY REFERENCES word_atlas_personal.users(id) ON DELETE CASCADE,
            preferences jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS word_atlas_personal.rate_windows (
            scope text NOT NULL, subject text NOT NULL, minute bigint NOT NULL, hits int NOT NULL,
            PRIMARY KEY(scope,subject,minute)
          );
          CREATE INDEX IF NOT EXISTS rate_windows_minute ON word_atlas_personal.rate_windows(minute);
          CREATE TABLE IF NOT EXISTS word_atlas_personal.rate_events (
            scope text NOT NULL, subject text NOT NULL, minute bigint NOT NULL,
            PRIMARY KEY(scope,subject,minute)
          );
          CREATE INDEX IF NOT EXISTS rate_events_minute ON word_atlas_personal.rate_events(minute);
          CREATE TABLE IF NOT EXISTS word_atlas_personal.learning_progress (
            owner text NOT NULL REFERENCES word_atlas_personal.users(id) ON DELETE CASCADE,
            dataset text NOT NULL, progress jsonb NOT NULL, revision integer NOT NULL DEFAULT 1,
            mutation_id text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY(owner,dataset)
          );
          ALTER TABLE word_atlas_personal.learning_progress
            ADD COLUMN IF NOT EXISTS recent_mutations text[] NOT NULL DEFAULT ARRAY[]::text[];
          CREATE TABLE IF NOT EXISTS word_atlas_personal.usage (
            owner text NOT NULL, day integer NOT NULL, count integer NOT NULL, PRIMARY KEY(owner,day)
          );
        `);
        if (
          !existsSync(filename) ||
          (
            await db.query(
              "SELECT 1 FROM word_atlas_personal.settings WHERE key='sqlite-migration-v1'",
            )
          ).rowCount
        )
          return;
        const old = new DatabaseSync(filename, { readOnly: true });
        try {
          old.exec("BEGIN");
          for (const row of old.prepare("SELECT * FROM users").iterate())
            await db.query(
              "INSERT INTO word_atlas_personal.users (id,name,password) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING",
              [row.id, row.name, row.password],
            );
          for (const row of old.prepare("SELECT * FROM profiles").iterate()) {
            const key = row.avatar
              ? await put(
                  `avatar/${row.owner}`,
                  row.avatar_mime,
                  Buffer.from(row.avatar),
                )
              : null;
            await db.query(
              "INSERT INTO word_atlas_personal.profiles VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
              [
                row.owner,
                row.nickname,
                row.bio,
                key,
                row.avatar_mime,
                row.avatar_version,
              ],
            );
          }
          for (const row of old
            .prepare("SELECT * FROM sessions WHERE expiry>?")
            .iterate(Date.now()))
            await db.query(
              "INSERT INTO word_atlas_personal.sessions VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
              [row.token, row.owner, row.expiry],
            );
          for (const row of old.prepare("SELECT * FROM items").iterate())
            await db.query(
              "INSERT INTO word_atlas_personal.items VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
              [
                row.id,
                row.owner,
                row.stage,
                row.word_key,
                row.updated,
                row.data,
                row.revision,
              ],
            );
          for (const row of old.prepare("SELECT * FROM assets").iterate()) {
            const key = await put(
              `item/${row.item}/${row.kind}`,
              row.mime,
              Buffer.from(row.bytes),
            );
            await db.query(
              "INSERT INTO word_atlas_personal.assets VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
              [row.item, row.kind, row.mime, key],
            );
          }
          await db.query(
            "INSERT INTO word_atlas_personal.settings VALUES ('sqlite-migration-v1')",
          );
        } finally {
          old.close();
        }
      }).catch((error) => {
        initializing = undefined;
        throw error;
      }));
    },
  };
}
