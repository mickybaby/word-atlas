import {
  password as passwordPolicy,
  passwordHelp,
  username,
  usernameHelp,
  validUsername,
} from "../library/accountPolicy";
import { MemberBadge } from "../ui/MemberBadge";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  library,
  request,
  type Account,
  type UserRole,
} from "../library/client";
import { Filter, Modal, Pill, Query, Table } from "../ui/AdminControls";

type User = {
  id: string;
  name: string;
  nickname?: string;
  role: UserRole;
  enabled: boolean;
  created_at?: string;
  source: string;
};
type Mode = "closed" | "invite" | "open";
type Invite = {
  id: string;
  code: string;
  note: string;
  max_uses: number;
  used: number;
  expires_at: string;
  status: "active" | "used" | "expired" | "revoked";
};
type Use = { name: string; used_at: string };
const roleLabels: Record<UserRole, string> = {
  admin: "管理员",
  member: "VIP 会员",
  user: "普通用户",
};
const sourceLabels: Record<string, string> = {
  existing: "现有账号",
  bootstrap: "初始化",
  admin: "管理员开通",
  invite: "邀请码",
  open: "公开注册",
};
const inviteLabels: Record<Invite["status"], string> = {
  active: "有效",
  used: "已用完",
  expired: "已过期",
  revoked: "已撤销",
};
const registrationModes: { id: Mode; label: string; description: string }[] = [
  {
    id: "closed",
    label: "关闭注册",
    description: "登录页隐藏注册入口，管理员仍可开通账号。",
  },
  {
    id: "invite",
    label: "仅邀请码注册",
    description: "新用户凭有效邀请码创建账号。",
  },
  { id: "open", label: "公开注册", description: "访客可以从登录页自行注册。" },
];
const manage = <T,>(path: string, init?: RequestInit) =>
  library<T>("/admin" + path, init);
const dt = (value?: string) =>
  value
    ? new Intl.DateTimeFormat("zh-CN", {
        dateStyle: "short",
        timeStyle: "short",
      }).format(new Date(value))
    : "—";
const roles = Object.entries(roleLabels) as [UserRole, string][];
const params = (values: Record<string, string>) =>
  new URLSearchParams(values).toString();
const problem = (err: unknown) =>
  err instanceof Error ? err.message : "操作失败，请重试。";

function Pager({
  page,
  total,
  onPage,
}: {
  page: number;
  total: number;
  onPage: (p: number) => void;
}) {
  const max = Math.max(1, Math.ceil(total / 20));
  return (
    <div className="wa-footer">
      <span>共 {total} 条</span>
      <div className="wa-actions">
        <button
          className="wa-icon"
          aria-label="上一页"
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          <ChevronLeft size={17} />
        </button>
        <span>
          {page} / {max}
        </span>
        <button
          className="wa-icon"
          aria-label="下一页"
          disabled={page >= max}
          onClick={() => onPage(page + 1)}
        >
          <ChevronRight size={17} />
        </button>
      </div>
    </div>
  );
}

function useAdminList<T>(url: string, version: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      () =>
        void manage<T>(url, { signal: controller.signal }).then(
          (result) => {
            if (!controller.signal.aborted) {
              setData(result);
              setError("");
            }
          },
          (err) => {
            if (!controller.signal.aborted) setError(problem(err));
          },
        ),
      150,
    );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [url, version]);
  return { data, error };
}

function UserManagement({ actor }: { actor: Account }) {
  const [query, setQuery] = useState("");
  const [role, setRole] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [version, refresh] = useState(0);
  const [dialog, setDialog] = useState<
    { type: "create" } | { type: "edit" | "reset"; user: User }
  >();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const result = useAdminList<{ users: User[]; total: number }>(
    "/users?" + params({ q: query, role, status, page: String(page) }),
    version,
  );
  function show(value: typeof dialog) {
    setError("");
    setNotice("");
    setDialog(value);
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dialog || busy) return;
    setBusy(true);
    setError("");
    const data = new FormData(event.currentTarget);
    try {
      if (dialog.type === "create" && !validUsername(data.get("name"))) {
        setError("用户名须为 " + usernameHelp);
        return;
      }
      const password = data.get("password");
      if (dialog.type === "create")
        await manage(
          "/users",
          request("POST", {
            name: data.get("name"),
            password,
            role: data.get("role"),
          }),
        );
      else if (dialog.type === "edit")
        await manage(
          "/users/" + dialog.user.id,
          request("PATCH", {
            role: data.get("role"),
            enabled: data.get("enabled") === "enabled",
          }),
        );
      else
        await manage(
          "/users/" + dialog.user.id + "/password",
          request("POST", { password }),
        );
      setNotice(
        dialog.type === "create"
          ? "账号已开通。"
          : dialog.type === "reset"
            ? "密码已重置。"
            : "已保存账号设置。",
      );
      setDialog(undefined);
      refresh((v) => v + 1);
    } catch (reason) {
      setError(problem(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="wa-heading">
        <div>
          <h1>用户管理</h1>
          <p>查看账号状态并调整角色</p>
        </div>
        <button
          className="wa-button primary"
          onClick={() => show({ type: "create" })}
        >
          <Plus size={17} />
          开通账号
        </button>
      </div>
      {result.error && (
        <p className="wa-feedback danger" role="alert">
          {result.error}
        </p>
      )}
      {notice && (
        <p className="wa-feedback" role="status">
          {notice}
        </p>
      )}
      <section className="wa-card">
        <div className="wa-filters">
          <Query
            label="搜索用户名或昵称"
            value={query}
            onChange={(x) => {
              setQuery(x);
              setPage(1);
            }}
          />
          <Filter
            label="角色"
            value={role}
            onChange={(x) => {
              setRole(x);
              setPage(1);
            }}
            options={[["", "全部角色"], ...roles]}
          />
          <Filter
            label="账号状态"
            value={status}
            onChange={(x) => {
              setStatus(x);
              setPage(1);
            }}
            options={[
              ["", "全部状态"],
              ["enabled", "已启用"],
              ["disabled", "已停用"],
            ]}
          />
        </div>
        <Table
          headings={["用户", "角色", "状态", "注册方式", "创建时间", "操作"]}
          note={result.data ? "没有符合条件的账号。" : "正在加载账号…"}
        >
          {(result.data?.users ?? []).map((user) => (
            <tr key={user.id}>
              <td>
                <strong>{user.name}</strong>
                <small>
                  {user.id === actor.id ? "当前账号" : user.nickname}
                </small>
              </td>
              <td>
                {user.role === "member" ? <MemberBadge /> : <Pill>{roleLabels[user.role]}</Pill>}
              </td>
              <td>
                <Pill tone={user.enabled ? "good" : ""}>
                  {user.enabled ? "已启用" : "已停用"}
                </Pill>
              </td>
              <td>{sourceLabels[user.source] || "—"}</td>
              <td>{dt(user.created_at)}</td>
              <td>
                {user.id === actor.id ? (
                  "—"
                ) : (
                  <button
                    className="wa-link"
                    onClick={() => show({ type: "edit", user })}
                  >
                    管理
                  </button>
                )}
              </td>
            </tr>
          ))}
        </Table>
        <Pager page={page} total={result.data?.total ?? 0} onPage={setPage} />
      </section>
      {dialog && (
        <Modal
          title={
            dialog.type === "create"
              ? "开通账号"
              : dialog.type === "reset"
                ? "重置密码"
                : "管理账号"
          }
          close={() => {
            if (!busy) show(undefined);
          }}
        >
          <form className="wa-stack" key={dialog.type} onSubmit={save}>
            {dialog.type !== "create" && (
              <p>
                {dialog.user.name}
                {dialog.user.nickname && " · " + dialog.user.nickname}
              </p>
            )}
            {dialog.type === "create" && (
              <label>
                用户名
                <input
                  name="name"
                  required
                  maxLength={username.max}
                  aria-describedby="admin-username-help"
                  autoComplete="off"
                />
                <small id="admin-username-help">{usernameHelp}</small>
              </label>
            )}
            {dialog.type !== "edit" && (
              <label>
                临时密码
                <input
                  name="password"
                  type="password"
                  required
                  minLength={passwordPolicy.min}
                  maxLength={passwordPolicy.max}
                  aria-describedby="admin-password-help"
                  autoComplete="new-password"
                />
                <small id="admin-password-help">{passwordHelp}</small>
              </label>
            )}
            {dialog.type !== "reset" && (
              <label>
                角色
                <select
                  name="role"
                  defaultValue={
                    dialog.type === "edit" ? dialog.user.role : "user"
                  }
                >
                  {roles.map(([value, label]) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {dialog.type === "edit" && (
              <label>
                账号状态
                <select
                  name="enabled"
                  defaultValue={dialog.user.enabled ? "enabled" : "disabled"}
                >
                  <option value="enabled">已启用</option>
                  <option value="disabled">已停用</option>
                </select>
              </label>
            )}
            <p className="wa-muted">
              {dialog.type === "create"
                ? "用户首次登录时需要修改临时密码。"
                : dialog.type === "reset"
                  ? "重置后，已有会话将退出。用户下次登录时需要修改临时密码。"
                  : "停用或变更角色后，该账号的当前会话将失效。"}
            </p>
            {error && (
              <p role="alert" className="wa-feedback danger">
                {error}
              </p>
            )}
            <div className="wa-form-actions">
              {dialog.type === "edit" && (
                <button
                  type="button"
                  className="wa-link wa-start-link"
                  onClick={() => {
                    if (dialog.type === "edit")
                      show({ type: "reset", user: dialog.user });
                  }}
                  disabled={busy}
                >
                  重置密码
                </button>
              )}
              <button
                type="button"
                className="wa-button"
                onClick={() => show(undefined)}
                disabled={busy}
              >
                取消
              </button>
              <button className="wa-button primary" disabled={busy}>
                {dialog.type === "create"
                  ? "开通账号"
                  : dialog.type === "reset"
                    ? "确认重置"
                    : "保存"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

function RegistrationSettings() {
  const [mode, setMode] = useState<Mode>();
  const [saved, setSaved] = useState<Mode>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void manage<{ mode: Mode }>("/registration", {
      signal: controller.signal,
    }).then(
      (data) => {
        if (!controller.signal.aborted) {
          setMode(data.mode);
          setSaved(data.mode);
        }
      },
      (err) => {
        if (!controller.signal.aborted) setError(problem(err));
      },
    );
    return () => controller.abort();
  }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await manage<{ mode: Mode }>(
        "/registration",
        request("PATCH", { mode }),
      );
      setSaved(result.mode);
      setNotice("注册设置已保存。");
    } catch (err) {
      setError(problem(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save}>
      <div className="wa-mode-options">
        <fieldset disabled={!mode || busy}>
          <legend>注册方式</legend>
          {registrationModes.map(({ id, label, description }) => (
            <label key={id} className={mode === id ? "current" : ""}>
              <input
                type="radio"
                name="registrationMode"
                value={id}
                checked={mode === id}
                onChange={() => {
                  setMode(id);
                  setNotice("");
                }}
              />
              <span>
                <b>{label}</b>
                <small>{description}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {error && (
          <p className="wa-feedback danger" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="wa-feedback" role="status">
            {notice}
          </p>
        )}
      </div>
      <div className="wa-mode-footer">
        <button
          className="wa-button primary"
          disabled={!mode || busy || saved === mode}
        >
          保存
        </button>
      </div>
    </form>
  );
}

function InviteUsage({ invite }: { invite: Invite }) {
  const [page, setPage] = useState(1);
  const result = useAdminList<{ uses: Use[]; total: number }>(
    "/invites/" + invite.id + "/uses?page=" + page,
    0,
  );
  return (
    <>
      <p>
        <code>{invite.code}</code> · 已使用 {invite.used} / {invite.max_uses} 次
      </p>
      {result.error && (
        <p role="alert" className="wa-feedback danger">
          {result.error}
        </p>
      )}
      <Table
        headings={["注册账号", "注册时间"]}
        note={result.data ? "暂无使用记录。" : "正在加载使用记录…"}
      >
        {(result.data?.uses ?? []).map((item) => (
          <tr key={item.name}>
            <td>{item.name}</td>
            <td>{dt(item.used_at)}</td>
          </tr>
        ))}
      </Table>
      <Pager
        page={page}
        total={result.data?.total ?? invite.used}
        onPage={setPage}
      />
    </>
  );
}

function InviteManagement({
  create,
  onCreate,
}: {
  create: boolean;
  onCreate: (value: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [version, refresh] = useState(0);
  const [target, setTarget] = useState<{
    type: "uses" | "revoke";
    invite: Invite;
  }>();
  const [created, setCreated] = useState<Invite>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const result = useAdminList<{ invites: Invite[]; total: number }>(
    "/invites?" + params({ q, status, page: String(page) }),
    version,
  );
  const reset = () => {
    setError("");
    setNotice("");
  };
  function close() {
    if (busy) return;
    onCreate(false);
    setTarget(undefined);
    setCreated(undefined);
    setError("");
  }
  function copy(code: string) {
    if (!navigator.clipboard) {
      setError("无法访问剪贴板。可以选中邀请码手动复制。");
      return;
    }
    void navigator.clipboard.writeText(code).then(
      () => {
        setNotice("邀请码已复制。");
        setError("");
      },
      () => setError("无法访问剪贴板。可以选中邀请码手动复制。"),
    );
  }
  async function createInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    reset();
    try {
      const expires = new Date(String(data.get("expiresAt")));
      if (!Number.isFinite(expires.getTime()))
        throw new Error("请选择有效的到期时间。");
      const record = await manage<Invite>(
        "/invites",
        request("POST", {
          note: data.get("note"),
          maxUses: Number(data.get("maxUses")),
          expiresAt: expires.toISOString(),
        }),
      );
      onCreate(false);
      setCreated(record);
      setPage(1);
      refresh((v) => v + 1);
    } catch (reason) {
      setError(problem(reason));
    } finally {
      setBusy(false);
    }
  }
  async function revoke() {
    if (!target) return;
    setBusy(true);
    reset();
    try {
      await manage("/invites/" + target.invite.id + "/revoke", request("POST"));
      setTarget(undefined);
      setNotice("邀请码已撤销。");
      refresh((v) => v + 1);
    } catch (reason) {
      setError(problem(reason));
    } finally {
      setBusy(false);
    }
  }
  const dialogError = error && (
    <p role="alert" className="wa-feedback danger">
      {error}
    </p>
  );
  return (
    <>
      <div className="wa-filters">
        <Query
          label="搜索邀请码或备注"
          value={q}
          onChange={(x) => {
            setQ(x);
            setPage(1);
          }}
        />
        <Filter
          label="邀请码状态"
          value={status}
          onChange={(x) => {
            setStatus(x);
            setPage(1);
          }}
          options={[["", "全部状态"], ...Object.entries(inviteLabels)]}
        />
      </div>
      {(result.error || (!target && !create && !created && error)) && (
        <p className="wa-feedback danger" role="alert">
          {result.error || error}
        </p>
      )}
      {notice && !created && (
        <p className="wa-feedback" role="status">
          {notice}
        </p>
      )}
      <Table
        headings={["邀请码", "备注", "状态", "使用次数", "到期时间", "操作"]}
        note={result.data ? "没有符合条件的邀请码。" : "正在加载邀请码…"}
      >
        {(result.data?.invites ?? []).map((invite) => (
          <tr key={invite.id}>
            <td>
              <code>{invite.code}</code>
            </td>
            <td>{invite.note || "—"}</td>
            <td>
              <Pill tone={invite.status === "active" ? "good" : ""}>
                {inviteLabels[invite.status]}
              </Pill>
            </td>
            <td>
              {invite.used} / {invite.max_uses}
            </td>
            <td>{dt(invite.expires_at)}</td>
            <td>
              <div className="wa-actions">
                {invite.status === "active" && (
                  <button className="wa-link" onClick={() => copy(invite.code)}>
                    复制
                  </button>
                )}
                <button
                  className="wa-link"
                  onClick={() => {
                    reset();
                    setTarget({ type: "uses", invite });
                  }}
                >
                  使用记录
                </button>
                {invite.status === "active" && (
                  <button
                    className="wa-link"
                    onClick={() => {
                      reset();
                      setTarget({ type: "revoke", invite });
                    }}
                  >
                    撤销
                  </button>
                )}
              </div>
            </td>
          </tr>
        ))}
      </Table>
      <Pager page={page} total={result.data?.total ?? 0} onPage={setPage} />
      {create && (
        <Modal title="创建邀请码" close={close}>
          <form className="wa-stack" onSubmit={createInvite}>
            <label>
              备注（选填）
              <input name="note" maxLength={120} />
            </label>
            <label>
              最多使用次数
              <input
                name="maxUses"
                type="number"
                min={1}
                max={10000}
                defaultValue={1}
                required
              />
            </label>
            <label>
              到期时间
              <input name="expiresAt" type="datetime-local" required />
            </label>
            {dialogError}
            <div className="wa-form-actions">
              <button
                type="button"
                className="wa-button"
                onClick={close}
                disabled={busy}
              >
                取消
              </button>
              <button className="wa-button primary" disabled={busy}>
                创建邀请码
              </button>
            </div>
          </form>
        </Modal>
      )}
      {created && (
        <Modal title="邀请码已创建" close={close}>
          <p>
            <code>{created.code}</code>
          </p>
          {notice && (
            <p className="wa-feedback" role="status">
              {notice}
            </p>
          )}
          {dialogError}
          <div className="wa-form-actions">
            <button className="wa-button" onClick={close}>
              关闭
            </button>
            <button
              className="wa-button primary"
              onClick={() => copy(created.code)}
            >
              复制邀请码
            </button>
          </div>
        </Modal>
      )}
      {target && (
        <Modal
          title={target.type === "uses" ? "邀请码使用记录" : "撤销邀请码"}
          close={close}
        >
          {target.type === "uses" ? (
            <InviteUsage invite={target.invite} />
          ) : (
            <>
              <p>
                撤销后，邀请码 <code>{target.invite.code}</code> 将立即失效。
              </p>
              {dialogError}
              <div className="wa-form-actions">
                <button className="wa-button" onClick={close} disabled={busy}>
                  取消
                </button>
                <button
                  className="wa-button primary"
                  onClick={() => void revoke()}
                  disabled={busy}
                >
                  确认撤销
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
    </>
  );
}

function RegistrationManagement() {
  const [tab, setTab] = useState<"mode" | "invites">("mode");
  const [create, onCreate] = useState(false);
  return (
    <>
      <div className="wa-heading">
        <div>
          <h1>注册管理</h1>
          <p>控制新用户如何获得账号</p>
        </div>
        {tab === "invites" && (
          <button className="wa-button primary" onClick={() => onCreate(true)}>
            <Plus size={17} />
            创建邀请码
          </button>
        )}
      </div>
      <section
        className={`wa-card ${tab === "mode" ? "wa-registration-settings" : ""}`}
      >
        <div className="wa-tabs" aria-label="注册管理">
          <button aria-pressed={tab === "mode"} onClick={() => setTab("mode")}>
            注册方式
          </button>
          <button
            aria-pressed={tab === "invites"}
            onClick={() => setTab("invites")}
          >
            邀请码
          </button>
        </div>
        {tab === "mode" ? (
          <RegistrationSettings />
        ) : (
          <InviteManagement create={create} onCreate={onCreate} />
        )}
      </section>
    </>
  );
}

export function AdminAccess({
  tab,
  actor,
}: {
  tab: "users" | "registration";
  actor: Account;
}) {
  return tab === "users" ? (
    <UserManagement actor={actor} />
  ) : (
    <RegistrationManagement />
  );
}
