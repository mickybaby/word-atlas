import { library, LibraryError, request } from "../library/client";
import type { Settings } from "./store";
import type { SyncStatus } from "./progress-sync";

export function createPreferencesSync(
  owner: string,
  present: (value: Partial<Settings>, status: SyncStatus) => void,
) {
  const path = "/preferences?" + new URLSearchParams({ owner });
  const key = "word-atlas:preferences:v1:" + owner;
  let saved: Partial<Settings> = {};
  let pending: Partial<Settings> = {};
  try {
    const cache = JSON.parse(localStorage.getItem(key) ?? "null");
    if (cache?.saved && typeof cache.saved === "object") saved = cache.saved;
    if (cache?.pending && typeof cache.pending === "object")
      pending = cache.pending;
  } catch {
    /* The account can still load from PostgreSQL. */
  }
  let active = true;
  let ready = false;
  let status: SyncStatus = "loading";
  let task: Promise<void> | undefined;
  let timer: number | undefined;
  const values = () => ({ ...saved, ...pending });
  function notify(next: SyncStatus) {
    status = next;
    if (active) present(values(), next);
  }
  function persist() {
    try {
      localStorage.setItem(key, JSON.stringify({ saved, pending }));
    } catch {
      /* The server can still save. */
    }
  }
  function schedule(delay: number) {
    window.clearTimeout(timer);
    if (active) timer = window.setTimeout(() => void flush(), delay);
  }
  function flush(refresh = false) {
    if (task) return task;
    window.clearTimeout(timer);
    if (ready && !refresh && !Object.keys(pending).length)
      return Promise.resolve();
    task = (async () => {
      try {
        if (!ready || refresh) {
          saved = (
            await library<{ preferences: Partial<Settings> }>(path, {
              signal: AbortSignal.timeout(8000),
            })
          ).preferences;
          ready = true;
        }
        for (let round = 0; Object.keys(pending).length && round < 4; round++) {
          const sent = { ...pending };
          const result = await library<{ preferences: Partial<Settings> }>(
            path,
            {
              ...request("PATCH", sent),
              signal: AbortSignal.timeout(8000),
            },
          );
          saved = result.preferences;
          for (const key of Object.keys(sent) as (keyof Settings)[])
            if (Object.is(sent[key], pending[key])) delete pending[key];
          persist();
        }
        persist();
        if (Object.keys(pending).length) {
          notify("saving");
          schedule(800);
        } else notify("synced");
      } catch (error) {
        notify("error");
        if (
          !(error instanceof LibraryError) ||
          ![400, 401, 403, 409].includes(error.status)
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
    start() {
      notify(status);
      void flush(true);
    },
    close() {
      active = false;
      window.clearTimeout(timer);
      if (Object.keys(pending).length) void flush();
    },
    update(patch: Partial<Settings>) {
      pending = { ...pending, ...patch };
      persist();
      notify("saving");
      schedule(350);
    },
    flush,
  };
}
