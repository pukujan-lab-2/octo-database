import { HomePage } from "@/components/landing/home/HomePage";
import type { Health } from "@/lib/types";

/** The signed-out screen: the Octo home page, with the sign-in card in its own section. */
export function LoginScreen({
  health,
  healthPending,
  notice,
  signingIn,
  onGuest,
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
    <div data-testid="login-screen" className="octo-home">
      <HomePage
        health={health}
        healthPending={healthPending}
        notice={notice}
        signingIn={signingIn}
        onGuest={onGuest}
      />
    </div>
  );
}
