import { library, LibraryError, request } from "../library/client";
import type { DayStat, Progress } from "./store";

export type SyncStatus = "loading" | "saving" | "synced" | "error";
type Remote = {
  revision: number;
  progress: unknown;
  mutation_id: string | null;
  recent_mutations: string[];
};
type Attempt = { id: string; progress: Progress };
type Cache = {
  base: Progress;
  desired: Progress;
  revision: number;
  dirty: boolean;
  pending?: Attempt;
};
const same = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

function applyList(
  local: string[],
  previous: string[],
  remote: string[],
  max: number,
) {
  if (same(local, previous)) return remote;
  const before = new Set(previous);
  const now = new Set(local);
  return [
    ...new Set([
      ...local.filter((id) => !before.has(id)),
      ...remote.filter((id) => !before.has(id) || now.has(id)),
    ]),
  ].slice(0, max);
}

export function mergeProgress(
  base: Progress,
  local: Progress,
  remote: Progress,
): Progress {
  const cards = { ...remote.cards };
  for (const word of new Set([
    ...Object.keys(base.cards),
    ...Object.keys(local.cards),
  ])) {
    const next = local.cards[word];
    const previous = base.cards[word];
    const current = remote.cards[word];
    if (same(next, previous)) continue;
    if (!next) {
      if (same(current, previous)) delete cards[word];
    } else if (
      same(current, previous) ||
      !current ||
      (next.last ?? next.seen) >= (current.last ?? current.seen)
    ) {
      cards[word] = next;
    }
  }
  const days = { ...remote.days };
  for (const date of new Set([
    ...Object.keys(base.days),
    ...Object.keys(local.days),
  ])) {
    const before = base.days[date];
    const after = local.days[date];
    const current = remote.days[date];
    if (same(before, after)) continue;
    if (same(before, current)) {
      if (after) days[date] = after;
      else delete days[date];
    } else if (after) {
      const total = (key: keyof DayStat) =>
        Math.max(0, (current?.[key] ?? 0) + after[key] - (before?.[key] ?? 0));
      days[date] = {
        n: total("n"),
        r: total("r"),
        c: total("c"),
        t: total("t"),
      };
    }
  }
  const previousTyping = new Set(base.typing.map((t) => JSON.stringify(t)));
  const localTyping = new Set(local.typing.map((t) => JSON.stringify(t)));
  const typing = new Map(
    remote.typing.flatMap((t) => {
      const key = JSON.stringify(t);
      return previousTyping.has(key) && !localTyping.has(key)
        ? []
        : [[key, t] as const];
    }),
  );
  for (const round of local.typing) {
    const key = JSON.stringify(round);
    if (!previousTyping.has(key)) typing.set(key, round);
  }
  let session = remote.session;
  if (!same(base.session, local.session)) {
    if (same(base.session, remote.session)) session = local.session;
    else if (
      local.session &&
      session &&
      local.session.id === session.id &&
      local.session.index > session.index
    )
      session = local.session;
    else if (
      local.session &&
      (!session || local.session.started > session.started) &&
      local.session.id !== base.session?.id
    )
      session = local.session;
  }
  return {
    ...remote,
    cards,
    days,
    session,
    bookmarks: applyList(
      local.bookmarks,
      base.bookmarks,
      remote.bookmarks,
      20000,
    ),
    mistakes: applyList(local.mistakes, base.mistakes, remote.mistakes, 300),
    typing: [...typing.values()].sort((a, b) => a.at - b.at).slice(-500),
  };
}

export function createProgressSync({
  owner,
  datasetId,
  sanitize,
  present,
}: {
  owner: string;
  datasetId: string;
  sanitize: (value: unknown, id: string) => Progress;
  present: (progress: Progress, status: SyncStatus) => void;
}) {
  const key = `word-atlas:sync:v1:${owner}:${datasetId}`;
  const path =
    "/progress?" +
    new URLSearchParams({ owner, dataset: datasetId }).toString();
  const empty = sanitize(null, datasetId);
  let packet: Cache = {
    base: empty,
    desired: empty,
    revision: 0,
    dirty: false,
  };
  try {
    const cached = JSON.parse(
      localStorage.getItem(key) ?? "null",
    ) as Cache | null;
    if (cached && Number.isInteger(cached.revision) && cached.revision >= 0) {
      packet = {
        revision: cached.revision,
        base: sanitize(cached.base, datasetId),
        desired: sanitize(cached.desired ?? cached.base, datasetId),
        dirty: !!cached.dirty,
        pending: cached.pending?.id
          ? {
              id: cached.pending.id,
              progress: sanitize(
                cached.pending.progress ?? cached.desired ?? cached.base,
                datasetId,
              ),
            }
          : undefined,
      };
    }
  } catch {
    /* Private browsing or malformed cache. */
  }
  let active = false;
  let loaded = false;
  let task: Promise<void> | undefined;
  let timer: number | undefined;
  let status: SyncStatus = "loading";
  const notify = (next: SyncStatus) => {
    status = next;
    if (active) present(packet.desired, status);
  };
  function persist() {
    try {
      const pending = packet.pending;
      localStorage.setItem(
        key,
        JSON.stringify({
          ...packet,
          desired: packet.dirty ? packet.desired : undefined,
          pending: pending && {
            id: pending.id,
            progress:
              pending.progress === packet.desired
                ? undefined
                : pending.progress,
          },
        }),
      );
    } catch {
      /* The server can still save. */
    }
  }
  const remote = () =>
    library<Remote>(path, { signal: AbortSignal.timeout(8000) });
  function schedule(delay: number) {
    window.clearTimeout(timer);
    if (active) timer = window.setTimeout(() => void run(), delay);
  }

  function apply(remoteValue: Remote) {
    const target = sanitize(remoteValue.progress, datasetId);
    if (
      packet.pending &&
      (packet.pending.id === remoteValue.mutation_id ||
        remoteValue.recent_mutations.includes(packet.pending.id))
    ) {
      const sent = packet.pending.progress;
      if (same(packet.desired, sent)) packet.desired = target;
      else packet.desired = mergeProgress(sent, packet.desired, target);
    } else if (packet.dirty)
      packet.desired = mergeProgress(packet.base, packet.desired, target);
    else packet.desired = target;
    packet.revision = remoteValue.revision;
    packet.base = target;
    packet.pending = undefined;
    packet.dirty = !same(target, packet.desired);
    loaded = true;
    persist();
  }

  function run(refresh = false) {
    if (task) return task;
    window.clearTimeout(timer);
    if (!packet.dirty && loaded && !refresh) return Promise.resolve();
    task = (async () => {
      try {
        if (!loaded || (refresh && !packet.dirty)) apply(await remote());
        for (let tries = 0; packet.dirty && tries < 4; tries++) {
          notify("saving");
          const pending = packet.pending ?? {
            id: crypto.randomUUID(),
            progress: packet.desired,
          };
          packet.pending = pending;
          persist();
          try {
            apply(
              await library<Remote>(path, {
                ...request("PUT", {
                  progress: pending.progress,
                  revision: packet.revision,
                  mutationId: pending.id,
                }),
                signal: AbortSignal.timeout(8000),
              }),
            );
          } catch (error) {
            if (!(error instanceof LibraryError) || error.status !== 409)
              throw error;
            apply(await remote());
          }
        }
        if (packet.dirty) schedule(1200);
        notify(packet.dirty ? "saving" : "synced");
      } catch (error) {
        notify("error");
        if (
          !(error instanceof LibraryError) ||
          ![400, 401, 403, 413].includes(error.status)
        )
          schedule(12000);
      } finally {
        task = undefined;
      }
    })();
    return task;
  }

  return {
    owner,
    datasetId,
    open() {
      active = true;
      notify(loaded ? status : "loading");
      void run(true);
    },
    close() {
      active = false;
      window.clearTimeout(timer);
      if (packet.dirty) void run();
    },
    update(progress: Progress) {
      packet.desired = progress;
      packet.dirty = true;
      persist();
      notify("saving");
      schedule(450);
    },
    flush: run,
  };
}
