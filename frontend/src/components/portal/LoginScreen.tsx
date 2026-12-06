import { Hexagon } from "lucide-react";
import { Link } from "react-router-dom";
import { SignInCard } from "@/components/portal/SignInCard";
import type { Health } from "@/lib/types";

/** The signed-out screen of the app at /app: the wordmark, Docs, and the sign-in card. */
export function LoginScreen({
  health,
  healthPending,
  notice,
  signingIn,
  onGuest,
  designControls,
  isDark,
}: {
  health: Health | undefined;
  healthPending: boolean;
  notice: string | null;
  signingIn: boolean;
  onGuest: (input: { displayName?: string; turnstileToken?: string }) => Promise<boolean>;
  designControls: React.ReactNode;
  isDark: boolean;
}) {
  return (
    <div data-testid="login-screen" className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3 px-5 py-4 sm:px-8">
          <Link to="/app" className="flex items-center gap-2.5">
            <Hexagon className="h-5 w-5 shrink-0 text-foreground" strokeWidth={1.5} />
            <span className="font-display text-sm font-semibold uppercase tracking-[0.16em]">Octo</span>
          </Link>
          <div className="flex shrink-0 items-center gap-3 sm:gap-6">
            <Link to="/docs" className="text-xs text-muted-foreground transition-colors hover:text-foreground">
              Docs
            </Link>
            {designControls}
          </div>
        </div>
      </header>
      <main className="flex flex-1 items-center justify-center px-5 py-12">
        <div className="w-full max-w-md">
          <SignInCard
            health={health}
            healthPending={healthPending}
            notice={notice}
            signingIn={signingIn}
            onGuest={onGuest}
            isDark={isDark}
          />
        </div>
      </main>
    </div>
  );
}
