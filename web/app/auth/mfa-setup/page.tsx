"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { Shield, Copy, Check, ArrowRight } from "lucide-react";

type Step = "qr" | "verify" | "codes" | "done";

export default function MfaSetupPage() {
  const { update } = useSession();
  const router = useRouter();

  const [step, setStep] = useState<Step>("qr");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [manualKey, setManualKey] = useState("");
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  // Step 1: Generate QR on mount
  const handleStartSetup = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/mfa/setup", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to start setup");
        return;
      }
      setQrDataUrl(data.qrDataUrl);
      setManualKey(data.manualKey);
      setStep("qr");
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  // Step 2: Verify code
  const handleVerifyCode = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/mfa/verify-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Invalid code");
        return;
      }
      setRecoveryCodes(data.recoveryCodes);
      setStep("codes");
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  // Step 3: Confirm saved codes
  const handleDone = async () => {
    await update({ mfaVerified: true });
    router.push("/dashboard");
  };

  const handleCopyCodes = () => {
    navigator.clipboard.writeText(recoveryCodes.join("\n"));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Start setup automatically on first render
  if (!qrDataUrl && !loading && !error && step === "qr") {
    handleStartSetup();
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-white dark:bg-[#0a101e] px-4">
      <div className="w-full max-w-md">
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
              Set Up Two-Factor Authentication
            </h1>
          </div>

          {/* Step indicator */}
          <div className="flex items-center gap-2 mb-6">
            {(["Scan QR", "Enter Code", "Save Codes"] as const).map((label, i) => {
              const stepIdx =
                step === "qr" ? 0 : step === "verify" ? 1 : 2;
              return (
                <div key={label} className="flex items-center gap-2">
                  <div
                    className={`h-6 w-6 rounded-full flex items-center justify-center text-xs font-medium ${
                      i <= stepIdx
                        ? "bg-teal text-white"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {i + 1}
                  </div>
                  <span className={`text-xs ${i <= stepIdx ? "text-foreground" : "text-muted-foreground"}`}>
                    {label}
                  </span>
                  {i < 2 && <ArrowRight className="h-3 w-3 text-muted-foreground" />}
                </div>
              );
            })}
          </div>

          {/* QR Step */}
          {step === "qr" && (
            <>
              {loading ? (
                <div className="flex justify-center py-12">
                  <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
                </div>
              ) : qrDataUrl ? (
                <>
                  <p className="text-sm text-muted-foreground mb-4">
                    Scan this QR code with your authenticator app (Google Authenticator, Microsoft Authenticator, Authy, etc.)
                  </p>
                  <div className="flex justify-center mb-4">
                    <img
                      src={qrDataUrl}
                      alt="TOTP QR Code"
                      className="rounded-lg border border-border"
                      width={200}
                      height={200}
                    />
                  </div>
                  <details className="mb-4">
                    <summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground">
                      Can&apos;t scan? Enter this key manually
                    </summary>
                    <div className="mt-2 p-3 rounded-lg bg-muted">
                      <code className="text-xs font-mono text-foreground break-all select-all">
                        {manualKey}
                      </code>
                    </div>
                  </details>
                  <button
                    className="w-full rounded-lg bg-teal px-4 py-2.5 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
                    onClick={() => setStep("verify")}
                  >
                    I&apos;ve scanned the code
                  </button>
                </>
              ) : null}
            </>
          )}

          {/* Verify Step */}
          {step === "verify" && (
            <>
              <p className="text-sm text-muted-foreground mb-4">
                Enter the 6-digit code from your authenticator app to confirm setup.
              </p>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, ""));
                  setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && code.length === 6) handleVerifyCode();
                }}
                placeholder="000000"
                className="w-full rounded-lg border border-input bg-background px-3 py-3 text-center text-xl font-mono tracking-[0.3em] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                autoFocus
              />
              <button
                className="mt-4 w-full rounded-lg bg-teal px-4 py-2.5 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
                disabled={loading || code.length !== 6}
                onClick={handleVerifyCode}
              >
                {loading ? "Verifying..." : "Verify & Enable"}
              </button>
            </>
          )}

          {/* Recovery Codes Step */}
          {step === "codes" && (
            <>
              <p className="text-sm text-muted-foreground mb-4">
                Save these recovery codes in a safe place. Each code can only be used once.
                If you lose your authenticator, these are the only way to access your account.
              </p>
              <div className="grid grid-cols-2 gap-2 mb-4 p-3 rounded-lg bg-muted max-h-48 overflow-y-auto">
                {recoveryCodes.map((c) => (
                  <code
                    key={c}
                    className="text-sm font-mono text-foreground text-center py-1"
                  >
                    {c}
                  </code>
                ))}
              </div>
              <button
                className="mb-3 w-full rounded-lg border border-border px-4 py-2 text-sm font-medium text-card-foreground hover:bg-muted transition-colors flex items-center justify-center gap-2"
                onClick={handleCopyCodes}
              >
                {copied ? (
                  <><Check className="h-3.5 w-3.5 text-emerald-500" /> Copied!</>
                ) : (
                  <><Copy className="h-3.5 w-3.5" /> Copy all codes</>
                )}
              </button>
              <button
                className="w-full rounded-lg bg-teal px-4 py-2.5 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
                onClick={handleDone}
              >
                I&apos;ve saved my codes — Continue
              </button>
            </>
          )}

          {error && (
            <p className="mt-3 text-sm text-red-600 dark:text-red-400 text-center">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
