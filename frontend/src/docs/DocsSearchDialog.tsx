import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, BookOpen, CornerDownLeft, FileText, Layers, Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { searchDocsCatalog, type DocsSearchCategory, type DocsSearchItem } from "@/docs/search";

function CategoryIcon({ category }: { category: DocsSearchCategory }) {
  if (category === "Architecture") return <Layers className="h-4 w-4 text-primary" />;
  if (category === "API Route") return <BookOpen className="h-4 w-4 text-muted-foreground" />;
  return <FileText className="h-4 w-4 text-primary" />;
}

export function DocsSearchDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const results = useMemo(() => searchDocsCatalog(query, 10), [query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  function openItem(item: DocsSearchItem) {
    onOpenChange(false);
    if (item.external) {
      window.location.assign(item.href);
      return;
    }
    navigate(item.href);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((current) => (results.length ? (current + 1) % results.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((current) =>
        results.length ? (current - 1 + results.length) % results.length : 0,
      );
    } else if (event.key === "Enter" && results[selectedIndex]) {
      event.preventDefault();
      openItem(results[selectedIndex]);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl overflow-hidden border-border bg-card p-0 shadow-2xl">
        <DialogTitle className="sr-only">Search Octo documentation</DialogTitle>
        <DialogDescription className="sr-only">
          Search documentation guides, architecture explainers, and API routes.
        </DialogDescription>

        <div className="flex items-center gap-3 border-b border-border px-4 py-3 pr-12">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search guides, Postgres, Qdrant, ArcadeDB, MCP, routes..."
            className="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            aria-label="Search documentation"
          />
        </div>

        <div className="max-h-[24rem] overflow-y-auto p-2">
          {results.length === 0 ? (
            <div className="px-4 py-8 text-center">
              <p className="text-sm font-medium text-foreground">No matching documentation found</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Try searching for quickstart, qdrant, arcadedb, thin mode, ducklake, or vault.
              </p>
            </div>
          ) : (
            <ul role="listbox" aria-label="Search results" className="space-y-1">
              {results.map((item, index) => {
                const active = index === selectedIndex;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => openItem(item)}
                      onMouseEnter={() => setSelectedIndex(index)}
                      className={cn(
                        "flex w-full items-start justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition-colors",
                        active ? "bg-muted text-foreground" : "text-foreground hover:bg-muted/60",
                      )}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-background">
                          <CategoryIcon category={item.category} />
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">
                              {item.title}
                            </span>
                            <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                              {item.category}
                            </span>
                          </div>
                          <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                            {item.subtitle}
                          </p>
                        </div>
                      </div>
                      <ArrowRight
                        className={cn(
                          "mt-1.5 h-3.5 w-3.5 shrink-0 transition-opacity",
                          active ? "text-primary opacity-100" : "opacity-0",
                        )}
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-muted/30 px-4 py-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1">
              <CornerDownLeft className="h-3 w-3" /> Open
            </span>
            <span>·</span>
            <span>↑↓ Navigate</span>
          </span>
          <span>Esc to close</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
