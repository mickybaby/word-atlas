const table = "word_atlas_personal.user_preferences";
const oneOf =
  (...options) =>
  (value) =>
    options.includes(value);
const bool = (value) => typeof value === "boolean";
const number =
  (min, max, integer = false) =>
  (value) =>
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max &&
    (!integer || Number.isInteger(value));
const rules = {
  accent: oneOf("uk", "us"),
  autoplay: bool,
  dailyNew: number(0, 100, true),
  retention: number(0.7, 0.97),
  theme: oneOf("system", "light", "dark"),
  sfx: bool,
  spell: bool,
  startLevel: number(0, 5, true),
  onboarded: bool,
  dataset: oneOf("open", "personal"),
  ambience: oneOf(
    "off",
    "stars",
    "rain",
    "sea",
    "forest",
    "fire",
    "voyage",
    "cafe",
  ),
  ambienceVolume: number(0, 1),
  splash: bool,
  atlasView: oneOf("grid", "list", "galaxy"),
  galaxyHelloSeen: bool,
  splashSeenDay: (value) =>
    typeof value === "string" && /^(?:\d{4}-\d{2}-\d{2})?$/.test(value),
};

export async function handlePreferences({
  pool,
  req,
  user,
  json,
  send,
  fault,
}) {
  const url = new URL(req.url, "http://localhost");
  if (url.searchParams.get("owner") !== user.id)
    throw fault(409, "账号已切换，请重新打开页面。");
  if (req.method === "GET") {
    const { rows } = await pool.query(
      `SELECT preferences FROM ${table} WHERE owner=$1`,
      [user.id],
    );
    return send({ preferences: rows[0]?.preferences || {} });
  }
  if (req.method !== "PATCH") throw fault(405, "不支持此操作。");
  const patch = await json(req, 4096);
  const fields = Object.entries(patch);
  if (
    !fields.length ||
    fields.some(
      ([key, value]) => !Object.hasOwn(rules, key) || !rules[key](value),
    )
  )
    throw fault(400, "偏好设置格式有误。");
  const { rows } = await pool.query(
    `INSERT INTO ${table}(owner,preferences) VALUES ($1,$2)
    ON CONFLICT(owner) DO UPDATE SET preferences=user_preferences.preferences || excluded.preferences, updated_at=now()
    RETURNING preferences`,
    [user.id, patch],
  );
  return send(rows[0]);
}
