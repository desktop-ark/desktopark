"use client";

import { Suspense, useState, useEffect, useCallback } from "react";
import { signIn } from "next-auth/react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { LocalLoginForm } from "./local-login-form";

/** Which sign-in methods the server enabled (lib/auth-methods.ts). */
export interface SignInMethods {
  microsoft: boolean;
  local: boolean;
}

/* ── Feature slides for the right panel ──────────────────────────────── */

const SLIDES = [
  {
    // Devices / clients
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
        <rect x="8" y="4" width="24" height="16" rx="2" stroke="#0ea5e9" strokeWidth="2" />
        <rect x="2" y="24" width="14" height="12" rx="2" stroke="#0ea5e9" strokeWidth="2" />
        <rect x="24" y="24" width="14" height="12" rx="2" stroke="#0ea5e9" strokeWidth="2" />
        <line x1="20" y1="20" x2="9" y2="24" stroke="#0ea5e9" strokeWidth="1.5" />
        <line x1="20" y1="20" x2="31" y2="24" stroke="#0ea5e9" strokeWidth="1.5" />
      </svg>
    ),
    title: "Connect From Anywhere",
    description:
      "Use our native clients for Windows, Linux and IGEL thin clients, connect from your phone, or open your desktop in any modern browser with nothing to install.",
  },
  {
    // Hypervisors
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
        <path d="M20 4L4 12L20 20L36 12L20 4Z" stroke="#0ea5e9" strokeWidth="2" strokeLinejoin="round" />
        <path d="M4 20L20 28L36 20" stroke="#0ea5e9" strokeWidth="2" strokeLinejoin="round" />
        <path d="M4 28L20 36L36 28" stroke="#0ea5e9" strokeWidth="2" strokeLinejoin="round" />
      </svg>
    ),
    title: "Runs on Your Hypervisor",
    description:
      "Desktop Ark works with Microsoft Hyper-V, Proxmox and Morpheus. Keep your desktops on the infrastructure you already own and manage them all from one console.",
  },
  {
    // Pooled desktops
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
        <path d="M8 28L8 16" stroke="#0ea5e9" strokeWidth="3" strokeLinecap="round" />
        <path d="M16 28L16 10" stroke="#0ea5e9" strokeWidth="3" strokeLinecap="round" />
        <path d="M24 28L24 20" stroke="#0ea5e9" strokeWidth="3" strokeLinecap="round" />
        <path d="M32 28L32 6" stroke="#0ea5e9" strokeWidth="3" strokeLinecap="round" />
        <path d="M4 34H36" stroke="#0ea5e9" strokeWidth="2" strokeLinecap="round" />
      </svg>
    ),
    title: "Pooled Desktops, Managed Centrally",
    description:
      "Every desktop in a pool is cloned from one golden image. Patch the image once instead of every PC, reset desktops between users, and keep a few warm so nobody waits at sign-in.",
  },
  {
    // Security
    icon: (
      <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
        <rect x="6" y="16" width="28" height="20" rx="3" stroke="#0ea5e9" strokeWidth="2" />
        <path d="M14 16V10C14 6.68629 16.6863 4 20 4C23.3137 4 26 6.68629 26 10V16" stroke="#0ea5e9" strokeWidth="2" />
        <circle cx="20" cy="27" r="3" fill="#0ea5e9" />
      </svg>
    ),
    title: "No VPN, No Open RDP Ports",
    description:
      "Sessions reach your desktops through a secure relay using short-lived signed tokens. Your hosts never expose RDP to the internet, and there's no VPN for your users to install.",
  },
];

const SLIDE_INTERVAL = 10_000;

/* ── Microsoft icon ──────────────────────────────────────────────────── */

function MicrosoftIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 21 21">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

/* ════════════════════════════ PAGE ═══════════════════════════════════ */

function SignInContent({ methods }: { methods: SignInMethods }) {
  const searchParams = useSearchParams();
  // NextAuth validates that callbackUrl is same-origin, so this is safe.
  const callbackUrl = searchParams.get("callbackUrl") || "/dashboard/desktops";
  // Sign-in was rejected server-side (e.g. domain not on the allowlist).
  // NextAuth redirects here with ?error=AccessDenied. Message stays generic.
  const error = searchParams.get("error");
  const errorMessage =
    error === "AccessDenied"
      ? "This account isn't authorized to access DesktopArk. Please sign in with an approved organization account, or contact your administrator."
      : error === "SessionExpired"
        ? "Your session has ended. Please sign in again."
      : error
        ? "We couldn't sign you in. Please try again, or contact your administrator if this continues."
        : null;
  const [current, setCurrent] = useState(0);

  const next = useCallback(() => {
    setCurrent((prev) => (prev + 1) % SLIDES.length);
  }, []);

  const prev = useCallback(() => {
    setCurrent((prev) => (prev - 1 + SLIDES.length) % SLIDES.length);
  }, []);

  // Auto-advance every 10s
  useEffect(() => {
    const timer = setInterval(next, SLIDE_INTERVAL);
    return () => clearInterval(timer);
  }, [next]);

  const slide = SLIDES[current];

  return (
    <div className="min-h-screen flex flex-col lg:flex-row">
      {/* ── Left: Sign-in ────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col justify-center px-6 sm:px-12 lg:px-20 py-12 bg-white dark:bg-[#0a101e]">
        <div className="w-full max-w-md mx-auto">
          {/* Logo */}
          <Link href="/" className="flex items-center gap-2 mb-12">
            <Image src="/logoNoBak.png" alt="DesktopArk" width={217} height={197} className="h-8 w-auto" />
            <span className="text-xl font-bold text-navy dark:text-white tracking-tight">
              Desktop<span className="text-teal">Ark</span>
            </span>
          </Link>

          {/* Heading */}
          <h1 className="text-3xl font-bold text-navy dark:text-white mb-2">
            Welcome!
          </h1>
          <p className="text-slate-500 dark:text-slate-400 mb-10">
            Sign in to your Desktop Ark workspace to continue
          </p>

          {/* Access / sign-in error banner */}
          {errorMessage && (
            <div
              role="alert"
              className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
            >
              {errorMessage}
            </div>
          )}

          {/* OAuth buttons */}
          {methods.microsoft && (
            <div className="flex flex-col gap-3 mb-6">
              <button
                type="button"
                onClick={() => signIn("microsoft-entra-id", { callbackUrl })}
                className="w-full py-3 rounded-lg border border-slate-200 dark:border-white/15 text-navy dark:text-white text-sm font-medium hover:bg-slate-50 dark:hover:bg-white/5 transition-colors flex items-center justify-center gap-3"
              >
                <MicrosoftIcon />
                Sign in with Microsoft
              </button>
            </div>
          )}

          {/* Divider: OAuth above, local accounts below */}
          {methods.microsoft && methods.local && (
            <div className="flex items-center gap-3 my-6">
              <div className="flex-1 h-px bg-slate-200 dark:bg-white/10" />
              <span className="text-xs text-slate-400 dark:text-slate-500 uppercase tracking-wider font-medium">
                Or use a local account
              </span>
              <div className="flex-1 h-px bg-slate-200 dark:bg-white/10" />
            </div>
          )}

          {/* Local username/password (internal admin accounts) */}
          {methods.local && (
            <div className="mb-6">
              <LocalLoginForm callbackUrl={callbackUrl} />
            </div>
          )}

          {/* Divider */}
          <div className="flex items-center gap-3 my-6">
            <div className="flex-1 h-px bg-slate-200 dark:bg-white/10" />
            <span className="text-xs text-slate-400 dark:text-slate-500 uppercase tracking-wider font-medium">
              Secure Enterprise Authentication
            </span>
            <div className="flex-1 h-px bg-slate-200 dark:bg-white/10" />
          </div>

          {/* Trust note — describes what we do, never implies a certification */}
          <p className="text-center text-xs text-slate-400 dark:text-slate-500 leading-relaxed">
            Encrypted in transit, with multi-factor authentication
          </p>
          {/* AGPL-3.0 §13 source offer — /source redirects to this version's source */}
          <p className="text-center text-xs text-slate-400 dark:text-slate-500">
            Open source under AGPL-3.0 ·{" "}
            <a
              href="/source"
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-slate-600 dark:hover:text-slate-300"
            >
              Source code
            </a>
          </p>
        </div>
      </div>

      {/* ── Right: Feature carousel ──────────────────────────────────── */}
      <div className="flex-1 hidden lg:flex flex-col items-center justify-center bg-slate-50 dark:bg-navy/80 border-l border-slate-100 dark:border-white/5 px-12 xl:px-20 relative overflow-hidden">
        {/* Subtle background decoration */}
        <div className="absolute inset-0 pointer-events-none">
          <div className="absolute top-1/4 right-0 w-64 h-64 rounded-full bg-teal/5 blur-3xl" />
          <div className="absolute bottom-1/4 left-0 w-48 h-48 rounded-full bg-ocean/5 blur-3xl" />
        </div>

        <div className="relative w-full max-w-md text-center">
          {/* Label */}
          <p className="text-xs font-semibold tracking-[0.2em] uppercase text-slate-400 dark:text-slate-500 mb-8">
            Did you know?
          </p>

          {/* Slide content — fixed height to prevent layout shift */}
          <div className="min-h-[260px] flex flex-col items-center justify-start">
            {/* Icon */}
            <div className="mb-6 transition-opacity duration-500">
              {slide.icon}
            </div>

            {/* Title */}
            <h2 className="text-2xl font-bold text-navy dark:text-white mb-4 transition-opacity duration-500">
              {slide.title}
            </h2>

            {/* Description */}
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed max-w-sm transition-opacity duration-500">
              {slide.description}
            </p>
          </div>

          {/* Controls */}
          <div className="flex items-center justify-center gap-4 mt-8">
            {/* Prev */}
            <button
              onClick={prev}
              className="p-1.5 rounded-full text-slate-300 dark:text-slate-600 hover:text-slate-500 dark:hover:text-slate-400 transition-colors"
              aria-label="Previous tip"
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 4L6 10L12 16" />
              </svg>
            </button>

            {/* Dots */}
            <div className="flex items-center gap-2">
              {SLIDES.map((_, i) => (
                <button
                  key={i}
                  onClick={() => setCurrent(i)}
                  aria-label={`Go to tip ${i + 1}`}
                  className={`rounded-full transition-all duration-300 ${
                    i === current
                      ? "w-6 h-2.5 bg-navy dark:bg-teal"
                      : "w-2.5 h-2.5 bg-slate-300 dark:bg-slate-600 hover:bg-slate-400 dark:hover:bg-slate-500"
                  }`}
                />
              ))}
            </div>

            {/* Next */}
            <button
              onClick={next}
              className="p-1.5 rounded-full text-slate-300 dark:text-slate-600 hover:text-slate-500 dark:hover:text-slate-400 transition-colors"
              aria-label="Next tip"
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 4L14 10L8 16" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Rendered by page.tsx, which reads the enabled methods server-side.
export function SignInClient({ methods }: { methods: SignInMethods }) {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-white dark:bg-[#0a101e]">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      }
    >
      <SignInContent methods={methods} />
    </Suspense>
  );
}
