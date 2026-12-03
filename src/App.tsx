import { BookOpen, ChevronLeft, ChevronRight, Compass, Keyboard, Moon, Search, Sun } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AtlasContext, useAtlas, useEntry } from "./atlas/context";
import { loadOpenAtlas, loadPrivateAtlas } from "./atlas/data";
import type { Atlas } from "./atlas/types";
import { closeWord, currentLocation, go, openWord, useLocation, type Route } from "./lib/router";
import { AccessPage } from "./pages/Access";
import { AtlasPage } from "./pages/Atlas";
import { AdminPage } from "./pages/Admin";
import { About } from "./pages/About";
import { LibraryPage } from "./pages/Library";
import { library, LibraryError, makePersonalAtlas, request, sessionEvent, type Account, type Item, type Session } from "./library/client";
import { stopAudio } from "./lib/audio";
import { Learn } from "./pages/Learn";
import { Me } from "./pages/Me";
import { Onboarding } from "./pages/Onboarding";
import { Practice } from "./pages/Practice";
import { ProfilePage } from "./pages/Profile";
import { Today } from "./pages/Today";
import { cue } from "./lib/sound";
import { store, useStore } from "./store/store";
import { EntryView } from "./ui/EntryView";
import { AccountMenu } from "./ui/AccountMenu";
import { AmbienceController, AmbiencePicker } from "./ui/Ambience";
import { Logo } from "./ui/Logo";
import { Palette } from "./ui/Palette";
import { Sheet } from "./ui/Sheet";
import { shouldShowSplash, Splash } from "./ui/Splash";
import { Toasts } from "./ui/Toast";

const NAV: { page: Route["page"]; label: string; icon: typeof Compass }[] = [
  { page: "today", label: "今日", icon: Compass },
  { page: "atlas", label: "图鉴", icon: BookOpen },
  { page: "practice", label: "练习", icon: Keyboard },
];

function useTheme() {
  const theme = useStore((s) => s.settings.theme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0D1120" : "#F6F1E7");
  }, [theme]);
  return theme;
}

function hasStaticWorker() {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const channel = new MessageChannel();
    const finish = (isStatic: boolean) => {
      window.clearTimeout(timer);
      channel.port1.close();
      resolve(isStatic);
    };
    const timer = window.setTimeout(() => finish(false), 250);
    channel.port1.onmessage = event => finish(event.data === "static");
    worker.postMessage("word-atlas:deployment", [channel.port2]);
  });
}

export default function App() {
  const where = useLocation();
  const [sessionChecked, setSessionChecked] = useState(false);
  const [staticSite, setStaticSite] = useState(false);
  const returnTo = useRef<typeof where | null>(null);
  const [open, setOpen] = useState<Atlas | null>(null);
  const [priv, setPriv] = useState<Atlas | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [personal, setPersonal] = useState<{ session: Session; saved: Item[] } | null>(null);
  const [libraryProblem, setLibraryProblem] = useState("");
  const sequence = useRef(0);
  const previousOwner = useRef<string | undefined>(undefined);
  const refreshLibrary = useCallback(async (notify = false) => {
    const turn = ++sequence.current;
    if (notify) {
      setSessionChecked(false);
      setPersonal(null);
      stopAudio();
      try { localStorage.setItem(sessionEvent, crypto.randomUUID()); } catch { /* optional */ }
    }
    try {
      const session = await library<Session>("/session");
      if (turn !== sequence.current) return;
      setStaticSite(false);
      const owner = session.user?.id;
      if (previousOwner.current !== owner || !owner || session.user?.mustChangePassword) {
        previousOwner.current = owner;
        setPersonal({ session, saved: [] });
        stopAudio();
      } else setPersonal(state => ({ session, saved: state?.saved ?? [] }));
      setSessionChecked(true);
      setLibraryProblem("");
      if (!owner || session.user?.mustChangePassword) return;
      try {
        const result = await library<{ owner: string; entries: Item[] }>("/saved");
        if (turn === sequence.current && result.owner === owner)
          setPersonal({ session, saved: result.entries });
      } catch (reason) {
        if (turn === sequence.current) setLibraryProblem(reason instanceof Error ? reason.message : "无法连接个人词库。");
      }
    } catch (error) {
      const isStatic = error instanceof LibraryError ? error.status === 404 : await hasStaticWorker();
      if (turn !== sequence.current) return;
      setPersonal(null);
      setSessionChecked(true);
      setLibraryProblem(error instanceof Error ? error.message : "无法连接个人词库。");
      setStaticSite(isStatic);
    }
  }, []);

  useEffect(() => {
    const check = () => void refreshLibrary();
    const changed = () => { setSessionChecked(false); setPersonal(null); stopAudio(); check(); };
    const storage = (event: StorageEvent) => { if (event.key === sessionEvent) changed(); };
    window.addEventListener("focus", check);
    window.addEventListener(sessionEvent, changed);
    window.addEventListener("storage", storage);
    check();
    return () => {
      sequence.current++;
      window.removeEventListener("focus", check);
      window.removeEventListener(sessionEvent, changed);
      window.removeEventListener("storage", storage);
    };
  }, [refreshLibrary]);

  const personalAtlas = useMemo(() => open && personal?.session.user && personal.saved.length
    ? makePersonalAtlas(open, personal.session.user, personal.saved) : null, [open, personal]);
  const dataset = useStore((s) => s.settings.dataset);
  useTheme();

  const session = personal?.session;
  const gate = session?.managed
    ? session.user?.mustChangePassword ? "password" : !session.user
      ? where.route.page === "register" && session.registration ? "register" : "login"
      : null
    : null;
  const authRoute = where.route.page === "login" || where.route.page === "register" || where.route.page === "password";
  useEffect(() => {
    if (!sessionChecked) return;
    if (gate) {
      if (!authRoute) returnTo.current = where;
      if (where.route.page !== gate) go({ page: gate }, null, true);
    } else if (authRoute && (session || staticSite)) {
      const target = returnTo.current;
      returnTo.current = null;
      go(target?.route ?? { page: "today" }, target?.word, true);
    }
  }, [gate, authRoute, where, session, sessionChecked, staticSite]);
  const atlasAccess = staticSite || (session && (!session.managed || (session.user && !session.user.mustChangePassword)));
  const managed = !!session?.managed;
  const atlasOwner = managed ? session?.user?.id : "static";
  useEffect(() => {
    setOpen(null);
    setPriv(null);
    setError(null);
    if (!atlasAccess) return;
    let request = 0;
    const load = () => {
      const current = ++request;
      void loadOpenAtlas(managed).then(a => {
        if (current !== request) return;
        setOpen(a);
        setError(null);
        if (import.meta.env.DEV && !managed) loadPrivateAtlas(a).then(value => {
          if (current === request) setPriv(value);
        }, () => null);
      }, (e: Error) => {
        if (current === request && current === 1) setError(e.message);
      });
    };
    load();
    window.addEventListener("atlas:catalog-changed", load);
    return () => {
      request++;
      window.removeEventListener("atlas:catalog-changed", load);
    };
  }, [!!atlasAccess, atlasOwner, managed]);

  const atlas = (dataset === "private" ? priv : dataset === "personal" ? personalAtlas : null) ?? open;
  const atlasId = atlas?.id;
  const progressOwner = managed ? session?.user?.id ?? null : null;
  const loadedOwner = useStore(s=>s.progressOwner);
  const loadedDataset = useStore(s=>s.progress.datasetId);
  const syncStatus = useStore(s=>s.syncStatus);
  const preferencesOwner = useStore(s=>s.preferencesOwner);
  const preferencesStatus = useStore(s=>s.preferencesStatus);
  const settingsOwner = session?.user?.mustChangePassword ? null : progressOwner;
  useLayoutEffect(()=>{store.usePreferences(settingsOwner);},[settingsOwner]);
  useLayoutEffect(()=>{
    if (!atlasAccess && !progressOwner) store.leaveAccount();
    if (atlasId && atlasAccess) store.useDataset(atlasId,progressOwner);
  },[atlasId,!!atlasAccess,progressOwner]);

  if (sessionChecked && gate && session)
    return <AccessPage key={gate} mode={gate} session={session} onDone={() => refreshLibrary(true)} />;
  if (sessionChecked && !session && !staticSite)
    return <div className="boot"><Logo /><p role="alert">{libraryProblem || "暂时无法连接词光。"}</p>
      <button className="btn btn-primary" onClick={() => void refreshLibrary()}>重试</button></div>;
  if (error)
    return (
      <div className="boot">
        <Logo />
        <p>{error}</p>
        <button className="btn btn-primary" onClick={() => location.reload()}>
          重新加载
        </button>
      </div>
    );
  if (!sessionChecked || !atlasAccess || !atlas || !open || loadedOwner !== progressOwner ||
    loadedDataset !== atlasId || syncStatus === "loading" || preferencesOwner !== settingsOwner ||
    preferencesStatus === "loading" || (dataset === "personal" && !personal && !libraryProblem))
    return (
      <div className="boot" aria-busy="true">
        <Logo />
        <span className="spinner" />
      </div>
    );
  return (
    <AtlasContext.Provider value={atlas}>
      <Shell key={atlas.id} privateAvailable={!!priv} account={personal?.session.user ?? null} onSignOut={async () => {
        const pending = [store.syncProgress(),store.flushPreferences()].filter(Boolean);
        if (pending.length) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try { await Promise.race([Promise.all(pending), new Promise<void>(resolve=>{timer=setTimeout(resolve,1200);})]); }
          finally { clearTimeout(timer); }
        }
        await library("/logout", request("POST"));
        if (dataset === "personal") {
          if (currentLocation().word) go(currentLocation().route, null, true);
          if (!managed) store.settings({ dataset: "open" });
        }
        await refreshLibrary(true);
      }} libraryPage={<LibraryPage
        atlas={open} session={personal?.session ?? null} saved={personal?.saved ?? []}
        refresh={refreshLibrary} problem={libraryProblem}
      />} profilePage={<ProfilePage
        session={personal?.session ?? null} problem={libraryProblem} refresh={refreshLibrary}
        onSaved={(account) => {
          sequence.current++;
          setPersonal((state) => state?.session.user?.id === account.id
            ? { ...state, session: { ...state.session, user: account } }
            : state);
        }}
      />} />
    </AtlasContext.Provider>
  );
}

function Shell({ privateAvailable, account, onSignOut, libraryPage, profilePage }: {
  privateAvailable: boolean;
  account: Account | null;
  onSignOut: () => Promise<void>;
  libraryPage: React.ReactNode;
  profilePage: React.ReactNode;
}) {
  const { route, word } = useLocation();
  const onboarded = useStore((s) => s.settings.onboarded);
  const theme = useStore((s) => s.settings.theme);
  const [palette, setPalette] = useState(false);
  const [splash, setSplash] = useState(shouldShowSplash);
  const focus = route.page === "learn";

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.tagName === "INPUT" || t.tagName === "TEXTAREA";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      } else if (e.key === "/" && !typing && !focus) {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [focus]);

  useEffect(() => {
    if (!word) window.scrollTo({ top: 0 });
  }, [route.page]); // eslint-disable-line react-hooks/exhaustive-deps

  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

  if (route.page === "admin") return <AdminPage account={account} />;

  return (
    <div className={`app ${focus ? "is-focus" : ""}`}>
      {!focus && (
        <header className="topbar">
          <a className="topbar-logo" href="#/" aria-label="词光 Word Atlas 首页">
            <Logo />
          </a>
          <nav className="topnav" aria-label="主导航">
            {NAV.map(({ page, label }) => (
              <a key={page} href={page === "today" ? "#/" : `#/${page}`} className={route.page === page ? "is-on" : ""} aria-current={route.page === page ? "page" : undefined}>
                {label}
              </a>
            ))}
          </nav>
          <div className="topbar-tools">
            <button className="search-pill" onClick={() => setPalette(true)} aria-label="搜索单词">
              <Search size={17} />
              <span>搜索单词</span>
              <kbd>⌘K</kbd>
            </button>
            <AmbiencePicker />
            <button className="icon-btn" onClick={() => store.settings({ theme: dark ? "light" : "dark" })} aria-label={dark ? "切换到浅色" : "切换到深色"}>
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </button>
            <AccountMenu account={account} active={route.page} onSignOut={onSignOut} />
          </div>
        </header>
      )}

      <main className={route.page === "library" ? "main main-library" : "main"} id="main">
        {route.page === "today" && <Today />}
        {route.page === "atlas" && <AtlasPage route={route} />}
        {route.page === "learn" && <Learn />}
        {route.page === "practice" && <Practice />}
        {route.page === "me" && <Me privateAvailable={privateAvailable} />}
        {route.page === "library" && libraryPage}
        {route.page === "profile" && profilePage}
        {route.page === "about" && <About />}
      </main>

      {!focus && (
        <footer className="footer">
          <Logo compact />
          <p>
            一词一画，点亮雅思 · 免费开源 · <a href="#/about">关于</a>
          </p>
        </footer>
      )}

      {!focus && (
        <nav className="tabbar" aria-label="主导航">
          {NAV.map(({ page, label, icon: Icon }) => (
            <a key={page} href={page === "today" ? "#/" : `#/${page}`} className={route.page === page ? "is-on" : ""} aria-current={route.page === page ? "page" : undefined}>
              <Icon size={22} strokeWidth={route.page === page ? 2.1 : 1.7} />
              <span>{label}</span>
            </a>
          ))}
        </nav>
      )}

      <WordSheet id={word} />
      <Palette open={palette} onClose={() => setPalette(false)} />
      {!onboarded && route.page !== "about" && route.page !== "library" && route.page !== "profile" && !splash && <Onboarding />}
      {splash && <Splash onDone={() => setSplash(false)} />}
      <Toasts />
      <AmbienceController />
    </div>
  );
}

function WordSheet({ id }: { id: string | null }) {
  const atlas = useAtlas();
  const opened = id !== null;
  useEffect(() => {
    if (opened && store.get().settings.sfx) void cue("page");
  }, [opened]);
  const { entry, error } = useEntry(id);
  const ref = id ? atlas.byId.get(id) : undefined;
  const neighbor = useCallback(
    (d: number) => {
      if (!ref) return;
      const n = atlas.words[ref.order + d];
      if (n) go(currentLocation().route, n.id, true);
    },
    [atlas, ref],
  );
  useEffect(() => {
    if (!id) return;
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === "INPUT") return;
      if (e.key === "ArrowLeft") neighbor(-1);
      if (e.key === "ArrowRight") neighbor(1);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [id, neighbor]);
  return (
    <Sheet open={!!id} onClose={closeWord} label={ref ? `${ref.word} 词条` : "词条"} wide>
      {entry ? (
        <EntryView key={entry.id} entry={entry} />
      ) : error ? (
        <p className="sheet-error">{error}</p>
      ) : (
        <span className="spinner" />
      )}
      {ref && (
        <nav className="sheet-nav" aria-label="切换词条">
          <button className="icon-btn" onClick={() => neighbor(-1)} disabled={ref.order === 0} aria-label="上一个">
            <ChevronLeft size={20} />
          </button>
          <span>
            {(ref.order + 1).toLocaleString()} / {atlas.count.toLocaleString()}
          </span>
          <button className="icon-btn" onClick={() => neighbor(1)} disabled={ref.order >= atlas.count - 1} aria-label="下一个">
            <ChevronRight size={20} />
          </button>
        </nav>
      )}
    </Sheet>
  );
}

export { openWord };
