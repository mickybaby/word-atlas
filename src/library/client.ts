import { MEDIA, type Atlas, type Entry, type WordRef } from "../atlas/types";

export const mediaKinds = ["img", "uk", "us", "ex", "ex2"] as const;
export type MediaKind = (typeof mediaKinds)[number];
export type Kind = "text" | "examples" | MediaKind;
export type Task = {
  state: "queued" | "running" | "ready" | "failed";
  error?: string;
};
export type UserRole = "admin" | "member" | "user";
export type Account = {
  id: string;
  name: string;
  admin?: boolean;
  role?: UserRole;
  mustChangePassword?: boolean;
  nickname?: string;
  bio?: string;
  avatar?: string | null;
};
export type Session = {
  user: Account | null;
  registration: boolean;
  managed?: boolean;
  invite: boolean;
  capabilities: Record<Kind, boolean>;
};
export type Item = {
  id: string;
  entry: Entry;
  tasks: Partial<Record<Kind, Task>>;
  revision: number;
  hint?: string;
  target?: string;
};
export type InputRow = {
  word: string;
  cefr?: string;
  topic?: string;
  hint?: string;
};
export const running = (item: Item) =>
  Object.values(item.tasks).some(
    (task) => task.state === "queued" || task.state === "running",
  );
export const eligible = (item: Item) =>
  !running(item) &&
  item.entry.senses.some((sense) => sense.zh) &&
  item.entry.ex.every((example) => !!example.en === !!example.zh) &&
  (!item.entry.ex[1]?.en || !!item.entry.ex[0]?.en);

export const sessionEvent = "word-atlas:account";
export class LibraryError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export async function library<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/library${path}`, {
    ...options,
    cache: "no-store",
  });
  if (!(res.headers.get("content-type") || "").includes("application/json"))
    throw new LibraryError("个人词库服务未启用。", res.ok ? 404 : res.status);
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && path !== "/login")
      window.dispatchEvent(new Event(sessionEvent));
    throw new LibraryError(data.error || "操作失败，请重试。", res.status);
  }
  return data as T;
}

export const request = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export function makePersonalAtlas(
  publicAtlas: Atlas,
  user: Account,
  records: Item[],
): Atlas {
  const entries = new Map(records.map(({ entry }) => [entry.id, entry]));
  const words: WordRef[] = [...entries.values()]
    .sort(
      (a, b) =>
        publicAtlas.cefr.indexOf(a.cefr) - publicAtlas.cefr.indexOf(b.cefr) ||
        a.w.localeCompare(b.w),
    )
    .map((entry, order) => ({
      id: entry.id,
      word: entry.w,
      zh: `${entry.senses[0]?.pos ?? ""} ${entry.senses[0]?.zh ?? ""}`.trim(),
      ipa: entry.uk || entry.us,
      cefr: Math.max(0, publicAtlas.cefr.indexOf(entry.cefr)),
      topic: Math.max(
        0,
        publicAtlas.topics.findIndex(([id]) => id === entry.topic),
      ),
      media: entry.m,
      order,
    }));
  const pick = (ref: WordRef | Entry) => entries.get(ref.id)?.media;
  return {
    id: `account-${user.id}`,
    kind: "private",
    name: "我的词库",
    count: words.length,
    illustrated: words.filter((word) => word.media & MEDIA.img).length,
    examples: [...entries.values()].reduce(
      (sum, entry) => sum + entry.ex.length,
      0,
    ),
    topics: publicAtlas.topics,
    cefr: publicAtlas.cefr,
    words,
    byId: new Map(words.map((word) => [word.id, word])),
    peek: (id) => entries.get(id),
    async entry(id) {
      const entry = entries.get(id);
      if (!entry) throw new Error("找不到这条个人词条。");
      return entry;
    },
    img: (ref) => pick(ref)?.img ?? null,
    audio: (ref, kind) => pick(ref)?.[kind] ?? null,
  };
}
