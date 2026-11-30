import { Link } from "react-router-dom";
import { Manifesto } from "@/components/landing/Manifesto";

export function HowItWorksPage() {
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex w-full max-w-6xl items-center px-5 py-4 sm:px-8">
          <Link to="/app" className="text-sm text-muted-foreground transition-colors hover:text-foreground">
            ← Octo
          </Link>
        </div>
      </header>
      <Manifesto />
    </div>
  );
}
