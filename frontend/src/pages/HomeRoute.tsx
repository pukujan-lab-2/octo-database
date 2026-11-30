import { Navigate, useLocation } from "react-router-dom";

/** `/` opens the app at /app, keeping any sign-in handoff (`#token`, `#auth_error`, `#oauth_return`) an older link still sends here. */
export function HomeRoute() {
  const { search, hash } = useLocation();
  return <Navigate to={`/app${search}${hash}`} replace />;
}
