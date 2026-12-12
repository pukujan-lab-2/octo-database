import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Menu,
  Moon,
  Search,
  Sun,
} from "lucide-react";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { REPOSITORY_URL } from "@/components/landing/links";
import { useTheme } from "@/hooks/useTheme";
import { cn } from "@/lib/utils";
import { DOCS_SECTIONS, DOCS_TOP_TABS, docNeighbours, type DocsPageEntry } from "@/docs/nav";
import { DocsSearchDialog } from "@/docs/DocsSearchDialog";

function OctoWordmark() {
  return (
    <span className="inline-flex items-center gap-2.5">
      <span className="relative block h-4 w-6 shrink-0" aria-hidden="true">
        <span
          className="absolute inset-0 bg-foreground"
          style={{
            clipPath:
              "polygon(0 0, 67% 0, 67% 39%, 58% 39%, 58% 13%, 9% 13%, 9% 87%, 58% 87%, 58% 53%, 81% 53%, 81% 66%, 67% 66%, 67% 100%, 0 100%)",
          }}
        />
        <span
          className="absolute right-0 top-[59.5%] aspect-square w-[24%] -translate-y-1/2"
          style={{ backgroundColor: "#D5F34F", boxShadow: "inset 0 0 0 1px rgba(18, 40, 35, 0.25)" }}
        />
      </span>
      <span className="font-display text-lg font-extrabold tracking-[-0.05em] text-foreground">
        octo
      </span>
    </span>
  );
}

/** The left navigation rail with collapsible sections, shared by desktop and mobile drawer. */
function SidebarNav({
  current,
  onNavigate,
}: {
  current: DocsPageEntry;
  onNavigate?: () => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  function toggleSection(label: string) {
    setCollapsed((prev) => ({ ...prev, [label]: !prev[label] }));
  }

  return (
    <nav aria-label="Documentation" className="space-y-6">
      {DOCS_SECTIONS.map((section) => {
        const isClosed = Boolean(collapsed[section.label]);
        return (
          <div key={section.label}>
            <button
              type="button"
              onClick={() => toggleSection(section.label)}
              aria-expanded={!isClosed}
              className="mb-2 flex w-full items-center justify-between text-left"
            >
              <span className="font-display text-xs font-semibold uppercase tracking-[0.12em] text-foreground/80">
                {section.label}
              </span>
              {isClosed ? (
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
              )}
            </button>
            {!isClosed ? (
              <ul className="space-y-0.5 border-l border-border">
                {section.pages.map((page) => {
                  const active = page.slug === current.slug;
                  return (
                    <li key={page.href}>
                      <Link
                        to={page.href}
                        onClick={onNavigate}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "-ml-px block rounded-r-md border-l-2 py-1.5 pl-3.5 pr-2 text-[13px] leading-snug transition-colors",
                          active
                            ? "border-primary bg-primary/10 font-medium text-foreground"
                            : "border-transparent text-muted-foreground hover:border-border hover:bg-muted/40 hover:text-foreground",
                        )}
                      >
                        {page.title}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        );
      })}

      <div className="border-t border-border pt-5">
        <p className="mb-2 font-display text-xs font-semibold uppercase tracking-[0.12em] text-foreground/80">
          Ecosystem
        </p>
        <ul className="space-y-0.5 border-l border-border">
          <li>
            <a
              href="/architecture"
              onClick={onNavigate}
              className="-ml-px flex items-center justify-between border-l-2 border-transparent py-1.5 pl-3.5 pr-2 text-[13px] leading-snug text-muted-foreground transition-colors hover:border-border hover:text-foreground"
            >
              <span>Architecture &amp; Stack</span>
              <ArrowRight className="h-3 w-3 opacity-60" />
            </a>
          </li>
          <li>
            <a
              href="/latest"
              onClick={onNavigate}
              className="-ml-px flex items-center justify-between border-l-2 border-transparent py-1.5 pl-3.5 pr-2 text-[13px] leading-snug text-muted-foreground transition-colors hover:border-border hover:text-foreground"
            >
              <span>Latest Releases</span>
              <ArrowRight className="h-3 w-3 opacity-60" />
            </a>
          </li>
          <li>
            <a
              href={REPOSITORY_URL}
              target="_blank"
              rel="noreferrer"
              className="-ml-px flex items-center justify-between border-l-2 border-transparent py-1.5 pl-3.5 pr-2 text-[13px] leading-snug text-muted-foreground transition-colors hover:border-border hover:text-foreground"
            >
              <span>GitHub Repository</span>
              <ArrowUpRight className="h-3 w-3 opacity-60" />
            </a>
          </li>
        </ul>
      </div>
    </nav>
  );
}

/** Headings the current page rendered, for the "on this page" rail. */
function useOutline(articleRef: React.RefObject<HTMLElement | null>, pageKey: string) {
  const [headings, setHeadings] = useState<{ id: string; text: string }[]>([]);
  const [activeId, setActiveId] = useState<string>("");

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const found = [...article.querySelectorAll<HTMLElement>("h2[id]")].map((node) => ({
      id: node.id,
      text: node.textContent ?? "",
    }));
    setHeadings(found);
    setActiveId(found[0]?.id ?? "");

    if (found.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveId(visible[0].target.id);
      },
      { rootMargin: "-88px 0px -70% 0px", threshold: 0 },
    );
    found.forEach((heading) => {
      const node = document.getElementById(heading.id);
      if (node) observer.observe(node);
    });
    return () => observer.disconnect();
  }, [articleRef, pageKey]);

  return { headings, activeId };
}

/** The docs portal shell: sticky top bar with tabs + instant search + theme switch,
 *  collapsible left rail, and article canvas. */
export function DocsLayout({
  page,
  children,
}: {
  page: DocsPageEntry;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  const articleRef = useRef<HTMLElement | null>(null);
  const { headings, activeId } = useOutline(articleRef, page.slug);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const { previous, next } = useMemo(() => docNeighbours(page.slug), [page.slug]);
  const isOverview = page.slug === "";

  useEffect(() => {
    setDrawerOpen(false);
  }, [page.slug]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <DocsSearchDialog open={searchOpen} onOpenChange={setSearchOpen} />

      <header className="sticky top-0 z-30 border-b border-border bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-[90rem] items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-4 lg:gap-7">
            <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
              <SheetTrigger asChild>
                <button
                  type="button"
                  aria-label="Open documentation menu"
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition-colors hover:text-foreground lg:hidden"
                >
                  <Menu className="h-4 w-4" />
                </button>
              </SheetTrigger>
              <SheetContent side="left" className="w-[19rem] overflow-y-auto bg-background px-5 py-6">
                <SheetTitle className="sr-only">Documentation</SheetTitle>
                <a href="/" className="mb-6 flex items-center gap-2.5">
                  <OctoWordmark />
                  <span className="rounded border border-border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                    Docs
                  </span>
                </a>
                <SidebarNav current={page} onNavigate={() => setDrawerOpen(false)} />
              </SheetContent>
            </Sheet>

            <a href="/" className="flex shrink-0 items-center gap-2.5">
              <OctoWordmark />
            </a>

            <nav aria-label="Documentation sections" className="hidden shrink-0 items-center gap-1 lg:flex">
              {DOCS_TOP_TABS.map((tab) => {
                const active = tab.matchTab === page.tab;
                const classes = cn(
                  "relative shrink-0 whitespace-nowrap rounded-md px-3 py-2 text-[13px] font-medium transition-colors",
                  active
                    ? "text-primary"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                );
                if (tab.external) {
                  return (
                    <a key={tab.label} href={tab.href} className={classes}>
                      {tab.label}
                    </a>
                  );
                }
                return (
                  <Link key={tab.label} to={tab.href} className={classes}>
                    {tab.label}
                    {active ? (
                      <span
                        aria-hidden="true"
                        className="absolute inset-x-3 -bottom-[13px] h-0.5 rounded-full bg-primary"
                      />
                    ) : null}
                  </Link>
                );
              })}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="Search documentation"
              className="inline-flex h-9 items-center gap-2.5 rounded-md border border-border bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground sm:w-44 sm:justify-between sm:px-3 xl:w-52"
            >
              <span className="inline-flex items-center gap-2">
                <Search className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">Search docs</span>
              </span>
              <kbd className="hidden rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              data-testid="theme-toggle"
              onClick={theme.toggleVariant}
              aria-label={theme.isDark ? "Switch to light mode" : "Switch to dark mode"}
              title={theme.isDark ? "Light mode" : "Dark mode"}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:text-foreground"
            >
              {theme.isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <Link
              to="/app"
              className="hidden px-2 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground sm:inline-flex"
            >
              Log in
            </Link>

            <Link
              to="/app"
              className="inline-flex h-9 items-center gap-1.5 rounded-md px-3.5 text-[13px] font-semibold shadow-sm transition-transform hover:brightness-95 active:scale-[0.99]"
              style={{ backgroundColor: "#D5F34F", color: "#122823" }}
            >
              Try Octo
            </Link>
          </div>
        </div>
      </header>

      <div className="mx-auto w-full max-w-[90rem] px-4 sm:px-6">
        <div
          className={cn(
            "lg:grid lg:gap-10",
            isOverview
              ? "lg:grid-cols-[15.5rem_minmax(0,1fr)]"
              : "lg:grid-cols-[15.5rem_minmax(0,1fr)] xl:grid-cols-[15.5rem_minmax(0,1fr)_13rem]",
          )}
        >
          <aside className="hidden lg:block">
            <div className="sticky top-16 max-h-[calc(100dvh-4rem)] overflow-y-auto py-8 pr-2">
              <SidebarNav current={page} />
            </div>
          </aside>

          <main className="min-w-0 py-8 lg:py-10">
            <article ref={articleRef} className={isOverview ? "max-w-5xl" : "max-w-3xl"}>
              {children}
            </article>

            <nav aria-label="Pagination" className="mt-14 grid gap-3 border-t border-border pt-6 sm:grid-cols-2">
              {previous ? (
                <Link
                  to={previous.href}
                  className="group flex flex-col gap-1 rounded-lg border border-border px-4 py-3 transition-colors hover:border-primary/50 hover:bg-muted/40"
                >
                  <span className="flex items-center gap-1.5 text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                    <ArrowLeft className="h-3 w-3" /> Previous
                  </span>
                  <span className="text-sm font-medium text-foreground">{previous.title}</span>
                </Link>
              ) : (
                <span />
              )}
              {next ? (
                <Link
                  to={next.href}
                  className="group flex flex-col gap-1 rounded-lg border border-border px-4 py-3 text-right transition-colors hover:border-primary/50 hover:bg-muted/40 sm:col-start-2"
                >
                  <span className="flex items-center justify-end gap-1.5 text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                    Next <ArrowRight className="h-3 w-3" />
                  </span>
                  <span className="text-sm font-medium text-foreground">{next.title}</span>
                </Link>
              ) : null}
            </nav>
          </main>

          {!isOverview ? (
            <aside className="hidden xl:block">
              {headings.length > 1 ? (
                <div className="sticky top-16 max-h-[calc(100dvh-4rem)] overflow-y-auto py-10">
                  <p className="eyebrow mb-2">On this page</p>
                  <ul className="space-y-1 border-l border-border">
                    {headings.map((heading) => (
                      <li key={heading.id}>
                        <a
                          href={`#${heading.id}`}
                          className={cn(
                            "-ml-px block border-l py-0.5 pl-3 text-[12px] leading-snug transition-colors",
                            heading.id === activeId
                              ? "border-primary text-foreground"
                              : "border-transparent text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {heading.text}
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </aside>
          ) : null}
        </div>
      </div>
    </div>
  );
}
