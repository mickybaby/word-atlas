import { Filter, Modal, Pill, Query, Table } from "../ui/AdminControls";
import { AdminAccess } from "./AdminAccess";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  History,
  Image,
  LibraryBig,
  Plus,
  Sparkles,
  Tags,
  Users,
  Settings2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Entry } from "../atlas/types";
import {
  library,
  mediaKinds,
  request,
  type Account,
  type Kind,
  type MediaKind,
} from "../library/client";
import { Logo } from "../ui/Logo";
import "../styles/admin.css";

type Topic = {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  published: number;
  drafts: number;
};
type Stage = "published" | "draft" | "withdrawn";
type Item = {
  id: string;
  entry: Entry;
  stage: Stage;
  revision: number;
  updatedAt: string;
};
type ImportRow = {
  line: number;
  word: string;
  cefr: string;
  topic: string;
  hint: string;
  status: "new" | "duplicate" | "invalid";
  message?: string;
  entryId?: string;
};
type Import = {
  id: string;
  filename: string;
  author: string;
  created_at: string;
  created: number;
  duplicates: number;
  invalid: number;
};
type ImportDetail = Import & { result: ImportRow[] };
type Job = {
  id: string;
  entry_id: string;
  word: string;
  kind: Kind;
  state: "queued" | "running" | "ready" | "failed";
  error?: string;
  created_at: string;
  finished_at?: string;
};
type Settings = {
  topics: Topic[];
  levels: string[];
  capabilities: Record<Kind, boolean>;
};
const tabs = [
  { id: "entries", label: "公共词条", icon: LibraryBig },
  { id: "topics", label: "主题管理", icon: Tags },
  { id: "imports", label: "导入记录", icon: History },
  { id: "jobs", label: "生成任务", icon: Sparkles },
  { id: "users", label: "用户管理", icon: Users },
  { id: "registration", label: "注册管理", icon: Settings2 },
] as const;
type Tab = (typeof tabs)[number]["id"];
const stages: Record<Stage, string> = {
  published: "已发布",
  draft: "草稿",
  withdrawn: "已下架",
};
const kinds: Record<Kind, string> = {
  text: "词条内容",
  examples: "例句",
  img: "插画",
  uk: "英式发音",
  us: "美式发音",
  ex: "日常例句音频",
  ex2: "雅思例句音频",
};
const jobStates: Record<Job["state"], string> = {
  queued: "排队中",
  running: "进行中",
  ready: "已完成",
  failed: "失败",
};
const mediaFields: MediaKind[] = [...mediaKinds];
const dt = (value?: string) =>
  value
    ? new Intl.DateTimeFormat("zh-CN", {
        dateStyle: "short",
        timeStyle: "short",
      }).format(new Date(value))
    : "—";
const admin = <T,>(path: string, options?: RequestInit) =>
  library<T>("/admin" + path, options);
const changed = () => window.dispatchEvent(new Event("atlas:catalog-changed"));
const message = (value: unknown) =>
  value instanceof Error ? value.message : "操作失败，请重试。";
const params = (values: Record<string, string>) =>
  new URLSearchParams(values).toString();
const imageAccept = "image/png,image/jpeg,image/webp";
const empty = (topic: string): Entry => ({
  id: "",
  w: "",
  uk: "",
  us: "",
  cefr: "B1",
  topic,
  m: 0,
  senses: [],
  ex: [],
  col: [],
  fam: [],
  syn: [],
  ant: [],
  tip: "",
});

function download(name: string, text: string) {
  const url = URL.createObjectURL(
    new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportErrors(rows: ImportRow[]) {
  const cell = (value: string | number) => {
    const text = String(value);
    const safe = /^[\s]*[=+@-]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  download(
    "待修正词条.csv",
    [
      "word,cefr,topic,hint,line,error",
      ...rows
        .filter((row) => row.status === "invalid")
        .map((row) =>
          [row.word, row.cefr, row.topic, row.hint, row.line, row.message || ""]
            .map(cell)
            .join(","),
        ),
    ].join("\n"),
  );
}

export function AdminPage({ account }: { account: Account | null }) {
  const [tab, setTab] = useState<Tab>("entries");
  const [settings, setSettings] = useState<Settings>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);
  const [stage, setStage] = useState<Stage>("published");
  const [q, setQ] = useState("");
  const [topic, setTopic] = useState("");
  const [level, setLevel] = useState("");
  const [media, setMedia] = useState("");
  const [page, setPage] = useState(1);
  const [entries, setEntries] = useState<{
    items: Item[];
    total: number;
    page: number;
  }>();
  const [records, setRecords] = useState<Import[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobState, setJobState] = useState("");
  const [jobKind, setJobKind] = useState("");
  const [jobQuery, setJobQuery] = useState("");
  const [topicQuery, setTopicQuery] = useState("");
  const [topicStatus, setTopicStatus] = useState("");
  const [importQuery, setImportQuery] = useState("");
  const [importStatus, setImportStatus] = useState("");
  const [editor, setEditor] = useState<Item | "new">();
  const [modal, setModal] = useState<
    | { type: "topic"; topic?: Topic }
    | { type: "migrate"; topic: Topic }
    | { type: "upload" }
    | { type: "import"; record: ImportDetail }
    | { type: "job"; job: Job }
    | { type: "state"; item: Item; action: "publish" | "withdraw" }
  >();
  const [selection, select] = useState<string[]>([]);

  function invalidate() {
    refresh((v) => v + 1);
    changed();
  }
  function switchTo(value: Tab) {
    setTab(value);
    setEditor(undefined);
    setError("");
    setNotice("");
  }
  function edit(item: Item) {
    switchTo("entries");
    setEditor(item);
  }
  async function openEntry(id: string) {
    await run(async () => edit(await admin<Item>(`/entries/${id}`)));
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!account?.admin) return;
    const abort = new AbortController();
    void admin<Settings>("/topics", { signal: abort.signal }).then(
      setSettings,
      (err) => {
        if (!abort.signal.aborted) setError(message(err));
      },
    );
    return () => abort.abort();
  }, [account?.admin, version]);
  const entryFilter = params({
    stage,
    q,
    topic,
    level,
    media,
    page: String(page),
  });
  const jobFilter = params({ q: jobQuery, state: jobState, kind: jobKind });
  useEffect(() => {
    if (!account?.admin) return;
    const abort = new AbortController();
    const opts = { signal: abort.signal };
    const failure = (err: unknown) => {
      if (!abort.signal.aborted) setError(message(err));
    };
    const load = () => {
      if (tab === "entries")
        void admin<NonNullable<typeof entries>>(
          "/entries?" + entryFilter,
          opts,
        ).then(setEntries, failure);
      else if (tab === "imports")
        void admin<{ imports: Import[] }>("/imports", opts).then(
          (data) => setRecords(data.imports),
          failure,
        );
      else if (tab === "jobs")
        void admin<{ jobs: Job[] }>("/jobs?" + jobFilter, opts).then(
          (data) => setJobs(data.jobs),
          failure,
        );
    };
    const debounce = window.setTimeout(load, 160);
    const interval =
      tab === "jobs" ? window.setInterval(load, 2000) : undefined;
    return () => {
      abort.abort();
      window.clearTimeout(debounce);
      window.clearInterval(interval);
    };
  }, [tab, entryFilter, jobFilter, account?.admin, version]);
  useEffect(() => {
    select([]);
  }, [entryFilter]);

  if (!account?.admin)
    return (
      <main className="wa-locked">
        <Logo />
        <h1>词库管理需要管理员权限</h1>
        <a className="wa-button" href={account ? "#/atlas" : "#/library"}>
          {account ? "返回公共图鉴" : "前往登录"}
        </a>
      </main>
    );

  const topics = settings?.topics ?? [];
  const topicName = (id: string) =>
    topics.find((x) => x.id === id)?.name || "—";
  const topicOptions = topics.map(
    ({ id, name }) => [id, name] as [string, string],
  );
  const available = topics.filter(
    (x) =>
      (!topicStatus || (topicStatus === "enabled") === x.enabled) &&
      x.name.includes(topicQuery.trim()),
  );
  const batches = records.filter(
    (x) =>
      x.filename.toLowerCase().includes(importQuery.trim().toLowerCase()) &&
      (!importStatus ||
        (importStatus === "invalid" ? x.invalid > 0 : x.invalid === 0)),
  );
  const title = editor
    ? editor === "new"
      ? "添加词条"
      : "编辑词条"
    : tabs.find((x) => x.id === tab)!.label;
  const importButton = (
    <button
      className="wa-button primary"
      onClick={() => {
        setError("");
        setModal({ type: "upload" });
      }}
    >
      <Upload size={16} />
      导入 CSV
    </button>
  );
  const maxPage = Math.max(1, Math.ceil((entries?.total ?? 0) / 20));

  return (
    <div className="wa-admin">
      <aside className="wa-side">
        <a className="wa-brand" href="#/" aria-label="词光首页">
          <Logo />
        </a>
        <nav aria-label="词库管理">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              aria-current={tab === id ? "page" : undefined}
              onClick={() => switchTo(id)}
            >
              <Icon size={17} />
              {label}
            </button>
          ))}
        </nav>
        <a className="wa-back" href="#/atlas">
          <ArrowLeft size={17} />
          返回学习页面
        </a>
      </aside>
      <main className="wa-main">
        <header className="wa-top">
          <span>词库管理</span>
          <span>
            {account.nickname || account.name} <Pill>管理员</Pill>
          </span>
        </header>
        <div className="wa-content">
          {(tab === "users" || tab === "registration") && (
            <AdminAccess key={tab} tab={tab} actor={account} />
          )}
          {tab !== "users" && tab !== "registration" && (
            <div className="wa-heading">
              <div>
                {editor && (
                  <button
                    className="wa-link wa-crumb"
                    onClick={() => setEditor(undefined)}
                  >
                    <ArrowLeft size={14} />
                    公共词条
                  </button>
                )}
                <h1>{title}</h1>
                <p>
                  {editor
                    ? editor === "new"
                      ? "补充词条内容后保存为草稿。"
                      : `${editor.entry.w} · ${stages[editor.stage]}`
                    : {
                        entries: "维护公共图鉴里的词条",
                        topics: "管理图鉴主题、顺序和启用状态",
                        imports: "查看每次 CSV 导入的结果和产生的草稿",
                        jobs: "查看生成进度，处理失败项",
                      }[tab]}
                </p>
              </div>
              {!editor && (
                <div className="wa-actions">
                  {tab === "entries" && (
                    <button
                      className="wa-button"
                      disabled={!settings}
                      onClick={() => setEditor("new")}
                    >
                      <Plus size={17} />
                      添加词条
                    </button>
                  )}
                  {tab === "topics" && (
                    <button
                      className="wa-button primary"
                      onClick={() => {
                        setError("");
                        setModal({ type: "topic" });
                      }}
                    >
                      <Plus size={17} />
                      新建主题
                    </button>
                  )}
                  {(tab === "entries" || tab === "imports") && importButton}
                </div>
              )}
            </div>
          )}
          {error && !modal && tab !== "users" && tab !== "registration" && (
            <p role="alert" className="wa-feedback danger">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="wa-feedback">
              {notice}
            </p>
          )}
          {editor && settings && (
            <EntryEditor
              key={editor === "new" ? "new" : editor.id}
              item={editor === "new" ? undefined : editor}
              settings={settings}
              onSaved={(item) => {
                setEditor(item);
                invalidate();
              }}
              onJobs={() => switchTo("jobs")}
              onState={(item, action) =>
                setModal({ type: "state", item, action })
              }
            />
          )}
          {!editor && tab === "entries" && (
            <section className="wa-card">
              <div className="wa-tabs" aria-label="词条状态">
                {Object.entries(stages).map(([key, label]) => (
                  <button
                    key={key}
                    aria-pressed={key === stage}
                    onClick={() => {
                      setStage(key as Stage);
                      setPage(1);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="wa-filters">
                <Query
                  value={q}
                  onChange={(value) => {
                    setQ(value);
                    setPage(1);
                  }}
                  label="搜索单词或中文释义"
                />
                <Filter
                  label="难度"
                  value={level}
                  onChange={(value) => {
                    setLevel(value);
                    setPage(1);
                  }}
                  options={[
                    ["", "全部难度"],
                    ...(settings?.levels ?? []).map(
                      (x) => [x, x] as [string, string],
                    ),
                  ]}
                />
                <Filter
                  label="主题"
                  value={topic}
                  onChange={(value) => {
                    setTopic(value);
                    setPage(1);
                  }}
                  options={[["", "全部主题"], ...topicOptions]}
                />
                <Filter
                  label="素材状态"
                  value={media}
                  onChange={(value) => {
                    setMedia(value);
                    setPage(1);
                  }}
                  options={[
                    ["", "全部素材"],
                    ["missing-image", "缺少插画"],
                    ["missing-audio", "缺少音频"],
                  ]}
                />
                <span className="wa-summary">
                  {entries
                    ? `共 ${entries.total.toLocaleString()} 条`
                    : "加载中…"}
                </span>
              </div>
              {selection.length > 0 && (
                <div className="wa-batch">
                  <span>已选 {selection.length} 条</span>
                  <button className="wa-link" onClick={() => select([])}>
                    取消选择
                  </button>
                  <button
                    className="wa-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const action =
                          stage === "published" ? "withdraw" : "publish";
                        if (
                          !window.confirm(
                            `确认${action === "withdraw" ? "下架" : "发布"}选中的 ${selection.length} 条词条？`,
                          )
                        )
                          return;
                        await admin(
                          "/entries/batch",
                          request("POST", {
                            action,
                            items: entries?.items
                              .filter((item) => selection.includes(item.id))
                              .map(({ id, revision }) => ({ id, revision })),
                          }),
                        );
                        select([]);
                        invalidate();
                        setNotice("已更新所选词条。");
                      })
                    }
                  >
                    {stage === "published" ? "批量下架" : "批量发布"}
                  </button>
                </div>
              )}
              <Table
                headings={[
                  "选择",
                  "单词",
                  "主要释义",
                  "难度",
                  "主题",
                  "插画与音频",
                  "最近更新",
                  "操作",
                ]}
                note={entries ? "没有符合条件的词条。" : "正在加载词条…"}
              >
                {(entries?.items ?? []).map((item) => (
                  <tr key={item.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`选择 ${item.entry.w}`}
                        checked={selection.includes(item.id)}
                        onChange={(e) =>
                          select(
                            e.target.checked
                              ? [...selection, item.id]
                              : selection.filter((x) => x !== item.id),
                          )
                        }
                      />
                    </td>
                    <td>
                      <div className="wa-word">
                        {item.entry.media?.img && (
                          <img
                            loading="lazy"
                            src={`${item.entry.media.img}&size=thumb`}
                            alt=""
                          />
                        )}
                        <div>
                          <b>{item.entry.w}</b>
                          <small>{item.entry.uk || item.entry.us}</small>
                        </div>
                      </div>
                    </td>
                    <td>{item.entry.senses[0]?.zh || "—"}</td>
                    <td>
                      <Pill>{item.entry.cefr}</Pill>
                    </td>
                    <td>{topicName(item.entry.topic)}</td>
                    <td>
                      <Pill tone={item.entry.media?.img ? "good" : ""}>
                        {item.entry.media?.img ? "有图" : "缺图"}
                      </Pill>{" "}
                      <span className="wa-muted">
                        {
                          mediaFields
                            .slice(1)
                            .filter((k) => item.entry.media?.[k]).length
                        }
                        /4
                      </span>
                    </td>
                    <td className="wa-muted">{dt(item.updatedAt)}</td>
                    <td>
                      <button className="wa-link" onClick={() => edit(item)}>
                        编辑
                      </button>
                    </td>
                  </tr>
                ))}
              </Table>
              <div className="wa-footer">
                <span>每页 20 条</span>
                <div className="wa-actions">
                  <button
                    className="wa-icon"
                    aria-label="上一页"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => p - 1)}
                  >
                    <ChevronLeft size={17} />
                  </button>
                  <span>
                    {page} / {maxPage}
                  </span>
                  <button
                    className="wa-icon"
                    aria-label="下一页"
                    disabled={page >= maxPage}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    <ChevronRight size={17} />
                  </button>
                </div>
              </div>
            </section>
          )}
          {!editor && tab === "topics" && (
            <section className="wa-card">
              <div className="wa-filters">
                <Query
                  label="搜索主题名称"
                  value={topicQuery}
                  onChange={setTopicQuery}
                />
                <Filter
                  label="主题状态"
                  value={topicStatus}
                  onChange={setTopicStatus}
                  options={[
                    ["", "全部状态"],
                    ["enabled", "已启用"],
                    ["disabled", "已停用"],
                  ]}
                />
                <span className="wa-summary">共 {available.length} 个主题</span>
              </div>
              <Table
                headings={[
                  "主题名称",
                  "排序",
                  "状态",
                  "已发布词数",
                  "草稿数",
                  "操作",
                ]}
              >
                {available.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <b>{item.name}</b>
                    </td>
                    <td>{item.position}</td>
                    <td>
                      <Pill tone={item.enabled ? "good" : ""}>
                        {item.enabled ? "已启用" : "已停用"}
                      </Pill>
                    </td>
                    <td>{item.published}</td>
                    <td>{item.drafts}</td>
                    <td>
                      <div className="wa-actions">
                        <button
                          className="wa-link"
                          onClick={() => {
                            setError("");
                            setModal({ type: "topic", topic: item });
                          }}
                        >
                          编辑
                        </button>
                        <button
                          className="wa-link"
                          onClick={() => {
                            setError("");
                            setModal({ type: "migrate", topic: item });
                          }}
                        >
                          迁移词条
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </Table>
            </section>
          )}
          {!editor && tab === "imports" && (
            <section className="wa-card">
              <div className="wa-filters">
                <Query
                  label="搜索文件名"
                  value={importQuery}
                  onChange={setImportQuery}
                />
                <Filter
                  label="导入结果"
                  value={importStatus}
                  onChange={setImportStatus}
                  options={[
                    ["", "全部结果"],
                    ["ok", "无需修正"],
                    ["invalid", "有待修正"],
                  ]}
                />
                <span className="wa-summary">共 {batches.length} 批</span>
              </div>
              <Table
                headings={[
                  "文件",
                  "导入时间",
                  "提交人",
                  "新增草稿",
                  "已存在",
                  "待修正",
                  "操作",
                ]}
              >
                {batches.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <b>{item.filename}</b>
                    </td>
                    <td>{dt(item.created_at)}</td>
                    <td>{item.author}</td>
                    <td>{item.created}</td>
                    <td>{item.duplicates}</td>
                    <td>{item.invalid}</td>
                    <td>
                      <button
                        className="wa-link"
                        disabled={busy}
                        onClick={() =>
                          void run(async () =>
                            setModal({
                              type: "import",
                              record: await admin<ImportDetail>(
                                `/imports/${item.id}`,
                              ),
                            }),
                          )
                        }
                      >
                        查看详情
                      </button>
                    </td>
                  </tr>
                ))}
              </Table>
            </section>
          )}
          {!editor && tab === "jobs" && (
            <section className="wa-card">
              <div className="wa-filters">
                <Query
                  label="搜索词条或任务编号"
                  value={jobQuery}
                  onChange={setJobQuery}
                />
                <Filter
                  label="生成类型"
                  value={jobKind}
                  onChange={setJobKind}
                  options={[["", "全部类型"], ...Object.entries(kinds)]}
                />
                <Filter
                  label="任务状态"
                  value={jobState}
                  onChange={setJobState}
                  options={[["", "全部状态"], ...Object.entries(jobStates)]}
                />
                <span className="wa-summary">共 {jobs.length} 项</span>
              </div>
              <Table
                headings={["词条", "生成内容", "状态", "发起时间", "操作"]}
              >
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td>
                      <b>{job.word}</b>
                      <small>{job.id.slice(0, 8)}</small>
                    </td>
                    <td>{kinds[job.kind]}</td>
                    <td>
                      <Pill
                        tone={
                          job.state === "failed"
                            ? "danger"
                            : job.state === "ready"
                              ? "good"
                              : "pending"
                        }
                      >
                        {jobStates[job.state]}
                      </Pill>
                    </td>
                    <td>{dt(job.created_at)}</td>
                    <td>
                      <button
                        className="wa-link"
                        onClick={() => {
                          setError("");
                          setModal({ type: "job", job });
                        }}
                      >
                        查看详情
                      </button>
                    </td>
                  </tr>
                ))}
              </Table>
            </section>
          )}
        </div>
      </main>
      {modal && (
        <Modal
          title={
            modal.type === "topic"
              ? modal.topic
                ? "编辑主题"
                : "新建主题"
              : modal.type === "migrate"
                ? "迁移主题词条"
                : modal.type === "upload"
                  ? "导入 CSV"
                  : modal.type === "import"
                    ? "导入详情"
                    : modal.type === "state"
                      ? modal.action === "publish"
                        ? "发布词条"
                        : "下架词条"
                      : "生成任务详情"
          }
          close={() => {
            if (!busy) {
              setModal(undefined);
              setError("");
            }
          }}
        >
          {error && (
            <p role="alert" className="wa-feedback danger">
              {error}
            </p>
          )}
          {modal.type === "topic" && (
            <TopicForm
              topic={modal.topic}
              busy={busy}
              save={(input) =>
                void run(async () => {
                  await admin(
                    modal.topic ? `/topics/${modal.topic.id}` : "/topics",
                    request(modal.topic ? "PATCH" : "POST", input),
                  );
                  setModal(undefined);
                  invalidate();
                  setNotice("主题已保存。");
                })
              }
            />
          )}
          {modal.type === "migrate" && (
            <form
              className="wa-stack"
              onSubmit={(event) => {
                event.preventDefault();
                const target = new FormData(event.currentTarget).get("target");
                void run(async () => {
                  const data = await admin<{ migrated: number }>(
                    `/topics/${modal.topic.id}/migrate`,
                    request("POST", { target }),
                  );
                  setModal(undefined);
                  invalidate();
                  setNotice(`已迁移 ${data.migrated} 条词条。`);
                });
              }}
            >
              <p>将「{modal.topic.name}」下的词条转到另一个主题。</p>
              <label>
                目标主题
                <select name="target" required defaultValue="">
                  <option value="" disabled>
                    请选择目标主题
                  </option>
                  {topics
                    .filter((x) => x.enabled && x.id !== modal.topic.id)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              </label>
              <div className="wa-form-actions">
                <button className="wa-button primary" disabled={busy}>
                  确认迁移
                </button>
              </div>
            </form>
          )}
          {modal.type === "upload" && (
            <ImportForm
              busy={busy}
              run={run}
              openEntry={(id) => {
                setModal(undefined);
                void openEntry(id);
              }}
              imported={(count) => {
                setModal(undefined);
                invalidate();
                setStage("draft");
                setPage(1);
                switchTo("entries");
                setNotice(`已保存 ${count} 条草稿。`);
              }}
            />
          )}
          {modal.type === "import" && (
            <>
              <p>
                {modal.record.filename} · {modal.record.author} ·{" "}
                {dt(modal.record.created_at)}
              </p>
              <ImportRows
                rows={modal.record.result}
                openEntry={(id) => {
                  setModal(undefined);
                  void openEntry(id);
                }}
                saved
              />
              {modal.record.result.some((row) => row.status === "invalid") && (
                <div className="wa-form-actions">
                  <button
                    className="wa-button"
                    onClick={() => exportErrors(modal.record.result)}
                  >
                    下载错误行
                  </button>
                </div>
              )}
            </>
          )}
          {modal.type === "job" &&
            (() => {
              const job = jobs.find((x) => x.id === modal.job.id) || modal.job;
              return (
                <div className="wa-stack">
                  <p>
                    {job.word} · {kinds[job.kind]} · {dt(job.created_at)}
                  </p>
                  <div>
                    <Pill tone={job.state === "failed" ? "danger" : "good"}>
                      {jobStates[job.state]}
                    </Pill>
                  </div>
                  {job.error && (
                    <p className="wa-feedback danger">{job.error}</p>
                  )}
                  <div className="wa-form-actions">
                    <button
                      className="wa-button"
                      onClick={() => {
                        setModal(undefined);
                        void openEntry(job.entry_id);
                      }}
                    >
                      查看词条
                    </button>
                    {job.state === "failed" && (
                      <button
                        className="wa-button primary"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await admin(
                              `/jobs/${job.id}/retry`,
                              request("POST", {}),
                            );
                            setModal(undefined);
                            refresh((v) => v + 1);
                            setNotice("已重新排队。");
                          })
                        }
                      >
                        重试失败项
                      </button>
                    )}
                  </div>
                </div>
              );
            })()}
          {modal.type === "state" && (
            <>
              <p>
                确认{modal.action === "publish" ? "公开发布" : "下架"}「
                {modal.item.entry.w}」？
              </p>
              <div className="wa-form-actions">
                <button
                  className="wa-button primary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const item = await admin<Item>(
                        `/entries/${modal.item.id}/${modal.action}`,
                        request("POST", { revision: modal.item.revision }),
                      );
                      setEditor(item);
                      setModal(undefined);
                      invalidate();
                      setNotice(
                        modal.action === "publish"
                          ? "词条已发布。"
                          : "词条已下架。",
                      );
                    })
                  }
                >
                  确认{modal.action === "publish" ? "发布" : "下架"}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
    </div>
  );
}

function TopicForm({
  topic,
  busy,
  save,
}: {
  topic?: Topic;
  busy: boolean;
  save: (input: {
    name: string;
    position: number | null;
    enabled: boolean;
  }) => void;
}) {
  return (
    <form
      className="wa-stack"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const position = String(data.get("position"));
        save({
          name: String(data.get("name")).trim(),
          position: position ? Number(position) : null,
          enabled: data.has("enabled"),
        });
      }}
    >
      <label>
        主题名称
        <input
          name="name"
          required
          maxLength={80}
          defaultValue={topic?.name}
          autoFocus
        />
      </label>
      <label>
        排序
        <input
          name="position"
          type="number"
          step="1"
          min="-1000000"
          max="1000000"
          required={!!topic}
          placeholder="留空时排在列表末尾"
          defaultValue={topic?.position}
        />
      </label>
      <label className="wa-check">
        <input
          name="enabled"
          type="checkbox"
          defaultChecked={topic?.enabled ?? true}
        />
        启用主题
      </label>
      <div className="wa-form-actions">
        <button className="wa-button primary" disabled={busy}>
          {topic ? "保存修改" : "创建主题"}
        </button>
      </div>
    </form>
  );
}
function ImportRows({
  rows,
  openEntry,
  saved = false,
}: {
  rows: ImportRow[];
  openEntry: (id: string) => void;
  saved?: boolean;
}) {
  return (
    <div className="wa-preview">
      <Table headings={["CSV 行号", "单词或短语", "难度", "主题", "结果"]}>
        {rows.map((row, index) => (
          <tr key={index}>
            <td>第 {row.line} 行</td>
            <td>
              <b>{row.word || "—"}</b>
            </td>
            <td>{row.cefr || "—"}</td>
            <td>{row.topic || "—"}</td>
            <td>
              <Pill
                tone={
                  row.status === "new"
                    ? "good"
                    : row.status === "invalid"
                      ? "danger"
                      : ""
                }
              >
                {row.status === "new"
                  ? saved
                    ? "已存为草稿"
                    : "待新增"
                  : row.status === "duplicate"
                    ? "已存在"
                    : "待修正"}
              </Pill>
              {row.entryId && (
                <button
                  className="wa-link wa-row-link"
                  onClick={() => openEntry(row.entryId!)}
                >
                  {row.status === "new" ? "查看草稿" : "查看词条"}
                </button>
              )}
              {row.message && !row.entryId && <small>{row.message}</small>}
            </td>
          </tr>
        ))}
      </Table>
    </div>
  );
}
function ImportForm({
  busy,
  run,
  imported,
  openEntry,
}: {
  busy: boolean;
  run: (fn: () => Promise<void>) => Promise<void>;
  imported: (count: number) => void;
  openEntry: (id: string) => void;
}) {
  const [file, setFile] = useState<File>();
  const [prepared, setPrepared] = useState<{
    csv: string;
    filename: string;
    rows: ImportRow[];
  }>();
  const count =
    prepared?.rows.filter((row) => row.status === "new").length ?? 0;
  return (
    <div className="wa-stack">
      <label
        className="wa-drop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (busy) return;
          setFile(e.dataTransfer.files[0]);
          setPrepared(undefined);
        }}
      >
        <Upload size={24} />
        <b>{file?.name || "选择或拖放 CSV 文件"}</b>
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          onChange={(e) => {
            setFile(e.target.files?.[0]);
            setPrepared(undefined);
          }}
        />
      </label>
      <div className="wa-actions">
        <button
          className="wa-link"
          onClick={() =>
            download(
              "词条导入模板.csv",
              "word,cefr,topic,hint\npaper lantern,B1,文化,纸灯笼\n",
            )
          }
        >
          下载 CSV 模板
        </button>
        <span className="wa-muted">
          每行一个单词或短语，难度、主题和义项提示可选。
        </span>
      </div>
      {prepared && (
        <>
          <div className="wa-actions">
            <Pill tone="good">{count} 待新增</Pill>
            <Pill>
              {prepared.rows.filter((x) => x.status === "duplicate").length}{" "}
              已存在
            </Pill>
            <Pill tone="danger">
              {prepared.rows.filter((x) => x.status === "invalid").length}{" "}
              待修正
            </Pill>
          </div>
          <ImportRows rows={prepared.rows} openEntry={openEntry} />
        </>
      )}
      <div className="wa-form-actions">
        {prepared?.rows.some((row) => row.status === "invalid") && (
          <button
            className="wa-button"
            onClick={() => exportErrors(prepared.rows)}
          >
            下载错误行
          </button>
        )}
        {prepared ? (
          <button
            className="wa-button primary"
            disabled={busy || count === 0}
            onClick={() =>
              void run(async () => {
                const result = await admin<{ created: number }>(
                  "/imports",
                  request("POST", {
                    csv: prepared.csv,
                    filename: prepared.filename,
                  }),
                );
                imported(result.created);
              })
            }
          >
            保存 {count} 条草稿
          </button>
        ) : (
          <button
            className="wa-button primary"
            disabled={busy || !file}
            onClick={() =>
              void run(async () => {
                if (!file || file.size > 450000)
                  throw new Error("请选择不超过 450 KB 的 CSV 文件。");
                const csv = await file.text();
                const { rows } = await admin<{ rows: ImportRow[] }>(
                  "/imports/preview",
                  request("POST", { csv }),
                );
                setPrepared({ csv, rows, filename: file.name });
              })
            }
          >
            检查导入内容
          </button>
        )}
      </div>
    </div>
  );
}
function EntryEditor({
  item,
  settings,
  onSaved,
  onJobs,
  onState,
}: {
  item?: Item;
  settings: Settings;
  onSaved: (item: Item) => void;
  onJobs: () => void;
  onState: (item: Item, action: "publish" | "withdraw") => void;
}) {
  const first =
    settings.topics.find((t) => t.id === "thinking" && t.enabled) ||
    settings.topics.find((t) => t.enabled);
  const [entry, setEntry] = useState(item?.entry ?? empty(first?.id ?? ""));
  const [hint, setHint] = useState(
    (item?.entry as (Entry & { hint?: string }) | undefined)?.hint ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [recommend, setRecommend] = useState<string>();
  const [upload, setUpload] = useState<{ file: File; url: string }>();
  const previousRevision = useRef(item?.revision);
  useEffect(() => {
    if (item?.revision !== previousRevision.current) {
      previousRevision.current = item?.revision;
      if (item) setEntry(item.entry);
    }
  }, [item]);
  useEffect(
    () => () => {
      if (upload) URL.revokeObjectURL(upload.url);
    },
    [upload],
  );
  const choice = settings.topics.find((t) => t.id === recommend);
  const activeTopic = (topic: Topic) =>
    topic.enabled || topic.id === item?.entry.topic;
  const patch = <K extends keyof Entry>(key: K, value: Entry[K]) =>
    setEntry((prev) => ({ ...prev, [key]: value }));
  const updateExample = (index: number, field: "en" | "zh", value: string) => {
    const examples = [0, 1].map((i) => ({
      ...{ en: "", zh: "" },
      ...entry.ex[i],
    }));
    examples[index][field] = value;
    patch("ex", examples);
  };
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      const result = await admin<Item>(
        item ? `/entries/${item.id}` : "/entries",
        request(item ? "PATCH" : "POST", {
          entry,
          hint,
          revision: item?.revision,
        }),
      );
      onSaved(result);
    });
  }
  async function generate(kind: Kind) {
    if (!item) return;
    await run(async () => {
      await admin(
        `/entries/${item.id}/generate`,
        request("POST", { kinds: [kind], revision: item.revision }),
      );
      onJobs();
    });
  }
  async function sendUpload(kind: MediaKind, file: File) {
    if (!item) return;
    await run(async () => {
      const result = await admin<Item>(`/entries/${item.id}/${kind}`, {
        method: "PUT",
        headers: { "x-atlas-revision": String(item.revision) },
        body: file,
      });
      setUpload(undefined);
      onSaved(result);
    });
  }
  return (
    <>
      {error && !upload && (
        <p className="wa-feedback danger" role="alert">
          {error}
        </p>
      )}
      <div className="wa-edit-grid">
        <form className="wa-card wa-block wa-stack" onSubmit={save}>
          <h2>词条内容</h2>
          <div className="wa-fields two">
            <label>
              单词或短语
              <input
                required
                maxLength={80}
                value={entry.w}
                onChange={(e) => patch("w", e.target.value)}
              />
            </label>
            <label>
              难度
              <select
                value={entry.cefr}
                onChange={(e) => patch("cefr", e.target.value)}
              >
                {settings.levels.map((l) => (
                  <option key={l}>{l}</option>
                ))}
              </select>
            </label>
            <label>
              英式音标
              <input
                value={entry.uk}
                onChange={(e) => patch("uk", e.target.value)}
              />
            </label>
            <label>
              美式音标
              <input
                value={entry.us}
                onChange={(e) => patch("us", e.target.value)}
              />
            </label>
            <label>
              主题
              <select
                required
                value={entry.topic}
                onChange={(e) => patch("topic", e.target.value)}
              >
                {settings.topics.filter(activeTopic).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              义项提示
              <input
                value={hint}
                maxLength={160}
                onChange={(e) => setHint(e.target.value)}
              />
            </label>
          </div>
          <div className="wa-actions">
            {settings.capabilities.text && (
              <button
                type="button"
                className="wa-link"
                disabled={busy || !entry.w.trim()}
                onClick={() =>
                  void run(async () =>
                    setRecommend(
                      (
                        await admin<{ topic: string }>(
                          "/recommend",
                          request("POST", { word: entry.w, hint }),
                        )
                      ).topic,
                    ),
                  )
                }
              >
                AI 推荐主题
              </button>
            )}
            {choice && (
              <button
                type="button"
                className="wa-link"
                onClick={() => {
                  patch("topic", choice.id);
                  setRecommend(undefined);
                }}
              >
                使用「{choice.name}」
              </button>
            )}
          </div>
          <h2 className="wa-divided">释义与例句</h2>
          <div className="wa-stack">
            {entry.senses.map((sense, index) => (
              <div className="wa-sense" key={index}>
                {(["pos", "zh", "en"] as const).map((field, i) => (
                  <input
                    key={field}
                    aria-label={`义项 ${index + 1} ${["词性", "中文释义", "英文释义"][i]}`}
                    placeholder={["词性", "中文释义", "英文释义"][i]}
                    value={sense[field]}
                    onChange={(e) =>
                      patch(
                        "senses",
                        entry.senses.map((s, j) =>
                          j === index ? { ...s, [field]: e.target.value } : s,
                        ),
                      )
                    }
                  />
                ))}
                <button
                  type="button"
                  className="wa-icon"
                  aria-label={`删除义项 ${index + 1}`}
                  onClick={() =>
                    patch(
                      "senses",
                      entry.senses.filter((_, j) => j !== index),
                    )
                  }
                >
                  <X size={17} />
                </button>
              </div>
            ))}
            {entry.senses.length < 3 && (
              <button
                type="button"
                className="wa-link wa-start"
                onClick={() =>
                  patch("senses", [
                    ...entry.senses,
                    { pos: "", zh: "", en: "" },
                  ])
                }
              >
                <Plus size={16} />
                添加义项
              </button>
            )}
            {["日常", "雅思"].map((name, index) => (
              <div className="wa-fields two" key={name}>
                <label>
                  {name}例句
                  <input
                    value={entry.ex[index]?.en ?? ""}
                    onChange={(e) => updateExample(index, "en", e.target.value)}
                  />
                </label>
                <label>
                  中文翻译
                  <input
                    value={entry.ex[index]?.zh ?? ""}
                    onChange={(e) => updateExample(index, "zh", e.target.value)}
                  />
                </label>
              </div>
            ))}
            <div className="wa-details">
              <details>
                <summary>更多词条信息</summary>
                <div className="wa-fields two">
                  {(
                    [
                      ["col", "搭配"],
                      ["fam", "词族"],
                      ["syn", "同义词"],
                      ["ant", "反义词"],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key}>
                      {label}
                      <textarea
                        value={entry[key].join("\n")}
                        onChange={(e) => patch(key, e.target.value.split("\n"))}
                        rows={3}
                        placeholder="每行一个"
                      />
                    </label>
                  ))}
                  <label>
                    用法提示
                    <input
                      value={entry.tip}
                      onChange={(e) => patch("tip", e.target.value)}
                    />
                  </label>
                  <label>
                    备注
                    <input
                      value={entry.note || ""}
                      onChange={(e) => patch("note", e.target.value)}
                    />
                  </label>
                </div>
              </details>
            </div>
          </div>
          <div className="wa-actions">
            <button className="wa-button primary" type="submit" disabled={busy}>
              <Check size={16} />
              {item ? "保存修改" : "保存为草稿"}
            </button>
            {item?.stage === "published" ? (
              <>
                <a
                  className="wa-button"
                  href={`#/atlas?w=${encodeURIComponent(item.id)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  预览词条
                </a>
                <button
                  type="button"
                  className="wa-button"
                  onClick={() => onState(item, "withdraw")}
                >
                  下架词条
                </button>
              </>
            ) : (
              item && (
                <button
                  type="button"
                  className="wa-button"
                  onClick={() => onState(item, "publish")}
                >
                  {item.stage === "withdrawn" ? "重新发布" : "发布词条"}
                </button>
              )
            )}
            {item && settings.capabilities.text && (
              <button
                type="button"
                className="wa-link"
                disabled={busy}
                onClick={() => void generate("text")}
              >
                生成词条内容
              </button>
            )}
            {item && settings.capabilities.examples && (
              <button
                type="button"
                className="wa-link"
                disabled={busy}
                onClick={() => void generate("examples")}
              >
                生成例句
              </button>
            )}
          </div>
        </form>
        <section className="wa-card wa-block wa-media wa-stack">
          <h2>插画与音频</h2>
          {item?.entry.media?.img ? (
            <img
              className="wa-art"
              src={item.entry.media.img}
              alt={`${item.entry.w} 的插画`}
            />
          ) : (
            <div className="wa-art missing">
              <Image size={25} />
              暂无插画
            </div>
          )}
          {item ? (
            <div className="wa-actions">
              <label className="wa-button wa-file">
                <Upload size={15} />{" "}
                {item.entry.media?.img ? "上传替换" : "上传插画"}
                <input
                  type="file"
                  accept={imageAccept}
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) {
                      setError("");
                      setUpload({ file, url: URL.createObjectURL(file) });
                    }
                  }}
                />
              </label>
              {settings.capabilities.img && (
                <button
                  className="wa-button"
                  disabled={busy}
                  onClick={() => void generate("img")}
                >
                  <Sparkles size={15} />
                  {item.entry.media?.img ? "重新生成" : "生成插画"}
                </button>
              )}
            </div>
          ) : (
            <p className="wa-muted">保存草稿后可以上传或生成素材。</p>
          )}
          <h2 className="wa-divided">音频</h2>
          {mediaFields
            .filter((k) => k !== "img")
            .map((kind) => (
              <div className="wa-audio" key={kind}>
                <div className="wa-actions">
                  <strong>{kinds[kind]}</strong>
                  <Pill tone={item?.entry.media?.[kind] ? "good" : ""}>
                    {item?.entry.media?.[kind] ? "已就绪" : "待补充"}
                  </Pill>
                </div>
                {item?.entry.media?.[kind] && (
                  <audio
                    aria-label={kinds[kind]}
                    controls
                    preload="none"
                    src={item.entry.media[kind]}
                  />
                )}
                {item && (
                  <div className="wa-actions">
                    <label className="wa-file wa-link">
                      上传 MP3
                      <input
                        type="file"
                        accept="audio/mpeg,.mp3"
                        disabled={busy}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (file) void sendUpload(kind, file);
                        }}
                      />
                    </label>
                    {settings.capabilities[kind] && (
                      <button
                        className="wa-link"
                        disabled={busy}
                        onClick={() => void generate(kind)}
                      >
                        生成
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
        </section>
      </div>
      {upload && (
        <Modal
          title="替换插画"
          close={() => {
            if (!busy) {
              setUpload(undefined);
              setError("");
            }
          }}
        >
          <div className="wa-fields two">
            <div>
              <b>当前插画</b>
              {item?.entry.media?.img ? (
                <img
                  className="wa-art"
                  src={item.entry.media.img}
                  alt="当前插画"
                />
              ) : (
                <div className="wa-art missing">暂无插画</div>
              )}
            </div>
            <div>
              <b>新插画</b>
              <img className="wa-art" src={upload.url} alt="新插画预览" />
            </div>
          </div>
          {error && (
            <p className="wa-feedback danger" role="alert">
              {error}
            </p>
          )}
          <div className="wa-form-actions">
            <button
              className="wa-button primary"
              disabled={busy}
              onClick={() => void sendUpload("img", upload.file)}
            >
              保存新插画
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
