import {
  password,
  passwordHelp,
  username,
  usernameHelp,
  validUsername,
} from "../library/accountPolicy";
import {
  BookOpen,
  ChevronDown,
  Download,
  LockKeyhole,
  Plus,
  Upload,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { AtlasContext } from "../atlas/context";
import { MEDIA, type Atlas, type Entry } from "../atlas/types";
import {
  eligible,
  library,
  makePersonalAtlas,
  mediaKinds,
  request,
  running,
  type InputRow,
  type Item,
  type Kind,
  type MediaKind,
  type Session,
} from "../library/client";
import { parseImport, wordKey } from "../library/import";
import { go } from "../lib/router";
import { store } from "../store/store";
import { EntryView } from "../ui/EntryView";
import { toast } from "../ui/Toast";
import "../styles/library.css";

const labels: Record<Kind, string> = {
  text: "释义、音标和例句",
  examples: "两条双语例句",
  img: "插画",
  uk: "单词英音",
  us: "单词美音",
  ex: "日常例句朗读",
  ex2: "雅思例句朗读",
};
const kinds = ["text", ...mediaKinds] as const;
const editorKinds = ["text", "examples", ...mediaKinds] as const;
type ImportKind = (typeof kinds)[number];
const defaults: ImportKind[] = ["text", "uk", "us"];
const failure = (error: unknown) =>
  error instanceof Error ? error.message : "操作失败，请重试。";

function Classification({
  atlas,
  value,
  change,
  auto = false,
}: {
  atlas: Atlas;
  value: { cefr?: string; topic?: string };
  change: (value: { cefr?: string; topic?: string }) => void;
  auto?: boolean;
}) {
  return (
    <div className="library-fields">
      <label>
        难度
        <select
          aria-label="难度"
          value={value.cefr ?? ""}
          onChange={(e) => change({ cefr: e.target.value })}
        >
          {auto && <option value="">沿用原词条或自动推荐</option>}
          {atlas.cefr.map((level) => (
            <option key={level}>{level}</option>
          ))}
        </select>
      </label>
      <label>
        主题
        <select
          aria-label="主题"
          value={value.topic ?? ""}
          onChange={(e) => change({ topic: e.target.value })}
        >
          {auto && <option value="">沿用原词条或自动推荐</option>}
          {atlas.topics.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

function SignIn({
  session,
  refresh,
}: {
  session: Session;
  refresh: (notify?: boolean) => Promise<void>;
}) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    if (!validUsername(form.get("name"))) return setError("用户名须为 " + usernameHelp);
    setError("");
    setBusy(true);
    try {
      await library(
        register ? "/register" : "/login",
        request("POST", Object.fromEntries(form)),
      );
      await refresh(true);
    } catch (error) {
      setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="panel library-auth"
      aria-labelledby="library-auth-title"
    >
      <h1 id="library-auth-title">
        词光
        <span lang="en">Word Atlas</span>
      </h1>
      <form className="library-form" onSubmit={submit}>
        <label>
          用户名
          <input
            required
            name="name"
            autoComplete="username"
            maxLength={username.max}
            aria-describedby={register ? "library-username-help" : undefined}
          />
          {register && <small id="library-username-help">{usernameHelp}</small>}
        </label>
        <label>
          密码
          <input
            required
            name="password"
            type="password"
            minLength={register ? password.min : password.legacyMin}
            maxLength={password.max}
            aria-describedby={register ? "library-password-help" : undefined}
            autoComplete={register ? "new-password" : "current-password"}
          />
          {register && <small id="library-password-help">{passwordHelp}</small>}
        </label>
        {register && session.invite && (
          <label>
            邀请码
            <input required name="invite" type="password" maxLength={512} />
          </label>
        )}
        {error && (
          <p role="alert" className="warn-text">
            {error}
          </p>
        )}
        <div className="library-auth-actions">
          <button className="btn btn-primary" disabled={busy} type="submit">
            {busy ? "正在验证…" : register ? "注册并登录" : "登录"}
          </button>
          {session.registration && (
            <button
              type="button"
              className="library-auth-switch"
              disabled={busy}
              onClick={() => {
                setRegister(!register);
                setError("");
              }}
            >
              {register ? "返回登录" : "创建账号"}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

function ImportPanel({
  atlas,
  session,
  existing,
  reload,
}: {
  atlas: Atlas;
  session: Session;
  existing: Item[];
  reload: () => Promise<void>;
}) {
  const [input, setInput] = useState("");
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [base, setBase] = useState<Omit<InputRow, "word">>({});
  const [selected, setSelected] = useState<ImportKind[]>(
    defaults.filter((kind) => session.capabilities[kind]),
  );
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const publicWords = useMemo(() => {
    const words = new Map<string, number>();
    for (const word of atlas.words) {
      const key = wordKey(word.word);
      if (!words.has(key)) words.set(key, word.media);
    }
    return words;
  }, [atlas]);
  const existingWords = useMemo(
    () => new Set(existing.map((item) => wordKey(item.entry.w))),
    [existing],
  );
  let parsed: ReturnType<typeof parseImport> = {
    rows: [],
    errors: [],
    duplicates: 0,
  };
  if (show) {
    try {
      parsed = parseImport(fileName ? csv : input, !!fileName, atlas, base);
    } catch (error) {
      parsed.errors.push(failure(error));
    }
  }
  const plan = parsed.rows
    .filter((row) => !existingWords.has(wordKey(row.word)))
    .map((row) => {
      const media = publicWords.get(wordKey(row.word));
      const regenerate = media === undefined || !!row.hint;
      const tasks = selected.filter((kind) =>
        kind === "text" ? regenerate : regenerate || !(media! & MEDIA[kind]),
      );
      return { row, tasks, fromPublic: media !== undefined };
    });
  const textCount = plan.filter(({ tasks }) => tasks.includes("text")).length;
  const imageCount = plan.filter(({ tasks }) => tasks.includes("img")).length;
  const audioCount = plan.reduce(
    (sum, { tasks }) =>
      sum + tasks.filter((kind) => kind !== "text" && kind !== "img").length,
    0,
  );
  const blockedMedia = plan.some(
    ({ fromPublic, tasks }) =>
      !fromPublic && tasks.length > 0 && !tasks.includes("text"),
  );
  function template() {
    const url = URL.createObjectURL(
      new Blob(
        ["\uFEFFword,cefr,topic,hint\ndesk,A1,教育,\nbank,,自然,河岸\n"],
        { type: "text/csv;charset=utf-8" },
      ),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "word-atlas-import.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  async function submit() {
    setBusy(true);
    setError("");
    try {
      const result = await library<{ created: number; skipped: number }>(
        "/import",
        request("POST", {
          rows: plan.map(({ row }) => row),
          generate: selected,
        }),
      );
      setInput("");
      setFileName("");
      setCsv("");
      setShow(false);
      toast(
        `已创建 ${result.created} 条草稿${result.skipped ? `，跳过 ${result.skipped} 条重复词` : ""}`,
        "ok",
      );
      await reload();
    } catch (error) {
      setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="panel library-import"
      aria-labelledby="library-import-heading"
    >
      <div className="library-section-head">
        <h2 id="library-import-heading">
          <Plus size={21} /> 添加单词
        </h2>
        <button className="btn btn-ghost" onClick={template}>
          <Download size={16} /> CSV 模板
        </button>
      </div>
      <div className="library-form">
        {!fileName && (
          <label>
            单词或短语（每行一个）
            <textarea
              rows={4}
              placeholder={"desk\nbank"}
              value={input}
              maxLength={15000}
              onChange={(e) => {
                setInput(e.target.value);
                setShow(false);
              }}
            />
          </label>
        )}
        <div className="library-actions">
          <label className="btn btn-ghost library-upload">
            <Upload size={16} /> {fileName || "选择 CSV"}
            <input
              type="file"
              accept=".csv,text/csv"
              aria-label="选择 CSV"
              onChange={async (e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (!file) return;
                if (file.size > 128_000) {
                  setError("CSV 超过 128 KB，请分批导入。");
                  return;
                }
                try {
                  setCsv(await file.text());
                  setFileName(file.name);
                  setShow(false);
                  setError("");
                } catch {
                  setError("无法读取 CSV 文件。");
                }
              }}
            />
          </label>
          {fileName && (
            <button
              className="btn btn-ghost"
              onClick={() => {
                setFileName("");
                setCsv("");
                setShow(false);
              }}
            >
              移除文件
            </button>
          )}
        </div>
        <details className="library-options">
          <summary>
            <ChevronDown size={16} /> 批量分类与义项提示
          </summary>
          <Classification
            atlas={atlas}
            auto
            value={base}
            change={(patch) => setBase({ ...base, ...patch })}
          />
          <label>
            义项提示（可选）
            <input
              value={base.hint ?? ""}
              placeholder="例如：河岸"
              maxLength={160}
              onChange={(e) => setBase({ ...base, hint: e.target.value })}
            />
          </label>
          <small>CSV 中填写的分类和提示优先使用。</small>
        </details>
        <button
          className="btn btn-primary library-inline"
          disabled={busy || (!fileName && !input.trim())}
          onClick={() => {
            setError("");
            setShow(true);
          }}
        >
          检查导入内容
        </button>
        {show && (
          <div className="library-plan">
            {parsed.errors.length > 0 && (
              <ul role="alert" className="warn-text">
                {parsed.errors.slice(0, 8).map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            )}
            <p>
              <strong>{plan.length} 个待添加</strong>，
              {parsed.rows.length - plan.length + parsed.duplicates}{" "}
              个重复跳过。其中 {plan.filter((item) => item.fromPublic).length}{" "}
              个可使用公共词条。
            </p>
            {plan.length > 0 && (
              <>
                <ul className="library-import-words">
                  {plan.map(({ row, fromPublic }) => (
                    <li key={row.word}>
                      <strong>{row.word}</strong>{" "}
                      <span>
                        {fromPublic ? "公共词条" : "新词"}
                        {row.hint ? ` · ${row.hint}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
                <fieldset className="library-checks">
                  <legend>生成内容</legend>
                  {kinds.map((kind) => (
                    <label key={kind}>
                      <input
                        type="checkbox"
                        checked={selected.includes(kind)}
                        disabled={!session.capabilities[kind] || busy}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...selected, kind]
                              : selected.filter((value) => value !== kind),
                          )
                        }
                      />{" "}
                      {labels[kind]}
                    </label>
                  ))}
                </fieldset>
                {!session.capabilities.text && (
                  <small>
                    文本生成暂不可用。可以沿用公共词条，或新建草稿后手动填写。
                  </small>
                )}
                {blockedMedia && (
                  <p className="warn-text">
                    新词需要先有释义。请勾选文本生成，或先创建草稿并填写释义，再补素材。
                  </p>
                )}
                <div className="library-actions">
                  <span aria-live="polite">
                    {textCount} 个文本 · {imageCount} 张插画 · {audioCount}{" "}
                    段音频
                  </span>
                  <button
                    className="btn btn-primary"
                    disabled={busy || parsed.errors.length > 0 || blockedMedia}
                    onClick={() => void submit()}
                  >
                    {busy
                      ? "正在创建…"
                      : textCount + imageCount + audioCount > 0
                        ? "开始生成并保存草稿"
                        : "创建草稿"}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="warn-text">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}

function Editor({
  item,
  atlas,
  session,
  change,
  close,
}: {
  item: Item;
  atlas: Atlas;
  session: Session;
  change: (item?: Item) => Promise<void>;
  close: () => void;
}) {
  const [entry, setEntry] = useState(item.entry);
  const [hint, setHint] = useState(item.hint ?? "");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"preview" | "edit">(() =>
    item.entry.senses.length ? "preview" : "edit",
  );
  const [error, setError] = useState("");
  const discardDialog = useRef<HTMLDialogElement>(null);
  const discardId = useId();
  const dirty =
    JSON.stringify(entry) !== JSON.stringify(item.entry) ||
    hint !== (item.hint ?? "");
  const locked = busy || running(item);
  const canEdit = !locked;
  const preview = useMemo(
    () => makePersonalAtlas(atlas, session.user!, [item]),
    [atlas, session.user, item],
  );
  function patch(patch: Partial<Entry>) {
    setEntry((previous) => ({ ...previous, ...patch }));
  }
  async function action(fn: () => Promise<Item | undefined>) {
    setBusy(true);
    setError("");
    try {
      await change(await fn());
    } catch (error) {
      setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  const revision = item.revision;
  const path = `/drafts/${item.id}`;
  async function save() {
    const result = await library<Item>(
      path,
      request("PATCH", { entry, hint, revision }),
    );
    setMode("preview");
    return result;
  }
  function generate(names: Kind[]) {
    void action(() =>
      library<Item>(
        path + "/generate",
        request("POST", { kinds: names, revision }),
      ),
    );
  }
  function setExample(i: number, field: "en" | "zh", value: string) {
    const examples = Array.from(
      { length: 2 },
      (_, index) => entry.ex[index] ?? { en: "", zh: "" },
    );
    examples[i] = { ...examples[i], [field]: value };
    patch({ ex: examples });
  }
  return (
    <section className="library-editor" aria-label={`${item.entry.w} 草稿`}>
      <div className="library-actions">
        <button
          className="btn btn-ghost"
          aria-pressed={mode === "preview"}
          onClick={() => setMode("preview")}
        >
          预览已保存内容
        </button>
        <button
          className="btn btn-ghost"
          aria-pressed={mode === "edit"}
          onClick={() => setMode("edit")}
        >
          修改词条
        </button>
        <button
          className="btn btn-ghost"
          disabled={dirty || busy}
          onClick={close}
        >
          收起
        </button>
      </div>
      {dirty && (
        <p className="warn-text">
          有未保存的修改。
          <button
            className="link"
            onClick={() => {
              setEntry(item.entry);
              setHint(item.hint ?? "");
            }}
          >
            放弃修改
          </button>
        </p>
      )}
      {mode === "preview" && (
        <AtlasContext.Provider value={preview}>
          <EntryView entry={item.entry} mode="reveal" />
        </AtlasContext.Provider>
      )}
      {mode === "edit" && (
        <fieldset
          className="library-form library-edit-fields"
          disabled={!canEdit}
        >
          <Classification atlas={atlas} value={entry} change={patch} />
          <label>
            义项提示（重新生成文本时使用）
            <input
              value={hint}
              maxLength={160}
              onChange={(e) => setHint(e.target.value)}
            />
          </label>
          <div className="library-fields">
            <label>
              英式音标
              <input
                value={entry.uk}
                onChange={(e) => patch({ uk: e.target.value })}
              />
            </label>
            <label>
              美式音标
              <input
                value={entry.us}
                onChange={(e) => patch({ us: e.target.value })}
              />
            </label>
          </div>
          {Array.from({ length: Math.max(1, entry.senses.length) }, (_, i) => {
            const sense = entry.senses[i] ?? { pos: "", en: "", zh: "" };
            return (
              <fieldset className="library-fields" key={i}>
                <legend>{i === 0 ? "主要义项" : `义项 ${i + 1}`}</legend>
                {(["pos", "zh", "en"] as const).map((key) => (
                  <label key={key}>
                    {key === "pos"
                      ? "词性"
                      : key === "zh"
                        ? "中文释义"
                        : "英文释义"}
                    <input
                      value={sense[key]}
                      onChange={(e) => {
                        const senses = [...entry.senses];
                        senses[i] = { ...sense, [key]: e.target.value };
                        patch({ senses });
                      }}
                    />
                  </label>
                ))}
                {i > 0 && (
                  <button
                    type="button"
                    className="link"
                    onClick={() =>
                      patch({
                        senses: [
                          sense,
                          ...entry.senses.filter((_, index) => index !== i),
                        ],
                      })
                    }
                  >
                    设为主要义项
                  </button>
                )}
              </fieldset>
            );
          })}
          {entry.senses.length > 0 && entry.senses.length < 3 && (
            <button
              className="btn btn-ghost library-inline"
              onClick={() =>
                patch({
                  senses: [...entry.senses, { pos: "", zh: "", en: "" }],
                })
              }
            >
              添加义项
            </button>
          )}
          {[0, 1].map((i) => (
            <div key={i} className="library-fields">
              <label>
                {i === 0 ? "日常例句" : "雅思例句"}
                <textarea
                  rows={2}
                  value={entry.ex[i]?.en ?? ""}
                  onChange={(e) => setExample(i, "en", e.target.value)}
                />
              </label>
              <label>
                {i === 0 ? "日常例句译文" : "雅思例句译文"}
                <textarea
                  rows={2}
                  value={entry.ex[i]?.zh ?? ""}
                  onChange={(e) => setExample(i, "zh", e.target.value)}
                />
              </label>
            </div>
          ))}
          <label>
            常用搭配（每行一个，用「｜」分隔中英文）
            <textarea
              rows={3}
              value={entry.col.join("\n")}
              onChange={(e) => patch({ col: e.target.value.split("\n") })}
            />
          </label>
          {(["fam", "syn", "ant"] as const).map((field) => (
            <label key={field}>
              {field === "fam"
                ? "相关词形"
                : field === "syn"
                  ? "近义词"
                  : "反义词"}
              （每行一个）
              <textarea
                rows={2}
                value={entry[field].join("\n")}
                onChange={(e) => patch({ [field]: e.target.value.split("\n") })}
              />
            </label>
          ))}
          <label>
            用法提示
            <input
              value={entry.tip}
              onChange={(e) => patch({ tip: e.target.value })}
              maxLength={100}
            />
          </label>
          <button
            className="btn btn-primary library-inline"
            disabled={!dirty}
            onClick={() => void action(save)}
          >
            保存修改
          </button>
        </fieldset>
      )}
      <ul className="library-assets">
        {editorKinds.map((kind) => {
          const task = item.tasks[kind];
          const available =
            kind === "text"
              ? !!item.entry.senses.length
              : kind === "examples"
                ? item.entry.ex.some((ex) => ex.en && ex.zh)
                : !!item.entry.media?.[kind];
          return (
            <li key={kind}>
              <div>
                <strong>{labels[kind]}</strong>{" "}
                <small>
                  {task?.state === "running"
                    ? "生成中"
                    : task?.state === "queued"
                      ? "排队中"
                      : task?.state === "failed"
                        ? available
                          ? "生成失败，保留已有内容"
                          : "生成失败"
                        : available
                          ? "已就绪"
                          : "待补充"}
                </small>
                {task?.error && <p className="warn-text">{task.error}</p>}
              </div>
              <div className="library-actions">
                {!session.managed && (
                <button
                  className="btn btn-ghost"
                  disabled={
                    locked ||
                    dirty ||
                    !session.capabilities[kind] ||
                    (kind !== "text" && !item.entry.senses.length)
                  }
                  onClick={() => generate([kind])}
                >
                  {task?.state === "failed"
                    ? "重试"
                    : available
                      ? "重生成"
                      : "生成"}
                </button>
                )}
                {kind !== "text" && kind !== "examples" && (
                  <UploadAsset
                    kind={kind}
                    disabled={locked || dirty}
                    send={(file) =>
                      action(() =>
                        library<Item>(path + "/" + kind, {
                          method: "PUT",
                          body: file,
                          headers: { "X-Atlas-Revision": String(revision) },
                        }),
                      )
                    }
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className="warn-text">
          {error}
        </p>
      )}
      <button
        type="button"
        className="link"
        aria-haspopup="dialog"
        disabled={locked || dirty}
        onClick={() => discardDialog.current?.showModal()}
      >
        丢弃草稿
      </button>
      <dialog
        ref={discardDialog}
        className="library-discard-dialog"
        role="alertdialog"
        aria-labelledby={discardId}
        aria-describedby={discardId + "-details"}
      >
        <h2 id={discardId}>丢弃草稿？</h2>
        <p id={discardId + "-details"}>
          「<strong>{item.entry.w}</strong>」的这份草稿将被删除，无法恢复。
        </p>
        <form method="dialog" className="library-discard-actions">
          <button type="submit" className="btn btn-ghost">
            取消
          </button>
          <button
            type="button"
            className="btn library-discard-submit"
            disabled={locked || dirty}
            onClick={() => {
              discardDialog.current?.close();
              void action(async () => {
                await library(path, request("DELETE", { revision }));
                close();
                return undefined;
              });
            }}
          >
            丢弃草稿
          </button>
        </form>
      </dialog>
    </section>
  );
}

function UploadAsset({
  kind,
  send,
  disabled,
}: {
  kind: MediaKind;
  send: (file: File) => Promise<void>;
  disabled: boolean;
}) {
  return (
    <label className="btn btn-ghost library-upload">
      上传
      <input
        type="file"
        disabled={disabled}
        aria-label={`上传${labels[kind]}`}
        accept={
          kind === "img" ? "image/png,image/jpeg,image/webp" : "audio/mpeg,.mp3"
        }
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) void send(file);
        }}
      />
    </label>
  );
}

function Workspace({
  session,
  atlas,
  saved,
  refresh,
}: {
  session: Session;
  atlas: Atlas;
  saved: Item[];
  refresh: (notify?: boolean) => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<Item[]>([]);
  const [open, setOpen] = useState<string>();
  const [selected, setSelected] = useState<string[]>([]);
  const [classification, setClassification] = useState<{
    cefr?: string;
    topic?: string;
  }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [savedQuery, setSavedQuery] = useState("");
  const owner = session.user!.id;
  const readSequence = useRef(0);
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const turn = ++readSequence.current;
      const data = await library<{ owner: string; drafts: Item[] }>("/drafts", {
        signal,
      });
      if (
        !signal?.aborted &&
        turn === readSequence.current &&
        owner === data.owner
      )
        setDrafts(data.drafts);
    },
    [owner],
  );
  const pending = drafts.some(running);
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void reload(controller.signal).catch((error) => {
        if (!controller.signal.aborted) setError(failure(error));
      });
    load();
    const timer = window.setInterval(load, pending ? 1200 : 7000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [pending, reload]);
  const selection = drafts.filter(
    (item) => selected.includes(item.id) && !running(item) && item.id !== open,
  );
  const ready = selection.filter(eligible);
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (error) {
      setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  function view(page: "atlas" | "today", word?: string) {
    store.settings({ dataset: "personal" });
    go({ page }, word);
  }
  return (
    <>
      <div className="library-toolbar">
        <span>
          <LockKeyhole size={16} /> {session.user!.name} · 仅本人可见
        </span>
        <div className="library-actions">
          <button
            className="btn btn-ghost"
            onClick={() => {
              store.settings({ dataset: "open" });
              go({ page: "atlas" });
            }}
          >
            公共图鉴
          </button>
          <button
            className="btn btn-ghost"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await library("/logout", request("POST"));
                await refresh(true);
              })
            }
          >
            退出登录
          </button>
        </div>
      </div>
      <div className="library-workspace" style={session.managed ? { gridTemplateColumns: "1fr" } : undefined}>
        {!session.managed && <ImportPanel
          atlas={atlas}
          session={session}
          existing={[...drafts, ...saved]}
          reload={reload}
        />}
        {(!session.managed || drafts.length > 0) && <section className="panel library-queue">
          <div className="library-section-head">
            <h2>草稿</h2>
            <span aria-live="polite">
              {drafts.length} 项{pending ? " · 正在生成" : ""}
            </span>
          </div>
          {!drafts.length && (
            <p className="muted">
              添加单词后，在这里检查词条、试听并确认入库。
            </p>
          )}
          {!!drafts.length && (
            <>
              <div className="library-actions">
                <button
                  className="btn btn-ghost"
                  onClick={() =>
                    setSelected(
                      drafts
                        .filter((item) => eligible(item) && item.id !== open)
                        .slice(0, 50)
                        .map(({ id }) => id),
                    )
                  }
                >
                  选择可入库项
                </button>
                <button
                  className="btn btn-primary"
                  disabled={busy || !ready.length || ready.length > 50}
                  onClick={() =>
                    void run(async () => {
                      const result = await library<{ ids: string[] }>(
                        "/confirm",
                        request("POST", {
                          drafts: ready.map(({ id, revision }) => ({
                            id,
                            revision,
                          })),
                        }),
                      );
                      setSelected([]);
                      await Promise.all([reload(), refresh()]);
                      toast(`已入库 ${result.ids.length} 个词`, "ok");
                    })
                  }
                >
                  确认入库{ready.length ? `（${ready.length}）` : ""}
                </button>
              </div>
              {selection.length > 1 && (
                <details className="library-options">
                  <summary>
                    <ChevronDown size={16} /> 批量调整已选草稿分类
                  </summary>
                  <Classification
                    atlas={atlas}
                    auto
                    value={classification}
                    change={(patch) =>
                      setClassification({ ...classification, ...patch })
                    }
                  />
                  <button
                    className="btn btn-ghost library-inline"
                    disabled={
                      busy || (!classification.cefr && !classification.topic)
                    }
                    onClick={() =>
                      void run(async () => {
                        const results = await Promise.allSettled(
                          selection.map((item) =>
                            library(
                              `/drafts/${item.id}`,
                              request("PATCH", {
                                entry: {
                                  ...item.entry,
                                  cefr: classification.cefr || item.entry.cefr,
                                  topic:
                                    classification.topic || item.entry.topic,
                                },
                                hint: item.hint,
                                revision: item.revision,
                              }),
                            ),
                          ),
                        );
                        await reload();
                        const failed = results.filter(
                          (result) => result.status === "rejected",
                        ).length;
                        if (failed)
                          throw new Error(
                            `${failed} 条草稿未能更新，请检查后重试。`,
                          );
                        toast("分类已更新", "ok");
                      })
                    }
                  >
                    应用分类
                  </button>
                </details>
              )}
              <ul className="library-items">
                {drafts.map((item) => {
                  const isOpen = open === item.id;
                  const issues = Object.values(item.tasks).filter(
                    (task) => task.state === "failed",
                  ).length;
                  return (
                    <li key={item.id}>
                      <div className="library-item">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${item.entry.w}`}
                          disabled={running(item) || isOpen || busy}
                          checked={selected.includes(item.id) && !isOpen}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? [...selected, item.id]
                                : selected.filter((id) => id !== item.id),
                            )
                          }
                        />
                        <button
                          className="library-item-word"
                          type="button"
                          onClick={() => {
                            if (!open) setOpen(item.id);
                          }}
                          disabled={!!open}
                          aria-expanded={isOpen}
                        >
                          {item.entry.w}
                        </button>
                        <small>
                          {running(item)
                            ? "生成中"
                            : issues
                              ? `${issues} 项待补`
                              : eligible(item)
                                ? "可入库"
                                : "待完善"}
                        </small>
                      </div>
                      {isOpen && (
                        <Editor
                          key={item.revision}
                          item={item}
                          atlas={atlas}
                          session={session}
                          close={() => setOpen(undefined)}
                          change={async (next) => {
                            if (next)
                              setDrafts((old) =>
                                old.map((draft) =>
                                  draft.id === next.id ? next : draft,
                                ),
                              );
                            await reload();
                          }}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>}
      </div>
      <section className="panel library-saved">
        <div className="library-section-head">
          <h2>
            <BookOpen size={21} /> 已入库 <small>{saved.length} 词</small>
          </h2>
          <div className="library-actions">
            <button
              className="btn btn-ghost"
              disabled={!saved.length}
              onClick={() => view("atlas")}
            >
              查看分类
            </button>
            <button
              className="btn btn-primary"
              disabled={!saved.length}
              onClick={() => view("today")}
            >
              开始学习
            </button>
          </div>
        </div>
        {saved.length > 0 && (
          <>
            <label className="library-form">
              搜索已入库的词
              <input
                type="search"
                value={savedQuery}
                onChange={(e) => setSavedQuery(e.target.value)}
              />
            </label>
            <ul className="library-items">
              {saved
                .filter(
                  ({ entry }) =>
                    wordKey(entry.w).includes(wordKey(savedQuery)) ||
                    entry.senses.some(({ zh }) => zh.includes(savedQuery)),
                )
                .slice(0, 30)
                .map((item) => (
                  <li className="library-item" key={item.id}>
                    <button
                      className="library-item-word"
                      onClick={() => view("atlas", item.id)}
                    >
                      {item.entry.w}
                    </button>
                    <small>
                      {item.entry.cefr} ·{" "}
                      {
                        atlas.topics.find(
                          ([id]) => id === item.entry.topic,
                        )?.[1]
                      }
                    </small>
                    <button
                      className="btn btn-ghost"
                      disabled={busy || !!open}
                      onClick={() =>
                        void run(async () => {
                          const { id } = await library<{ id: string }>(
                            `/saved/${item.id}/edit`,
                            request("POST"),
                          );
                          await reload();
                          setOpen(id);
                        })
                      }
                    >
                      编辑草稿
                    </button>
                  </li>
                ))}
            </ul>
          </>
        )}
      </section>
      {error && (
        <p role="alert" className="warn-text">
          {error}
        </p>
      )}
    </>
  );
}

export function LibraryPage({
  atlas,
  session,
  saved,
  refresh,
  problem,
}: {
  atlas: Atlas;
  session: Session | null;
  saved: Item[];
  refresh: (notify?: boolean) => Promise<void>;
  problem: string;
}) {
  return (
    <div
      className={`page library-page${session?.user ? "" : " library-page-signed-out"}`}
    >
      {session?.user && (
        <header className="page-head">
          <h1 className="display">我的词库</h1>
          <p className="lede">把想学的词收进自己的图鉴。</p>
        </header>
      )}
      {problem && (
        <p role="alert" className="warn-text">
          {problem}{" "}
          <button className="link" onClick={() => void refresh()}>
            重试
          </button>
        </p>
      )}
      {session?.user ? (
        <Workspace
          key={session.user.id}
          atlas={atlas}
          session={session}
          saved={saved}
          refresh={refresh}
        />
      ) : session ? (
        <SignIn session={session} refresh={refresh} />
      ) : (
        !problem && <p role="status">正在检查登录状态…</p>
      )}
    </div>
  );
}
