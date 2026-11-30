import { Navigate, useLocation } from "react-router-dom";
import { HomePage } from "@/components/landing/home/HomePage";
import { useHealth } from "@/lib/queries";
import { getToken } from "@/lib/session";

/** Sign-in handoffs an older link or server may still send to `/`. */
const SIGN_IN_HASH = /(^|[#&])(token|auth_error|oauth_return)=/;

/** `/` is the story home. A signed-in visitor, or a sign-in handoff, goes on to the app at /app. */
export function HomeRoute() {
  const { hash } = useLocation();
  const health = useHealth();
  if (getToken() || SIGN_IN_HASH.test(hash)) return <Navigate to={`/app${hash}`} replace />;
  return (
    <div className="octo-home">
      <HomePage health={health.data} />
    </div>
  );
}
