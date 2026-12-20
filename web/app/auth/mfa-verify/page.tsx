"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { Shield, ArrowLeft } from "lucide-react";

export default function MfaVerifyPage() {
  const { update } = useSession();
  const router = useRouter();

  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");

  const handleVerify = async () => {
    setError("");
    setLoading(true);
    try {
      const endpoint = useRecovery
        ? "/api/auth/mfa/recovery"
        : "/api/auth/mfa/verify";
      const payload = useRecovery
        ? { code: recoveryCode.trim() }
        : { code: code.trim() };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();

      if (!res.ok) {
        setError(data.error || "Verification failed");
        return;
      }

      // Mark session as MFA-verified
      await update({ mfaVerified: true });
      router.push("/dashboard");
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-white dark:bg-[#0a101e] px-4">
      <div className="w-full max-w-sm">
        {/* Logo */}
        <Link href="/" className="flex items-center gap-2 mb-8 justify-center">
          <Image src="/logoNoBak.png" alt="DesktopArk" width={217} height={197} className="h-7 w-auto" />
          <span className="text-lg font-bold text-navy dark:text-white tracking-tight">
            Desktop<span className="text-teal">Ark</span>
          </span>
        </Link>

        {/* Card */}
        <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <Shield className="h-5 w-5 text-teal" />
            <h1 className="text-lg font-semibold text-card-foreground">
              Two-Factor Authentication
            </h1>
          </div>

          {!useRecovery ? (
            <>
              <p className="text-sm text-muted-foreground mb-4">
                Enter the 6-digit code from your authenticator app.
              </p>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => {
                  const v = e.target.value.replace(/\D/g, "");
                  setCode(v);
                  setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && code.length === 6) handleVerify();
                }}
                placeholder="000000"
                className="w-full rounded-lg border border-input bg-background px-3 py-3 text-center text-xl font-mono tracking-[0.3em] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                autoFocus
              />
            </>
          ) : (
            <>
              <button
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground mb-3"
                onClick={() => { setUseRecovery(false); setError(""); }}
              >
                <ArrowLeft className="h-3 w-3" /> Back to authenticator code
              </button>
              <p className="text-sm text-muted-foreground mb-4">
                Enter one of your recovery codes (format: XXXX-XXXX).
              </p>
              <input
                type="text"
                maxLength={9}
                value={recoveryCode}
                onChange={(e) => { setRecoveryCode(e.target.value.toUpperCase()); setError(""); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && recoveryCode.length >= 9) handleVerify();
                }}
                placeholder="XXXX-XXXX"
                className="w-full rounded-lg border border-input bg-background px-3 py-3 text-center text-lg font-mono tracking-wider text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                autoFocus
              />
            </>
          )}

          {error && (
            <p className="mt-3 text-sm text-red-600 dark:text-red-400 text-center">
              {error}
            </p>
          )}

          <button
            className="mt-4 w-full rounded-lg bg-teal px-4 py-2.5 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
            disabled={
              loading ||
              (!useRecovery && code.length !== 6) ||
              (useRecovery && recoveryCode.length < 9)
            }
            onClick={handleVerify}
          >
            {loading ? "Verifying..." : "Verify"}
          </button>

          {!useRecovery && (
            <button
              className="mt-3 w-full text-xs text-muted-foreground hover:text-foreground transition-colors"
              onClick={() => { setUseRecovery(true); setError(""); }}
            >
              Lost your authenticator? Use a recovery code
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
