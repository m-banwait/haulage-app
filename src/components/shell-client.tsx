"use client";

import { Menu, Monitor, Moon, Search, Sun, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type ReactNode,
} from "react";
import { switchCompanyAction } from "@/app/actions/session";

/** Page frame: sidebar (rail or drawer on smaller screens), top bar and main content. */
export function ShellFrame({
  sidebar,
  topbar,
  children,
}: {
  sidebar: ReactNode;
  topbar: ReactNode;
  children: ReactNode;
}) {
  // The drawer belongs to the page it was opened on: moving to another page closes it.
  const pathname = usePathname();
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (next: boolean) => setOpenOn(next ? pathname : null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpenOn(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <div className="shell" data-nav-open={open ? "true" : "false"}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <aside className="sidebar" id="sidebar" aria-label="Main navigation">
        {sidebar}
      </aside>
      {open ? <div className="nav-backdrop" onClick={() => setOpen(false)} aria-hidden /> : null}
      <div className="main">
        <header className="topbar">
          <button
            type="button"
            className="btn btn-ghost nav-toggle"
            aria-controls="sidebar"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? <X size={20} aria-hidden /> : <Menu size={20} aria-hidden />}
            <span className="sr-only">{open ? "Close navigation" : "Open navigation"}</span>
          </button>
          {topbar}
        </header>
        <main id="main" className="content" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}

export function NavLink({
  href,
  label,
  icon,
  count,
  exact,
}: {
  href: string;
  label: string;
  icon: ReactNode;
  count?: number;
  exact?: boolean;
}) {
  const pathname = usePathname();
  const current = exact ? pathname === href : pathname === href || pathname.startsWith(href + "/");
  return (
    <Link href={href} className="nav-link" aria-current={current ? "page" : undefined}>
      {icon}
      <span className="nav-label">{label}</span>
      {count ? (
        <span className="nav-count" aria-label={`${count} waiting`}>
          {count}
        </span>
      ) : null}
    </Link>
  );
}

export function CompanySwitcher({
  companies,
  activeId,
  isDemo,
}: {
  companies: Array<{ id: string; name: string; isDemo: boolean }>;
  activeId: string | null;
  isDemo: boolean;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const id = useId();
  const active = companies.find((c) => c.id === activeId);
  if (companies.length <= 1) {
    return (
      <div className="company-switch">
        <span className="company-name" title={active?.name}>
          {active?.name ?? "No company"}
        </span>
        {isDemo ? <span className="demo-tag">Demo data</span> : null}
      </div>
    );
  }
  return (
    <div className="company-switch">
      <label htmlFor={id} className="sr-only">
        Active company
      </label>
      <select
        id={id}
        value={activeId ?? ""}
        disabled={pending}
        onChange={(e) => {
          const fd = new FormData();
          fd.set("companyId", e.target.value);
          start(async () => {
            const r = await switchCompanyAction(fd);
            if (!r.ok) setError(r.message);
            else {
              setError(null);
              router.push(r.redirectTo ?? "/");
              router.refresh();
            }
          });
        }}
      >
        {companies.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      {isDemo ? <span className="demo-tag">Demo data</span> : null}
      {error ? (
        <span role="alert" className="small" style={{ color: "var(--err-fg)" }}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

type ThemeChoice = "light" | "dark" | "system";

function readThemeChoice(): ThemeChoice | null {
  const v = document.documentElement.getAttribute("data-theme-choice");
  return v === "light" || v === "dark" || v === "system" ? v : null;
}

function subscribeTheme(onChange: () => void) {
  window.addEventListener("haulage-theme", onChange);
  return () => window.removeEventListener("haulage-theme", onChange);
}

/** Light / Dark / System. Changes only the page colours: forms, filters and scroll stay as they are. */
export function ThemeSwitch({ initial, compact }: { initial: ThemeChoice; compact?: boolean }) {
  const choice = useSyncExternalStore(
    subscribeTheme,
    () => readThemeChoice() ?? initial,
    () => initial,
  );
  const [error, setError] = useState(false);
  function choose(next: ThemeChoice) {
    const root = document.documentElement;
    root.setAttribute("data-theme-choice", next);
    if (next === "system") {
      root.setAttribute(
        "data-theme",
        window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      );
    } else {
      root.setAttribute("data-theme", next);
    }
    // Keep other switches on the page in step.
    window.dispatchEvent(new CustomEvent("haulage-theme", { detail: next }));
    fetch("/api/preferences/theme", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: next }),
    })
      .then((r) => setError(!r.ok))
      .catch(() => setError(true));
  }
  const opts: Array<{ v: ThemeChoice; label: string; icon: ReactNode }> = [
    { v: "light", label: "Light", icon: <Sun size={15} aria-hidden /> },
    { v: "dark", label: "Dark", icon: <Moon size={15} aria-hidden /> },
    { v: "system", label: "System", icon: <Monitor size={15} aria-hidden /> },
  ];
  return (
    <div className={compact ? "theme-switch-top" : undefined}>
      <div className="segmented" role="group" aria-label="Colour theme">
        {opts.map((o) => (
          <button
            key={o.v}
            type="button"
            aria-pressed={choice === o.v}
            onClick={() => choose(o.v)}
            title={o.label}
          >
            {o.icon}
            <span className="seg-label">{o.label}</span>
          </button>
        ))}
      </div>
      {error ? (
        <span className="small" role="status" style={{ color: "var(--err-fg)" }}>
          Not saved to your account.
        </span>
      ) : null}
    </div>
  );
}

interface Result {
  type: string;
  id: string;
  title: string;
  detail: string;
  href: string;
}

/** Search the active company. "/" focuses it from anywhere except a text field. */
export function SearchBox() {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Result[] | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const pathname = usePathname();
  // Results belong to the page they were opened on: moving to another page closes them.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (next: boolean) => setOpenOn(next ? pathname : null);
  const [active, setActive] = useState(-1);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; ctrl: AbortController } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const listId = useId();

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    function onClick(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpenOn(null);
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, []);

  function cancelPending() {
    if (!pending.current) return;
    clearTimeout(pending.current.timer);
    pending.current.ctrl.abort();
    pending.current = null;
  }
  useEffect(() => cancelPending, []);

  /** Search as the person types, waiting for a short pause. */
  function search(value: string) {
    cancelPending();
    const term = value.trim();
    if (!term) {
      setResults(null);
      setState("idle");
      return;
    }
    const ctrl = new AbortController();
    setState("loading");
    const timer = setTimeout(() => {
      fetch(`/api/search?q=${encodeURIComponent(term)}`, { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((data: { results: Result[] }) => {
          setResults(data.results);
          setActive(-1);
          setState("idle");
        })
        .catch((err) => {
          if ((err as Error).name !== "AbortError") setState("error");
        });
    }, 180);
    pending.current = { timer, ctrl };
  }

  const groups = new Map<string, Result[]>();
  for (const r of results ?? []) {
    if (!groups.has(r.type)) groups.set(r.type, []);
    groups.get(r.type)!.push(r);
  }
  const flat = [...groups.values()].flat();

  return (
    <div className="search" ref={boxRef} role="search">
      <Search size={16} className="search-icon" aria-hidden />
      <label htmlFor={`${listId}-input`} className="sr-only">
        Search tickets, trucks, customers, drivers and brokers
      </label>
      <input
        ref={inputRef}
        id={`${listId}-input`}
        type="search"
        placeholder="Search tickets, units, customers…"
        value={q}
        autoComplete="off"
        role="combobox"
        aria-expanded={open && flat.length > 0}
        aria-controls={listId}
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          search(e.target.value);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, flat.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter" && active >= 0 && flat[active]) {
            e.preventDefault();
            setOpen(false);
            router.push(flat[active].href);
          } else if (e.key === "Escape") {
            setOpen(false);
            inputRef.current?.blur();
          }
        }}
      />
      {!q ? <kbd aria-hidden>/</kbd> : null}
      {open && q.trim() ? (
        <div className="search-results" id={listId} role="listbox" aria-label="Search results">
          {state === "loading" && !results ? <div className="search-item muted">Searching…</div> : null}
          {state === "error" ? (
            <div className="search-item muted">Search is unavailable. Try again.</div>
          ) : null}
          {results && results.length === 0 && state !== "loading" ? (
            <div className="search-item muted">No matches in this company.</div>
          ) : null}
          {[...groups.entries()].map(([type, items]) => (
            <div key={type} role="group" aria-label={type}>
              <div className="search-group-title">{type}</div>
              {items.map((r) => {
                const idx = flat.indexOf(r);
                return (
                  <Link
                    key={`${r.type}-${r.id}`}
                    id={`${listId}-${idx}`}
                    href={r.href}
                    className="search-item"
                    role="option"
                    aria-selected={idx === active}
                    onClick={() => setOpen(false)}
                  >
                    <span style={{ fontWeight: 600 }}>{r.title}</span>
                    <span className="meta">{r.detail}</span>
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function UserMenu({
  name,
  email,
  signOut,
  canCreateCompanies = false,
}: {
  name: string;
  email: string;
  signOut: () => Promise<void>;
  canCreateCompanies?: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const pathname = usePathname();
  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [pathname]);
  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false;
    }
    window.addEventListener("mousedown", onClick);
    return () => window.removeEventListener("mousedown", onClick);
  }, []);
  const initials = name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <details className="user-menu" ref={ref}>
      <summary aria-label={`Account menu for ${name}`}>
        <span className="avatar" aria-hidden>
          {initials}
        </span>
        <span className="user-name small">{name}</span>
      </summary>
      <div className="menu">
        <div style={{ padding: "8px 10px" }}>
          <div style={{ fontWeight: 600 }}>{name}</div>
          <div className="meta">{email}</div>
        </div>
        <Link href="/account/password">Change password</Link>
        <Link href="/settings/appearance">Appearance</Link>
        {canCreateCompanies ? <Link href="/companies/new">New company</Link> : null}
        <form action={signOut}>
          <button type="submit" style={{ width: "100%" }}>
            Sign out
          </button>
        </form>
      </div>
    </details>
  );
}
