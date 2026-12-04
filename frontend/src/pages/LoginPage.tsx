// src/pages/LoginPage.tsx
"use client";

import { useState, useRef, useEffect } from "react";
import { extractApiError } from "@/lib/apiError";
import { useNavigate, useLocation } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2, RefreshCw, ArrowLeft, CheckCircle2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";

import { authAPI } from "@/services/api";
import {
  useAuthStore,
  applyServerSessionPolicy,
} from "@/store/authStore";
import { toast } from "@/components/ui/vault-toast";
import type { AuthUser, ServerSessionPolicy, DeploymentConfig } from "@/store/authStore";

import dmsLogo from "@/assets/images/FSEDMSlogo.png";

const credSchema = z.object({
  email: z.string().email("Please enter a valid email address."),
  password: z.string().min(1, "Password is required."),
});

const otpSchema = z.object({
  otp: z.string().length(6, "Verification code must be 6 digits."),
});

type CredForm = z.infer<typeof credSchema>;
type OTPForm = z.infer<typeof otpSchema>;

// ── Forgot-password modal ─────────────────────────────────────────────────────

function ForgotPasswordPanel({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) {
      setError("Please enter your email address.");
      return;
    }
    setLoading(true);
    setError("");
    try {
      await authAPI.requestPasswordReset({ email: email.trim() });
      setDone(true);
    } catch (err: any) {
      setError(
        err.response?.data?.detail ||
          "Failed to send reset email. Please try again."
      );
    } finally {
      setLoading(false);
    }
  };

  if (done) {
    return (
      <>
        <div className="flex items-center gap-3 mb-6">
          <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-white/20">
            <CheckCircle2 className="h-4 w-4 text-white" />
          </div>
          <div>
            <h2 className="text-[15px] font-semibold text-white">Check your email</h2>
            <p className="text-[12px] text-white/70 mt-0.5">Reset link sent</p>
          </div>
        </div>

        <p className="text-[13px] leading-relaxed text-white/80 mb-6">
          If an account with{" "}
          <span className="font-semibold text-white">{email}</span> exists, a
          password reset link has been sent. The link will expire in{" "}
          <span className="font-semibold text-white">1 hour</span>.
        </p>

        <div className="pt-1 flex items-center justify-between border-t border-white/20 pt-4">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1.5 text-[13px] text-white/80 hover:text-white hover:underline transition-colors"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to sign in
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <h2 className="text-[15px] font-semibold text-white">Reset password</h2>
      <p className="mt-1.5 text-[13px] leading-relaxed text-white/80">
        Enter your email and we'll send you a link to set a new password.
      </p>

      <form onSubmit={handleSubmit} className="mt-5 space-y-3">
        <input
          ref={inputRef}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="someone@example.com"
          disabled={loading}
          className="block h-9 w-full border border-white/40 bg-white/10 px-2 text-[14px] text-white placeholder:text-white/60 focus:border-white focus:outline-none disabled:opacity-60"
        />

        {error && (
          <p className="text-[12px] text-red-200">{error}</p>
        )}

        <div className="pt-3 flex items-center justify-between">
          <button
            type="submit"
            disabled={loading}
            className="inline-flex h-9 min-w-[130px] items-center justify-center bg-white px-6 text-[14px] font-normal text-[#155a86] transition-colors hover:bg-white/90 disabled:opacity-70"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              "Send reset link"
            )}
          </button>

          <button
            type="button"
            onClick={onBack}
            className="text-[13px] text-white/80 hover:text-white hover:underline"
          >
            Back
          </button>
        </div>
      </form>
    </>
  );
}

// ── Break-glass session handoff from /admin/admin/ ────────────────────────────

function consumeBreakGlassSession(): {
  access: string;
  refresh: string;
  user: AuthUser;
} | null {
  const access = sessionStorage.getItem("break_glass_access");
  const refresh = sessionStorage.getItem("break_glass_refresh");
  const rawUser = sessionStorage.getItem("break_glass_user");
  sessionStorage.removeItem("break_glass_access");
  sessionStorage.removeItem("break_glass_refresh");
  sessionStorage.removeItem("break_glass_user");
  sessionStorage.removeItem("break_glass_user_id");
  if (!access || !refresh || !rawUser) return null;
  try {
    return { access, refresh, user: JSON.parse(rawUser) as AuthUser };
  } catch {
    return null;
  }
}

// ── Main LoginPage ────────────────────────────────────────────────────────────

export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const {
    setTokens,
    setUser,
    setAuthMode,
    isAuthenticated,
  } = useAuthStore();

  // Public config — determines native form vs Keycloak redirect.
  const {
    data: authConfig,
    isLoading: configLoading,
    isError: configError,
  } = useQuery({
    queryKey: ["auth-config"],
    queryFn: () => authAPI.getConfig().then((r) => r.data),
    staleTime: 5 * 60 * 1000,
    retry: 2,
  });

  const authMode = authConfig?.auth_mode === "keycloak" ? "keycloak" : "native";

  const [step, setStep] = useState<"credentials" | "otp" | "forgot">(
    "credentials"
  );

  const [pendingUserId, setPendingUserId] = useState("");
  const [userEmail, setUserEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [ssoRedirecting, setSsoRedirecting] = useState(false);

  const credForm = useForm<CredForm>({ resolver: zodResolver(credSchema) });
  const otpForm = useForm<OTPForm>({ resolver: zodResolver(otpSchema) });

  const completeLogin = async (tokenData: {
    access: string;
    refresh: string;
    must_change_password?: boolean;
    user?: AuthUser;
    session_policy?: ServerSessionPolicy;
    deployment?: DeploymentConfig;
  }) => {
    applyServerSessionPolicy(tokenData.session_policy);
    setTokens(tokenData.access, tokenData.refresh);

    if (tokenData.deployment) {
      const { setDeployment } = useAuthStore.getState();
      setDeployment(tokenData.deployment);
    }

    if (tokenData.user) {
      setUser(tokenData.user);
    } else {
      try {
        const { data: me } = await authAPI.me(tokenData.access);
        setUser(me);
      } catch {
        toast.warn("Signed in, but your profile could not be loaded yet.");
      }
    }

    if (tokenData.must_change_password) {
      navigate("/change-password", { replace: true });
    } else {
      const redirectTo = (location.state as any)?.from || "/";
      navigate(redirectTo, { replace: true });
    }
  };

  // Persist auth mode + Hub URL for spoke logout handoff.
  useEffect(() => {
    if (authConfig?.auth_mode) {
      setAuthMode(authConfig.auth_mode);
    }
    const hub = (authConfig?.hub_public_url || "").replace(/\/$/, "");
    if (hub) {
      useAuthStore.getState().setHubPublicUrl(hub);
    }
  }, [authConfig, setAuthMode]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("break_glass") === "true") {
      const handoff = consumeBreakGlassSession();
      if (handoff) {
        void (async () => {
          try {
            applyServerSessionPolicy(undefined);
            setTokens(handoff.access, handoff.refresh);
            setUser(handoff.user);
            // Refresh profile + session policy from the API.
            try {
              const { data: me } = await authAPI.me(handoff.access);
              applyServerSessionPolicy(me.session_policy);
              setUser(me);
            } catch {
              /* tokens are enough to enter the app */
            }
            navigate("/", { replace: true });
          } catch {
            toast.error("Break-glass session handoff failed. Please try again.");
          }
        })();
        return;
      }
    }

    if (isAuthenticated && authMode === "native") {
      navigate("/", { replace: true });
    }
  }, [
    location.search,
    isAuthenticated,
    authMode,
    navigate,
    setTokens,
    setUser,
  ]);

  // Keycloak/spoke mode: Hub is the entry — send users to the financial system
  // login/launcher instead of signing them straight back into DMS.
  useEffect(() => {
    if (configLoading || configError) return;
    if (authMode !== "keycloak") return;
    if (isAuthenticated) {
      navigate("/", { replace: true });
      return;
    }
    const hub = (
      authConfig?.hub_public_url ||
      (import.meta.env.VITE_HUB_PUBLIC_URL as string | undefined) ||
      ""
    ).replace(/\/$/, "");
    setSsoRedirecting(true);
    window.location.replace(hub ? `${hub}/login` : "http://localhost:3001/login");
  }, [authMode, authConfig, configLoading, configError, isAuthenticated, navigate]);

  const onCredentials = async (values: CredForm) => {
    setLoading(true);
    try {
      const { data } = await authAPI.login(values.email, values.password);
      if (data.mfa_required) {
        setPendingUserId(data.user_id);
        setUserEmail(values.email);
        setStep("otp");
        toast.info("A 6-digit verification code has been sent to your email.");
      } else {
        await completeLogin(data);
      }
    } catch (err: any) {
      toast.error(extractApiError(err, "Invalid email or password."));
    } finally {
      setLoading(false);
    }
  };

  const onOTP = async (values: OTPForm) => {
    setLoading(true);
    try {
      const { data } = await authAPI.verifyOTP(pendingUserId, values.otp);
      await completeLogin(data);
    } catch (err: any) {
      toast.error(extractApiError(err, "Invalid or expired verification code."));
    } finally {
      setLoading(false);
    }
  };

  const resendOTP = async () => {
    if (resendCooldown > 0) return;
    setResending(true);
    try {
      await authAPI.resendOTP(pendingUserId);
      toast.success("A new verification code has been sent.");
      setResendCooldown(60);
      const timer = setInterval(() => {
        setResendCooldown((prev) => {
          if (prev <= 1) {
            clearInterval(timer);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch {
      toast.error("Unable to resend code. Please try again shortly.");
    } finally {
      setResending(false);
    }
  };

  // Loading / Keycloak redirect chrome — never fall through to the native form
  // while AUTH_MODE=keycloak (that form is break-glass only via /admin/admin/).
  if (configLoading || (authMode === "keycloak" && ssoRedirecting)) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-sky-50 via-sky-100 to-blue-200">
        <div className="flex items-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
          <p className="text-sm text-gray-600">
            {authMode === "keycloak"
              ? "Returning to the financial system…"
              : "Checking authentication configuration…"}
          </p>
        </div>
      </div>
    );
  }

  if (configError || authMode === "keycloak") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-sky-50 via-sky-100 to-blue-200 p-4">
        <div className="max-w-sm text-center">
          <p className="text-sm text-gray-700">
            {configError
              ? "Could not load authentication configuration. Check that the API is reachable, then refresh."
              : "Continue from the financial system to open DMS."}
          </p>
          <button
            type="button"
            onClick={() => {
              if (authMode === "keycloak") {
                const hub = (
                  authConfig?.hub_public_url ||
                  useAuthStore.getState().hubPublicUrl ||
                  (import.meta.env.VITE_HUB_PUBLIC_URL as string | undefined) ||
                  "http://localhost:3001"
                ).replace(/\/$/, "");
                window.location.replace(`${hub}/login`);
              } else {
                window.location.reload();
              }
            }}
            className="mt-4 inline-flex h-9 items-center justify-center bg-[#155a86] px-5 text-sm text-white"
          >
            {authMode === "keycloak" ? "Go to financial system" : "Retry"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-sky-50 via-sky-100 to-blue-200 flex items-center justify-center p-4">
      <div className="w-full max-w-[440px]">
        <div className="shadow-[0_2px_6px_rgba(0,0,0,0.15)]">
          {/* Light-blue header strip so the logo is visible but still reads as part of the blue card */}
          <div className="flex justify-center px-10 pt-8 pb-6" style={{ backgroundColor: "#dff0fb" }}>
            <img
              src={dmsLogo}
              alt="Flaxem Document Management System"
              className="h-24 w-auto"
            />
          </div>

          <div
            style={{
              background:
                "var(--gradient-sidebar, linear-gradient(180deg, hsl(203 64% 42%) 0%, hsl(203 78% 34%) 100%))",
            }}
          >
          <div className="px-10 pt-8 pb-10">
            {step === "credentials" ? (
              <>
                <h2 className="text-[15px] font-semibold text-white">
                    Sign in
                  </h2>

                  <form
                    onSubmit={credForm.handleSubmit(onCredentials)}
                    className="mt-5 space-y-3"
                  >
                    <input
                      {...credForm.register("email")}
                      type="email"
                      autoComplete="email"
                      autoFocus
                      placeholder="someone@example.com"
                      className="block h-9 w-full border border-white/40 bg-white/10 px-2 text-[14px] text-white placeholder:text-white/60 focus:border-white focus:outline-none"
                    />
                    {credForm.formState.errors.email && (
                      <p className="text-[12px] text-red-200">
                        {credForm.formState.errors.email.message}
                      </p>
                    )}

                    <input
                      {...credForm.register("password")}
                      type="password"
                      autoComplete="current-password"
                      placeholder="Password"
                      className="block h-9 w-full border border-white/40 bg-white/10 px-2 text-[14px] text-white placeholder:text-white/60 focus:border-white focus:outline-none"
                    />
                    {credForm.formState.errors.password && (
                      <p className="text-[12px] text-red-200">
                        {credForm.formState.errors.password.message}
                      </p>
                    )}

                    <div className="pt-3 flex items-center justify-between">
                      <button
                        type="submit"
                        disabled={loading}
                        className="inline-flex h-9 min-w-[110px] items-center justify-center bg-white px-6 text-[14px] font-normal text-[#155a86] transition-colors hover:bg-white/90 disabled:opacity-70"
                      >
                        {loading ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          "Sign in"
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => setStep("forgot")}
                        className="text-[13px] text-white/80 hover:text-white hover:underline"
                      >
                        Forgot password?
                      </button>
                    </div>
                  </form>
                </>
              ) : step === "otp" ? (
                <>
                  <h2 className="text-[15px] font-semibold text-white">
                    Verification
                  </h2>

                  <p className="mt-3 text-[13px] leading-relaxed text-white/80">
                    Enter the verification code sent to{" "}
                    <span className="font-semibold text-white">{userEmail}</span>
                  </p>

                  <form
                    onSubmit={otpForm.handleSubmit(onOTP)}
                    className="mt-5 space-y-3"
                  >
                    <input
                      {...otpForm.register("otp")}
                      maxLength={6}
                      autoFocus
                      placeholder="------"
                      onChange={(e) => {
                        const val = e.target.value.replace(/\D/g, "").slice(0, 6);
                        otpForm.setValue("otp", val);
                        if (val.length === 6) {
                          otpForm.handleSubmit(onOTP)();
                        }
                      }}
                      className="block h-11 w-full border border-white/40 bg-white/10 text-center font-mono text-[22px] tracking-[0.5em] text-white placeholder:text-white/50 focus:border-white focus:outline-none"
                    />
                    {otpForm.formState.errors.otp && (
                      <p className="text-[12px] text-red-200">
                        {otpForm.formState.errors.otp.message}
                      </p>
                    )}

                    <div className="pt-3">
                      <button
                        type="submit"
                        disabled={loading}
                        className="inline-flex h-9 min-w-[110px] items-center justify-center bg-white px-6 text-[14px] font-normal text-[#155a86] transition-colors hover:bg-white/90 disabled:opacity-70"
                      >
                        {loading ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          "Verify"
                        )}
                      </button>
                    </div>
                  </form>

                  <div className="mt-6 flex items-center justify-between border-t border-white/20 pt-4">
                    <button
                      onClick={() => setStep("credentials")}
                      className="text-[13px] text-white/80 hover:underline"
                    >
                      Back
                    </button>

                    <button
                      onClick={resendOTP}
                      disabled={resending || resendCooldown > 0}
                      className="flex items-center gap-2 text-[13px] text-white/80 hover:underline disabled:text-white/40 disabled:no-underline"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${resending ? "animate-spin" : ""}`}
                      />
                      {resendCooldown > 0 ? `${resendCooldown}s` : "Resend code"}
                    </button>
                  </div>
                </>
              ) : (
                /* ── Forgot password panel — same chrome, no navigation ── */
                <ForgotPasswordPanel onBack={() => setStep("credentials")} />
              )}
            </div>

            <div className="px-10 pb-6 text-right text-[11px] text-white/60">
              © {new Date().getFullYear()} Flaxem
            </div>
          </div>
          </div>
        </div>
      </div>
  );
}
