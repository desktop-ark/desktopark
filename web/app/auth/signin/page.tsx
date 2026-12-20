import { AUTH_METHODS } from "@/lib/auth-methods";
import { SignInClient } from "./signin-client";

// Server wrapper: which sign-in methods exist is decided server-side from env
// (lib/auth-methods.ts) and handed to the client page as plain booleans.
export const dynamic = "force-dynamic";

export default function SignInPage() {
  return <SignInClient methods={{ microsoft: AUTH_METHODS.microsoft, local: AUTH_METHODS.local }} />;
}
