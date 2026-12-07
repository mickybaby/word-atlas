import { MemberBadge } from "../ui/MemberBadge";
import { ImagePlus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { library, type Account, type Session } from "../library/client";
import { AccountSecurity } from "./Access";
import { Avatar } from "../ui/Avatar";
import { toast } from "../ui/Toast";
import "../styles/profile.css";

const MAX_AVATAR_BYTES = 100 * 1024 * 1024;
const supported = new Set(["image/png", "image/jpeg", "image/webp"]);

function ProfileForm({
  account,
  onSaved,
}: {
  account: Account;
  onSaved: (account: Account) => void;
}) {
  const [nickname, setNickname] = useState(account.nickname ?? "");
  const [bio, setBio] = useState(account.bio ?? "");
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<string>();
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty =
    nickname !== (account.nickname ?? "") ||
    bio !== (account.bio ?? "") ||
    !!file ||
    removeAvatar;
  const image = preview ?? (removeAvatar ? null : account.avatar);

  useEffect(() => {
    if (!file) {
      setPreview(undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  function pick(file: File) {
    if (
      !file.size ||
      file.size > MAX_AVATAR_BYTES ||
      !supported.has(file.type)
    ) {
      setError("请选择不超过 100 MB 的 PNG、JPEG 或 WebP 图片。");
      return;
    }
    setError("");
    setRemoveAvatar(false);
    setFile(file);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !dirty) return;
    const form = new FormData();
    form.set("owner", account.id);
    form.set("nickname", nickname);
    form.set("bio", bio);
    if (file) form.set("avatar", file);
    else if (removeAvatar) form.set("removeAvatar", "true");
    setError("");
    setBusy(true);
    try {
      const { user } = await library<{ user: Account }>("/profile", {
        method: "POST",
        body: form,
      });
      if (user.id !== account.id)
        throw new Error("账号已切换，请重新打开个人中心。");
      onSaved(user);
      setNickname(user.nickname ?? "");
      setBio(user.bio ?? "");
      setFile(undefined);
      setRemoveAvatar(false);
      toast("个人资料已保存", "ok");
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "无法保存个人资料，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel profile-form" onSubmit={submit}>
      <section className="profile-photo" aria-label="头像">
        <Avatar src={image} name={nickname.trim() || account.name} />
        <label className="btn btn-ghost profile-upload">
          <ImagePlus size={16} aria-hidden="true" />
          更换头像
          <input
            type="file"
            aria-label="更换头像"
            accept="image/png,image/jpeg,image/webp"
            disabled={busy}
            onChange={(event) => {
              const input = event.currentTarget;
              if (input.files?.[0]) pick(input.files[0]);
              input.value = "";
            }}
          />
        </label>
        <small>PNG、JPEG 或 WebP，最大 100 MB，上传后自动压缩</small>
        {(file || account.avatar) && (
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => {
              setFile(undefined);
              setRemoveAvatar(file ? false : !removeAvatar);
              setError("");
            }}
          >
            {file ? "取消更换" : removeAvatar ? "撤销移除" : "移除头像"}
          </button>
        )}
      </section>
      <div className="profile-fields">
        <div className="profile-username">
          <span>登录用户名</span>
          <strong>
            {account.name}
            {account.role === "member" && (
              <MemberBadge />
            )}
          </strong>
        </div>
        <label>
          昵称
          <input
            value={nickname}
            maxLength={32}
            autoComplete="nickname"
            placeholder="留空则显示用户名"
            disabled={busy}
            onChange={(event) => setNickname(event.target.value)}
          />
        </label>
        <label>
          个人简介 <small aria-hidden="true">{bio.length} / 200</small>
          <textarea
            value={bio}
            maxLength={200}
            rows={4}
            disabled={busy}
            onChange={(event) => setBio(event.target.value)}
          />
        </label>
        {error && (
          <p className="warn-text" role="alert">
            {error}
          </p>
        )}
        <button
          className="btn btn-primary"
          type="submit"
          disabled={busy || !dirty}
        >
          {busy ? "正在保存…" : "保存"}
        </button>
      </div>
    </form>
  );
}

export function ProfilePage({
  session,
  problem,
  refresh,
  onSaved,
}: {
  session: Session | null;
  problem: string;
  refresh: () => Promise<void>;
  onSaved: (account: Account) => void;
}) {
  return (
    <div className="page profile-page">
      <header className="page-head">
        <h1 className="display">个人中心</h1>
      </header>
      {problem ? (
        <p role="alert" className="warn-text">
          {problem}{" "}
          <button className="link" onClick={() => void refresh()}>
            重试
          </button>
        </p>
      ) : !session ? (
        <p role="status">正在检查登录状态…</p>
      ) : !session.user ? (
        <section className="panel profile-guest">
          <p>登录后可以编辑个人资料。</p>
          <a className="btn btn-primary" href="#/library">
            登录
          </a>
        </section>
      ) : (
        <div key={session.user.id}>
          <ProfileForm account={session.user} onSaved={onSaved} />
          {session.managed && <AccountSecurity />}
        </div>
      )}
    </div>
  );
}
