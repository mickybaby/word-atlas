import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const schema = "word_atlas_personal";
const users = `${schema}.users`;
const profiles = `${schema}.profiles`;
const sessions = `${schema}.sessions`;
const modes = ["closed", "invite", "open"];
const roles = ["admin", "member", "user"];
const accessLock = 851844;

function authError(status, message) {
  return Object.assign(new Error(message), { status });
}
const fail = (status, message) => {
  throw authError(status, message);
};
const text = (value) => (typeof value === "string" ? value : "");
const strongPassword = (value) => {
  if (typeof value !== "string" || value.length < 8 || value.length > 128)
    fail(400, "新密码须为 8–128 个字符。");
  return value;
};
export async function hashPassword(value) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + (await derive(value, salt, 64)).toString("hex");
}
export async function verifyPassword(value, stored) {
  if (typeof value !== "string" || value.length < 6 || value.length > 128)
    return false;
  const [salt, secret] = stored?.split(":") ?? [
    "unknown-user-salt",
    "0".repeat(128),
  ];
  if (!/^[a-f0-9]{128}$/.test(secret ?? "")) return false;
  const guess = await derive(value, salt, 64);
  return timingSafeEqual(guess, Buffer.from(secret, "hex")) && Boolean(stored);
}

export function createAccess(storage, env, production) {
  const { pool } = storage;
  const transact = (fn) => storage.transaction(fn, accessLock);
  const getMode = async (db = pool) =>
    (await db.query(`SELECT mode FROM ${schema}.registration WHERE singleton`))
      .rows[0].mode;
  const getUser = async (id, db = pool) =>
    (await db.query(`SELECT * FROM ${users} WHERE id=$1`, [id])).rows[0];
  const findName = async (name, db = pool) =>
    (await db.query(`SELECT * FROM ${users} WHERE name=$1`, [name])).rows[0];
  const endOtherSessions = (db, id) =>
    db.query(`DELETE FROM ${sessions} WHERE owner=$1`, [id]);
  const requireAdmin = async (db, actor) => {
    const user = await getUser(actor.id, db);
    if (!user?.enabled || user.role !== "admin" || user.must_change)
      fail(403, "需要管理员权限。");
  };

  async function ready() {
    await transact(async (db) => {
      await db.query(`
        ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user' CHECK(role IN ('admin','member','user'));
        ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
        ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS must_change boolean NOT NULL DEFAULT false;
        ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS created_at timestamptz;
        ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'existing';
        CREATE TABLE IF NOT EXISTS ${schema}.registration (
          singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), mode text NOT NULL CHECK(mode IN ('closed','invite','open'))
        );
        INSERT INTO ${schema}.registration VALUES (true,'closed') ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS ${schema}.invites (
          id text PRIMARY KEY, code text UNIQUE NOT NULL, note text NOT NULL,
          max_uses int NOT NULL CHECK(max_uses BETWEEN 1 AND 10000),
          used int NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL,
          revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS ${schema}.invite_uses (
          invite_id text NOT NULL REFERENCES ${schema}.invites(id),
          user_id text NOT NULL UNIQUE REFERENCES ${users}(id),
          used_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY(invite_id,user_id)
        );
      `);
      const migrated = await db.query(
        `INSERT INTO ${schema}.settings VALUES ('account-roles-v1') ON CONFLICT DO NOTHING`,
      );
      if (migrated.rowCount && env.ATLAS_ADMIN_USER_ID) {
        await db.query(`UPDATE ${users} SET role='admin' WHERE id=$1`, [
          env.ATLAS_ADMIN_USER_ID,
        ]);
      }
      const name = "admin";
      const password =
        env.ATLAS_INITIAL_ADMIN_PASSWORD || (production ? "" : "123456");
      const existing = await findName(name, db);
      const productionPassword = () => {
        if (
          !env.ATLAS_INITIAL_ADMIN_PASSWORD ||
          password === "123456" ||
          password.length < 12 ||
          password.length > 128
        )
          throw new Error(
            "ATLAS_INITIAL_ADMIN_PASSWORD must be 12–128 characters and differ from the development password.",
          );
      };
      if (!existing && password) {
        if (production) productionPassword();
        else if (password.length < 6 || password.length > 128)
          throw new Error(
            "ATLAS_INITIAL_ADMIN_PASSWORD must be 6–128 characters in development.",
          );
        await db.query(
          `INSERT INTO ${users}(id,name,password,role,must_change,source,created_at)
          VALUES ($1,$2,$3,'admin',true,'bootstrap',now())`,
          [randomUUID(), name, await hashPassword(password)],
        );
      } else if (
        production &&
        existing?.source === "bootstrap" &&
        existing.must_change &&
        (await verifyPassword("123456", existing.password))
      ) {
        productionPassword();
        await db.query(`UPDATE ${users} SET password=$2 WHERE id=$1`, [
          existing.id,
          await hashPassword(password),
        ]);
        await endOtherSessions(db, existing.id);
      }
      const adminCount = await db.query(
        `SELECT 1 FROM ${users} WHERE role='admin' AND enabled LIMIT 1`,
      );
      if (!adminCount.rowCount)
        throw new Error(
          "Set ATLAS_INITIAL_ADMIN_PASSWORD to initialize an administrator.",
        );
    });
  }

  function username(value) {
    const name = text(value).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_.@+-]{2,63}$/.test(name))
      fail(400, "用户名须为 3–64 个字符，并以字母或数字开头。");
    return name;
  }

  async function insertUser(db, { name, password, role, mustChange, source }) {
    const { rows } = await db.query(
      `INSERT INTO ${users}(id,name,password,role,must_change,source,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,now()) ON CONFLICT(name) DO NOTHING RETURNING *`,
      [randomUUID(), name, password, role, mustChange, source],
    );
    if (!rows.length) fail(409, "此用户名已被使用。");
    return rows[0];
  }

  async function register(input) {
    const name = username(input.name);
    const password = await hashPassword(strongPassword(input.password));
    return transact(async (db) => {
      const mode = await getMode(db);
      if (mode === "closed") fail(403, "注册当前已关闭。");
      let invite;
      if (mode === "invite") {
        const code = text(input.invite).trim().toUpperCase();
        if (code.length > 64) fail(400, "邀请码无效、已过期或已用完。");
        const { rows } = await db.query(
          `UPDATE ${schema}.invites SET used=used+1
          WHERE code=$1 AND revoked_at IS NULL AND expires_at>now() AND used<max_uses RETURNING id`,
          [code],
        );
        invite = rows[0];
        if (!invite) fail(400, "邀请码无效、已过期或已用完。");
      }
      const user = await insertUser(db, {
        name,
        password,
        role: "user",
        mustChange: false,
        source: mode,
      });
      if (invite)
        await db.query(
          `INSERT INTO ${schema}.invite_uses(invite_id,user_id) VALUES($1,$2)`,
          [invite.id, user.id],
        );
      return user;
    });
  }

  async function startSession(user, oldToken, newToken, now, expiry) {
    return transact(async (db) => {
      const active = await getUser(user.id, db);
      if (!active?.enabled || active.password !== user.password)
        fail(401, "用户名或密码不正确。");
      if (oldToken)
        await db.query(`DELETE FROM ${sessions} WHERE token=$1`, [oldToken]);
      await db.query(`DELETE FROM ${sessions} WHERE expiry<=$1`, [now]);
      await db.query(`INSERT INTO ${sessions} VALUES ($1,$2,$3)`, [
        newToken,
        active.id,
        expiry,
      ]);
      return active;
    });
  }

  async function changePassword(user, token, input, newToken, now, expiry) {
    const password = strongPassword(input.password);
    const snapshot = await getUser(user.id);
    if (!snapshot?.enabled) fail(401, "请重新登录。");
    const initial = snapshot.must_change;
    if (
      !initial &&
      !(await verifyPassword(input.currentPassword, snapshot.password))
    )
      fail(400, "当前密码不正确。");
    if (await verifyPassword(password, snapshot.password))
      fail(400, "新密码须与当前密码不同。");
    const hashed = await hashPassword(password);
    return transact(async (db) => {
      const active = await getUser(user.id, db);
      const validSession = await db.query(
        `SELECT 1 FROM ${sessions} WHERE token=$1 AND owner=$2 AND expiry>$3`,
        [token, user.id, now],
      );
      if (
        !active?.enabled ||
        !validSession.rowCount ||
        active.password !== snapshot.password
      )
        fail(401, "账号状态已更新，请重新登录。");
      const result = await db.query(
        `UPDATE ${users} SET password=$2,must_change=false WHERE id=$1 RETURNING *`,
        [user.id, hashed],
      );
      await endOtherSessions(db, user.id);
      await db.query(`INSERT INTO ${sessions} VALUES ($1,$2,$3)`, [
        newToken,
        user.id,
        expiry,
      ]);
      return result.rows[0];
    });
  }

  async function manage(route, method, req, actor, json, send) {
    if (!/^\/admin\/(users|registration|invites)(?:\/|$)/.test(route))
      return false;
    if (!actor) fail(401, "请先登录。");
    if (actor.role !== "admin") fail(403, "需要管理员权限。");
    const query = new URL(req.url, "http://localhost").searchParams;
    if (route === "/admin/users" && method === "GET") {
      const page = Math.max(
        1,
        Math.min(10000, Math.floor(Number(query.get("page")) || 1)),
      );
      const args = [
        text(query.get("q")).trim().slice(0, 64),
        query.get("role") || "",
        query.get("status") || "",
      ];
      const where = `FROM ${users} u LEFT JOIN ${profiles} p ON p.owner=u.id
        WHERE ($1='' OR strpos(lower(u.name),lower($1))>0 OR strpos(lower(p.nickname),lower($1))>0)
        AND ($2='' OR u.role=$2) AND ($3='' OR u.enabled=($3='enabled'))`;
      const [result, count] = await Promise.all([
        pool.query(
          `SELECT u.id,u.name,u.role,u.enabled,u.source,u.created_at,p.nickname ${where}
          ORDER BY CASE WHEN u.id=$4 THEN 0 ELSE 1 END,u.name LIMIT 20 OFFSET $5`,
          [...args, actor.id, (page - 1) * 20],
        ),
        pool.query(`SELECT count(*)::int total ${where}`, args),
      ]);
      send({ users: result.rows, total: count.rows[0].total });
    } else if (route === "/admin/users" && method === "POST") {
      const input = await json(req);
      const name = username(input.name);
      const role = input.role ?? "user";
      if (!roles.includes(role)) fail(400, "请选择有效角色。");
      const password = await hashPassword(strongPassword(input.password));
      const result = await transact(async (db) => {
        await requireAdmin(db, actor);
        return insertUser(db, {
          name,
          password,
          role,
          mustChange: true,
          source: "admin",
        });
      });
      send({ id: result.id }, 201);
    } else if (route === "/admin/registration" && method === "GET") {
      send({ mode: await getMode() });
    } else if (route === "/admin/registration" && method === "PATCH") {
      const { mode } = await json(req);
      if (!modes.includes(mode)) fail(400, "请选择注册方式。");
      await transact(async (db) => {
        await requireAdmin(db, actor);
        await db.query(
          `UPDATE ${schema}.registration SET mode=$1 WHERE singleton`,
          [mode],
        );
      });
      send({ mode });
    } else if (route === "/admin/invites" && method === "GET") {
      const q = text(query.get("q")).trim().slice(0, 80);
      const status = query.get("status") || "";
      const page = Math.max(
        1,
        Math.min(10000, Math.floor(Number(query.get("page")) || 1)),
      );
      const state = `CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=now() THEN 'expired'
        WHEN used>=max_uses THEN 'used' ELSE 'active' END`;
      const where = `FROM ${schema}.invites
        WHERE ($1='' OR strpos(lower(code),lower($1))>0 OR strpos(lower(note),lower($1))>0) AND ($2='' OR (${state})=$2)`;
      const [result, count] = await Promise.all([
        pool.query(
          `SELECT *,${state} status ${where} ORDER BY created_at DESC,id LIMIT 20 OFFSET $3`,
          [q, status, (page - 1) * 20],
        ),
        pool.query(`SELECT count(*)::int total ${where}`, [q, status]),
      ]);
      send({ invites: result.rows, total: count.rows[0].total });
    } else if (route === "/admin/invites" && method === "POST") {
      const input = await json(req);
      const note = text(input.note).trim();
      const expires = new Date(text(input.expiresAt));
      if (
        note.length > 120 ||
        !Number.isInteger(input.maxUses) ||
        input.maxUses < 1 ||
        input.maxUses > 10000 ||
        !Number.isFinite(expires.getTime()) ||
        expires.getTime() <= Date.now()
      )
        fail(400, "请填写有效的使用次数及到期时间，备注最多 120 字。");
      const id = randomUUID();
      const code =
        "WA-" +
        randomBytes(10).toString("hex").toUpperCase().match(/.{5}/g).join("-");
      const result = await transact(async (db) => {
        await requireAdmin(db, actor);
        return db.query(
          `INSERT INTO ${schema}.invites(id,code,note,max_uses,expires_at)
          VALUES($1,$2,$3,$4,$5) RETURNING *`,
          [id, code, note, input.maxUses, expires],
        );
      });
      send(result.rows[0], 201);
    } else {
      const match = route.match(
        /^\/admin\/(users|invites)\/([a-f0-9-]{36})(?:\/(password|uses|revoke))?$/,
      );
      if (!match) fail(404, "找不到这个请求。");
      const [, area, id, action] = match;
      if (area === "users" && !action && method === "PATCH") {
        const input = await json(req);
        if (!roles.includes(input.role) || typeof input.enabled !== "boolean")
          fail(400, "请选择有效角色和状态。");
        await transact(async (db) => {
          await requireAdmin(db, actor);
          const target = await getUser(id, db);
          if (!target) fail(404, "找不到账号。");
          if (
            target.id === actor.id &&
            (input.role !== "admin" || !input.enabled)
          )
            fail(409, "不能停用或降级当前登录账号。");
          if (
            target.role === "admin" &&
            target.enabled &&
            (input.role !== "admin" || !input.enabled)
          ) {
            const others = await db.query(
              `SELECT 1 FROM ${users} WHERE role='admin' AND enabled AND id<>$1 LIMIT 1`,
              [id],
            );
            if (!others.rowCount) fail(409, "系统至少需要一个启用的管理员。");
          }
          await db.query(`UPDATE ${users} SET role=$2,enabled=$3 WHERE id=$1`, [
            id,
            input.role,
            input.enabled,
          ]);
          if (!input.enabled || target.role !== input.role)
            await endOtherSessions(db, id);
        });
        send({});
      } else if (
        area === "users" &&
        action === "password" &&
        method === "POST"
      ) {
        if (id === actor.id) fail(400, "请在个人中心修改自己的密码。");
        const { password } = await json(req);
        const hashed = await hashPassword(strongPassword(password));
        await transact(async (db) => {
          await requireAdmin(db, actor);
          if (
            !(
              await db.query(
                `UPDATE ${users} SET password=$2,must_change=true WHERE id=$1`,
                [id, hashed],
              )
            ).rowCount
          )
            fail(404, "找不到账号。");
          await endOtherSessions(db, id);
        });
        send({});
      } else if (area === "invites" && action === "uses" && method === "GET") {
        if (
          !(
            await pool.query(`SELECT 1 FROM ${schema}.invites WHERE id=$1`, [
              id,
            ])
          ).rowCount
        )
          fail(404, "找不到邀请码。");
        const page = Math.max(
          1,
          Math.min(10000, Math.floor(Number(query.get("page")) || 1)),
        );
        const result = await pool.query(
          `SELECT u.name,x.used_at,count(*) OVER()::int AS total FROM ${schema}.invite_uses x
          JOIN ${users} u ON u.id=x.user_id WHERE x.invite_id=$1 ORDER BY x.used_at DESC,u.id LIMIT 20 OFFSET $2`,
          [id, (page - 1) * 20],
        );
        send({ uses: result.rows, total: result.rows[0]?.total ?? 0 });
      } else if (
        area === "invites" &&
        action === "revoke" &&
        method === "POST"
      ) {
        await transact(async (db) => {
          await requireAdmin(db, actor);
          if (
            !(
              await db.query(
                `UPDATE ${schema}.invites SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1`,
                [id],
              )
            ).rowCount
          )
            fail(404, "找不到邀请码。");
        });
        send({});
      } else fail(404, "找不到这个请求。");
    }
    return true;
  }
  return {
    ready,
    getMode,
    findName,
    register,
    startSession,
    changePassword,
    manage,
  };
}
