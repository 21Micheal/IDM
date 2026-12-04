/**
 * Entry from the financial-system launcher.
 *
 * Hub may have switched accounts while DMS still holds a previous SPA JWT in
 * localStorage. This page rebinds DMS to login_hint (Hub user's email) via
 * Keycloak SSO, or continues if the local session already matches.
 */
import { useEffect, useRef } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { clearLocalOidcState, oidcLogin } from "@/lib/oidcClient";
import { authAPI } from "@/services/api";
import { useAuthStore } from "@/store/authStore";

export default function HubLaunchPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    (async () => {
      const hint = (params.get("login_hint") || "").trim().toLowerCase();
      const { data: cfg } = await authAPI.getConfig();
      useAuthStore.getState().setAuthMode(cfg.auth_mode);

      if (cfg.auth_mode !== "keycloak") {
        navigate("/", { replace: true });
        return;
      }

      const { isAuthenticated, user, logout } = useAuthStore.getState();
      const localEmail = (user?.email || "").trim().toLowerCase();

      if (isAuthenticated && localEmail && hint && localEmail === hint) {
        navigate("/", { replace: true });
        return;
      }

      if (isAuthenticated && (!hint || localEmail !== hint)) {
        logout();
        try {
          await clearLocalOidcState();
        } catch {
          /* ignore */
        }
      }

      try {
        await oidcLogin(hint ? { loginHint: hint } : {});
      } catch (err) {
        console.error("Hub launch SSO failed:", err);
        navigate("/login", { replace: true });
      }
    })();
  }, [navigate, params]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0f1117]">
      <div className="flex flex-col items-center gap-4 text-white/70">
        <Loader2 className="h-10 w-10 animate-spin text-blue-400" />
        <p className="text-sm tracking-wide">Opening DMS from the financial system…</p>
      </div>
    </div>
  );
}
