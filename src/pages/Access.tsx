import { Eye, EyeOff, LockKeyhole } from "lucide-react";
import { useId, useRef, useEffect, useState, type FormEvent } from "react";
import { library, request, type Session } from "../library/client";
import {
  password as passwordPolicy,
  passwordHelp,
  username,
  usernameHelp,
  validNewPassword,
  validUsername,
} from "../library/accountPolicy";
import { Logo } from "../ui/Logo";
import { toast } from "../ui/Toast";
import "../styles/access.css";

function PasswordField({
  label,
  name,
  existing = false,
  hint = false,
}: {
  label: string;
  name: string;
  existing?: boolean;
  hint?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  const helpId = useId();
  return (
    <label>
      {label}
      <span className="access-password">
        <input
          name={name}
          type={visible ? "text" : "password"}
          required
          minLength={existing ? passwordPolicy.legacyMin : passwordPolicy.min}
          maxLength={passwordPolicy.max}
          aria-describedby={hint ? helpId : undefined}
          autoComplete={existing ? "current-password" : "new-password"}
        />
        <button
          type="button"
          className="icon-btn"
          aria-label={visible ? "隐藏密码" : "显示密码"}
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
        >
          {visible ? <EyeOff size={17} /> : <Eye size={17} />}
        </button>
      </span>
      {hint && <small id={helpId}>{passwordHelp}</small>}
    </label>
  );
}

export function PasswordForm({
  initial = false,
  onDone,
  onCancel,
}: {
  initial?: boolean;
  onDone: () => void | Promise<void>;
  onCancel?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = String(data.get("password"));
    if (password !== data.get("confirmation"))
      return setError("两次输入的新密码不一致。");
    if (!validNewPassword(password)) return setError("新密码须为 " + passwordHelp);
    setBusy(true);
    setError("");
    try {
      await library(
        "/password",
        request("POST", {
          password,
          currentPassword: data.get("currentPassword"),
        }),
      );
      await onDone();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "修改密码失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="access-form" onSubmit={submit}>
      {!initial && (
        <PasswordField label="当前密码" name="currentPassword" existing />
      )}
      <PasswordField label="新密码" name="password" hint />
      <PasswordField label="确认新密码" name="confirmation" />
      {error && (
        <p role="alert" className="warn-text">
          {error}
        </p>
      )}
      <div className="access-actions">
        {onCancel && (
          <button
            className="btn btn-ghost"
            type="button"
            onClick={onCancel}
            disabled={busy}
          >
            取消
          </button>
        )}
        <button className="btn btn-primary" type="submit" disabled={busy}>
          {busy ? "正在保存…" : "保存"}
        </button>
      </div>
    </form>
  );
}

export function AccountSecurity() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog?.open) dialog?.showModal();
    if (!open && dialog?.open) dialog.close();
  }, [open]);
  return (
    <>
      <section className="panel profile-security">
        <h2>账号安全</h2>
        <div className="profile-security-row">
          <span>
            <LockKeyhole size={19} /> 登录密码
          </span>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setOpen(true)}
          >
            修改密码
          </button>
        </div>
      </section>
      <dialog
        ref={ref}
        className="access-dialog"
        aria-labelledby={title}
        onClose={() => setOpen(false)}
      >
        {open && (
          <>
            <h2 id={title}>修改密码</h2>
            <p>验证当前密码后，设置新的登录密码。</p>
            <PasswordForm
              onCancel={() => setOpen(false)}
              onDone={() => {
                setOpen(false);
                toast("密码已修改", "ok");
              }}
            />
          </>
        )}
      </dialog>
    </>
  );
}

export function AccessPage({
  session,
  mode,
  onDone,
}: {
  session: Session;
  mode: "login" | "register" | "password";
  onDone: () => Promise<void>;
}) {
  const registering = mode === "register";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = String(data.get("password"));
    if (!validUsername(data.get("name"))) return setError("用户名须为 " + usernameHelp);
    if (registering && !validNewPassword(password))
      return setError("新密码须为 " + passwordHelp);
    if (registering && password !== data.get("confirmation"))
      return setError("两次输入的密码不一致。");
    setBusy(true);
    setError("");
    try {
      await library(
        registering ? "/register" : "/login",
        request("POST", {
          name: data.get("name"),
          password,
          invite: data.get("invite"),
        }),
      );
      await onDone();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "提交失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={mode === "login" ? "access-page is-login" : "access-page"}>
      <header>
        <Logo />
      </header>
      <main>
        <section className="access-card" aria-labelledby="access-title">
          <h1 id="access-title">
            {mode === "password"
              ? "修改初始密码"
              : registering
                ? "创建账号"
                : "登录"}
          </h1>
          <p>
            {mode === "password"
              ? "设置新密码后，即可使用词光。"
              : registering && session.invite
                ? "输入管理员发放的邀请码。"
                : registering
                  ? "创建用于学习的词光账号。"
                  : "登录后使用图鉴和练习。"}
          </p>
          {mode === "password" ? (
            <>
              <PasswordForm initial onDone={onDone} />
              <div className="access-switch">
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError("");
                    try {
                      await library("/logout", request("POST"));
                      await onDone();
                    } catch (reason) {
                      setError(
                        reason instanceof Error
                          ? reason.message
                          : "退出登录失败。",
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  退出登录
                </button>
                {error && (
                  <p role="alert" className="warn-text">
                    {error}
                  </p>
                )}
              </div>
            </>
          ) : (
            <>
              <form className="access-form" onSubmit={submit}>
                {registering && session.invite && (
                  <label>
                    邀请码
                    <input
                      name="invite"
                      required
                      maxLength={64}
                      autoComplete="off"
                    />
                  </label>
                )}
                <label>
                  用户名
                  <input
                    name="name"
                    required
                    maxLength={username.max}
                    aria-describedby={registering ? "access-username-help" : undefined}
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                  {registering && <small id="access-username-help">{usernameHelp}</small>}
                </label>
                <PasswordField
                  label="密码"
                  name="password"
                  existing={!registering}
                  hint={registering}
                />
                {registering && (
                  <PasswordField label="确认密码" name="confirmation" />
                )}
                {error && (
                  <p role="alert" className="warn-text">
                    {error}
                  </p>
                )}
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busy}
                >
                  {busy ? "正在提交…" : registering ? "注册" : "登录"}
                </button>
              </form>
              {(registering || session.registration) && (
                <div className="access-switch">
                  {registering ? (
                    <>
                      已有账号？ <a href="#/login">返回登录</a>
                    </>
                  ) : (
                    <>
                      还没有账号？ <a href="#/register">注册账号</a>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}
