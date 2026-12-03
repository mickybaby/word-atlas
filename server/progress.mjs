const table = "word_atlas_personal.learning_progress";
const response = (row) =>
  row ?? {
    revision: 0,
    progress: null,
    mutation_id: null,
    recent_mutations: [],
  };
const validObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

export async function handleProgress({
  pool,
  req,
  route,
  user,
  json,
  send,
  fault,
  catalogId,
}) {
  const url = new URL(req.url, "http://localhost");
  const dataset = url.searchParams.get("dataset");
  if (dataset !== catalogId && dataset !== `account-${user.id}`)
    throw fault(400, "无效的学习词库。");
  if (url.searchParams.get("owner") !== user.id)
    throw fault(409, "账号已切换，请重新打开页面。");
  const get = async () =>
    (
      await pool.query(
        `SELECT revision,progress,mutation_id,recent_mutations FROM ${table} WHERE owner=$1 AND dataset=$2`,
        [user.id, dataset],
      )
    ).rows[0];
  if (req.method === "GET") return send(response(await get()));
  if (req.method !== "PUT") throw fault(405, "不支持此操作。");
  const { progress, revision, mutationId } = await json(req, 6 * 1024 * 1024);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision >= 2147483647 ||
    typeof mutationId !== "string" ||
    !/^[0-9a-f-]{36}$/.test(mutationId) ||
    !validObject(progress) ||
    progress.version !== 2 ||
    progress.datasetId !== dataset ||
    !validObject(progress.cards) ||
    !validObject(progress.days) ||
    !Array.isArray(progress.bookmarks) ||
    !Array.isArray(progress.mistakes) ||
    !Array.isArray(progress.typing) ||
    (progress.session !== null && !validObject(progress.session))
  )
    throw fault(400, "学习记录格式有误。");
  const args = [user.id, dataset, progress, mutationId];
  const { rows } =
    revision === 0
      ? await pool.query(
          `INSERT INTO ${table}(owner,dataset,progress,mutation_id,recent_mutations) VALUES ($1,$2,$3,$4,ARRAY[$4]::text[])
        ON CONFLICT DO NOTHING RETURNING revision,progress,mutation_id,recent_mutations`,
          args,
        )
      : await pool.query(
          `UPDATE ${table} SET progress=$3, mutation_id=$4, revision=revision+1,updated_at=now(),
          recent_mutations=recent_mutations[GREATEST(cardinality(recent_mutations)-62,1):] || $4::text
        WHERE owner=$1 AND dataset=$2 AND revision=$5 RETURNING revision,progress,mutation_id,recent_mutations`,
          [...args, revision],
        );
  if (rows[0]) return send(rows[0]);
  const latest = await get();
  if (
    latest &&
    (latest.mutation_id === mutationId ||
      latest.recent_mutations.includes(mutationId))
  )
    return send(latest);
  throw fault(409, "学习记录已在其他设备更新，正在合并。");
}
