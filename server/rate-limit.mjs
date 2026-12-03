import { createHash } from "node:crypto";
const counts = "word_atlas_personal.rate_windows";
const audit = "word_atlas_personal.rate_events";

export function recordMediaDenial(pool, key) {
  const subject = createHash("sha256").update(key).digest("hex");
  return pool.query(
    `INSERT INTO ${audit}(scope,subject,minute)
    VALUES ('media:cross-site', $1, floor(extract(epoch FROM statement_timestamp())/60)::bigint)
    ON CONFLICT DO NOTHING`,
    [subject],
  );
}

export function createRateLimiter(pool) {
  let nextSweep = 0;
  return async (limits) => {
    const records = limits.map(([scope, key, max]) => ({
      scope,
      subject: createHash("sha256").update(key).digest("hex"),
      ceiling: max,
    }));
    const {
      rows: [result],
    } = await pool.query(
      `
      WITH clock AS (SELECT floor(extract(epoch FROM statement_timestamp())/60)::bigint AS minute),
      rules AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(scope text,subject text,ceiling int)),
      counted AS (
        INSERT INTO ${counts}(scope,subject,minute,hits)
        SELECT r.scope,r.subject,c.minute,1 FROM rules r CROSS JOIN clock c ORDER BY r.scope,r.subject
        ON CONFLICT(scope,subject,minute) DO UPDATE SET hits=LEAST(rate_windows.hits::bigint+1,2147483647)::int
        RETURNING scope,subject,minute,hits
      ), exceeded AS (
        SELECT c.* FROM counted c JOIN rules r USING(scope,subject) WHERE c.hits>r.ceiling
      ), reported AS (
        INSERT INTO ${audit}(scope,subject,minute)
        SELECT x.scope,x.subject,x.minute FROM exceeded x JOIN rules r USING(scope,subject)
        WHERE x.hits=r.ceiling+1 ON CONFLICT DO NOTHING
      )
      SELECT EXISTS(SELECT 1 FROM exceeded) AS exceeded,
        GREATEST(1,ceil((minute+1)*60-extract(epoch FROM statement_timestamp())))::int AS retry
      FROM clock
    `,
      [JSON.stringify(records)],
    );
    if (Date.now() >= nextSweep) {
      nextSweep = Date.now() + 3600000;
      void pool
        .query(
          `
        DELETE FROM ${counts} WHERE minute<floor(extract(epoch FROM now())/60)-1440;
        DELETE FROM ${audit} WHERE minute<floor(extract(epoch FROM now())/60)-43200;
      `,
        )
        .catch((error) =>
          console.error("Rate-limit cleanup:", error.code || error.name),
        );
    }
    return result.exceeded ? result.retry : 0;
  };
}
