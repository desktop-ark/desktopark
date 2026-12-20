#!/usr/bin/env node
// ============================================================================
// Local account admin CLI — username/password sign-in accounts.
//
// LOCAL LOGIN IS FOR INTERNAL ADMIN USE ONLY. Never expose an instance with
// AUTH_LOCAL_LOGIN_ENABLED=true to the public internet.
//
// Usage (DATABASE_URL must point at the system DB, same as the web app):
//   node --env-file=.env.local scripts/local-account.mjs create <username> <email>
//   node --env-file=.env.local scripts/local-account.mjs reset-password <username>
//   node --env-file=.env.local scripts/local-account.mjs disable <username>
//   node --env-file=.env.local scripts/local-account.mjs list
//
// Passwords are prompted (hidden) or read from stdin when piped — never taken
// from argv, so they don't land in shell history or the process list.
// "disable" is a soft delete (deleted_at); nothing is ever hard-deleted.
// Disabling or resetting ends the account's existing sessions within ~5 min.
//
// The limits + scrypt values below MUST match lib/local-login-limits.ts.
// ============================================================================

import { randomBytes, scrypt as scryptCb } from "node:crypto";
import { createInterface } from "node:readline";
import pg from "pg";

const LIMITS = {
  usernameMinLength: 3,
  usernameMaxLength: 64,
  passwordMinLength: 14,
  passwordMaxLength: 256,
  emailMaxLength: 320,
  listMaxRows: 500,
  scryptN: 16384,
  scryptR: 8,
  scryptP: 1,
  scryptKeyLength: 64,
  scryptSaltBytes: 16,
};
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fail(msg) {
  console.error(`[local-account] ERROR: ${msg}`);
  process.exit(1);
}

function validateUsername(raw) {
  const u = String(raw ?? "").trim().toLowerCase();
  if (u.length < LIMITS.usernameMinLength || u.length > LIMITS.usernameMaxLength || !USERNAME_RE.test(u)) {
    fail(
      `username must be ${LIMITS.usernameMinLength}-${LIMITS.usernameMaxLength} chars: lowercase letters, digits, dot, dash, underscore`
    );
  }
  return u;
}

function validateEmail(raw) {
  const e = String(raw ?? "").trim().toLowerCase();
  if (!e || e.length > LIMITS.emailMaxLength || !EMAIL_RE.test(e)) fail("a valid email is required");
  return e;
}

function validatePassword(pw) {
  if (pw.length < LIMITS.passwordMinLength) fail(`password must be at least ${LIMITS.passwordMinLength} characters`);
  if (pw.length > LIMITS.passwordMaxLength) fail(`password must be at most ${LIMITS.passwordMaxLength} characters`);
  return pw;
}

function hashPassword(password) {
  const { scryptN: N, scryptR: r, scryptP: p, scryptKeyLength, scryptSaltBytes } = LIMITS;
  const salt = randomBytes(scryptSaltBytes);
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, scryptKeyLength, { N, r, p }, (err, key) =>
      err ? reject(err) : resolve(`scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`)
    );
  });
}

/** Hidden prompt on a TTY; one line from stdin when piped. */
function readSecret(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    if (process.stdin.isTTY) {
      rl._writeToOutput = (s) => {
        if (s.includes(prompt)) process.stdout.write(s);
      };
    }
    rl.question(prompt, (answer) => {
      rl.close();
      if (process.stdin.isTTY) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

async function readNewPassword() {
  const pw = validatePassword(await readSecret("New password: "));
  if (process.stdin.isTTY) {
    const again = await readSecret("Repeat password: ");
    if (again !== pw) fail("passwords do not match");
  }
  return pw;
}

async function main() {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set (point it at the system DB)");
  if (!["create", "reset-password", "disable", "list"].includes(cmd ?? "")) {
    fail("usage: local-account.mjs <create <username> <email> | reset-password <username> | disable <username> | list>");
  }

  // Validate everything BEFORE prompting or connecting.
  const username = cmd === "list" ? null : validateUsername(arg1);
  const email = cmd === "create" ? validateEmail(arg2) : null;
  const password = cmd === "create" || cmd === "reset-password" ? await readNewPassword() : null;

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    if (cmd === "create") {
      const hash = await hashPassword(password);
      try {
        const res = await client.query(
          `INSERT INTO local_accounts (username, email, password_hash)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [username, email, hash]
        );
        console.log(`[local-account] created "${username}" <${email}> (rows=${res.rowCount})`);
        console.log(
          "[local-account] Sign in, then create a workspace (or have a workspace admin invite this email)."
        );
      } catch (err) {
        if (err?.code === "23505") fail("a live account with that username or email already exists");
        throw err;
      }
    } else if (cmd === "reset-password") {
      const hash = await hashPassword(password);
      const res = await client.query(
        `UPDATE local_accounts
            SET password_hash = $2, password_changed_at = now(), updated_at = now()
          WHERE username = $1 AND deleted_at IS NULL`,
        [username, hash]
      );
      if (res.rowCount === 0) fail(`no live account "${username}"`);
      console.log(`[local-account] password reset for "${username}" (rows=${res.rowCount}); old sessions end within ~5 min`);
    } else if (cmd === "disable") {
      const res = await client.query(
        `UPDATE local_accounts
            SET deleted_at = now(), updated_at = now()
          WHERE username = $1 AND deleted_at IS NULL`,
        [username]
      );
      if (res.rowCount === 0) fail(`no live account "${username}"`);
      console.log(`[local-account] disabled "${username}" (rows=${res.rowCount}); sessions end within ~5 min`);
    } else {
      const res = await client.query(
        `SELECT username, email, created_at, password_changed_at
           FROM local_accounts
          WHERE deleted_at IS NULL
          ORDER BY username
          LIMIT $1`,
        [LIMITS.listMaxRows]
      );
      console.log(`[local-account] live accounts (rows=${res.rowCount}, max ${LIMITS.listMaxRows}):`);
      for (const r of res.rows) {
        console.log(`  ${r.username}  <${r.email}>  created ${new Date(r.created_at).toISOString()}  pw changed ${new Date(r.password_changed_at).toISOString()}`);
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => fail(String(err)));
