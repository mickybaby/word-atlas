import { MemberBadge } from "./MemberBadge";
import {
  GraduationCap,
  LogIn,
  LogOut,
  ShieldCheck,
  UserRoundPen,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { Account } from "../library/client";
import type { Route } from "../lib/router";
import { Avatar } from "./Avatar";
import { toast } from "./Toast";

export function AccountMenu({
  account,
  active,
  onSignOut,
}: {
  account: Account | null;
  active: Route["page"];
  onSignOut: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const name = account?.nickname || account?.name;

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    }
    const onRouteChange = () => setOpen(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("hashchange", onRouteChange);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("hashchange", onRouteChange);
    };
  }, [open]);

  async function signOut() {
    setBusy(true);
    try {
      await onSignOut();
      setOpen(false);
      toast("已退出登录", "ok");
    } catch {
      toast("退出登录失败，请重试。", "warn");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="account-menu"
      ref={wrapper}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        className="icon-btn account-avatar"
        type="button"
        aria-label={name ? `账号菜单（${name}）` : "账号菜单"}
        aria-expanded={open}
        aria-controls={panelId}
        title={name ?? "账号菜单"}
        onClick={() => setOpen(!open)}
      >
        <Avatar src={account?.avatar} name={name} />
      </button>
      <div className="account-menu-panel" id={panelId} hidden={!open}>
        {account ? (
          <>
            <p className="account-menu-name">
              {name}
              {account.role === "member" && (
                <MemberBadge />
              )}
              {account.nickname && <small>{account.name}</small>}
            </p>
            <a
              href="#/profile"
              aria-current={active === "profile" ? "page" : undefined}
              onClick={() => setOpen(false)}
            >
              <UserRoundPen size={17} aria-hidden="true" />
              个人中心
            </a>
            {account.admin && (
              <a
                href="#/admin"
                aria-current={active === "admin" ? "page" : undefined}
                onClick={() => setOpen(false)}
              >
                <ShieldCheck size={17} aria-hidden="true" /> 词库管理
              </a>
            )}
          </>
        ) : (
          <a href="#/library" onClick={() => setOpen(false)}>
            <LogIn size={17} aria-hidden="true" />
            登录
          </a>
        )}
        <a
          href="#/me"
          aria-current={active === "me" ? "page" : undefined}
          onClick={() => setOpen(false)}
        >
          <GraduationCap size={17} aria-hidden="true" />
          我的学习
        </a>
        {name && (
          <button type="button" disabled={busy} onClick={() => void signOut()}>
            <LogOut size={17} aria-hidden="true" />
            {busy ? "正在退出…" : "退出登录"}
          </button>
        )}
      </div>
    </div>
  );
}
