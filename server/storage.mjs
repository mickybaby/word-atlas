import pg from "pg";
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export function createStorage(env) {
  if (!env.ATLAS_DATABASE_URL) return null;
  const pool = new pg.Pool({
    connectionString: env.ATLAS_DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
  pool.on("error", (error) =>
    console.error("PostgreSQL idle connection:", error.code || error.name),
  );
  const bucket = env.ATLAS_S3_BUCKET || "word-atlas";
  const s3 =
    env.ATLAS_S3_ENDPOINT && env.ATLAS_S3_ACCESS_KEY && env.ATLAS_S3_SECRET_KEY
      ? new S3Client({
          endpoint: env.ATLAS_S3_ENDPOINT,
          region: env.ATLAS_S3_REGION || "us-east-1",
          forcePathStyle: true,
          credentials: {
            accessKeyId: env.ATLAS_S3_ACCESS_KEY,
            secretAccessKey: env.ATLAS_S3_SECRET_KEY,
          },
          requestChecksumCalculation: "WHEN_REQUIRED",
          responseChecksumValidation: "WHEN_REQUIRED",
        })
      : null;
  const send = (command) => {
    if (!s3)
      throw Object.assign(new Error("RustFS 尚未配置。"), { status: 503 });
    return s3.send(command, { abortSignal: AbortSignal.timeout(30000) });
  };
  async function read(work) {
    try {
      return await work();
    } catch (error) {
      if (error.status) throw error;
      if (error.name === "NoSuchKey")
        throw Object.assign(new Error("RustFS 中找不到这项素材。"), {
          status: 404,
        });
      console.error("RustFS read failed:", error.code || error.name);
      throw Object.assign(new Error("暂时无法从 RustFS 读取素材。"), {
        status: 502,
      });
    }
  }
  let bucketReady;
  function ensureBucket() {
    return (bucketReady ??= (async () => {
      try {
        await send(new HeadBucketCommand({ Bucket: bucket }));
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 404) throw error;
        try {
          await send(new CreateBucketCommand({ Bucket: bucket }));
        } catch (createError) {
          if (createError.name !== "BucketAlreadyOwnedByYou") throw createError;
        }
      }
    })().catch((error) => {
      bucketReady = undefined;
      throw error;
    }));
  }
  const get = (key) =>
    read(async () => {
      const value = await send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      return Buffer.from(await value.Body.transformToByteArray());
    });
  return {
    pool,
    async transaction(fn, lock) {
      const client = await pool.connect();
      let broken;
      const onError = (error) => {
        broken = error;
      };
      client.on("error", onError);
      try {
        await client.query("BEGIN");
        if (lock)
          await client.query("SELECT pg_advisory_xact_lock($1)", [lock]);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.removeListener("error", onError);
        client.release(broken);
      }
    },
    async put(key, mime, bytes) {
      await ensureBucket();
      await send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          ContentType: mime,
          Body: bytes,
        }),
      );
    },
    get,
    async getBundled(id, kind) {
      // Personal copies can still refer to the original after the public entry is edited or withdrawn.
      const prefix = `bundled/${id}/${kind}/`;
      const { Contents = [] } = await read(() =>
        send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            Delimiter: "/",
          }),
        ),
      );
      const original = Contents.find(({ Key }) =>
        /^[a-f0-9]{64}$/.test(Key?.slice(prefix.length) ?? ""),
      );
      return original ? get(original.Key) : null;
    },
    ensureBucket,
    async close() {
      s3?.destroy();
      await pool.end();
    },
  };
}
