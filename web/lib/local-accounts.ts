/**
 * Local username/password accounts — SERVER-SIDE ONLY.
 *
 * Accounts are created, reset and disabled with scripts/local-account.mjs (no
 * web UI on purpose). Passwords are stored only as scrypt hashes. "Disable" is
 * a SOFT delete (deleted_at) — nothing is ever hard-deleted.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "crypto";
import { systemQueryOne } from "@/lib/db";
import { LOCAL_LOGIN_LIMITS } from "@/lib/local-login-limits";

function scrypt(password: string, salt: Buffer, keyLen: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keyLen, { N, r, p }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Format: scrypt$N$r$p$<salt b64>$<hash b64> (same as scripts/local-account.mjs). */
async function hashLocalPassword(password: string): Promise<string> {
  const { scryptN: N, scryptR: r, scryptP: p, scryptKeyLength, scryptSaltBytes } = LOCAL_LOGIN_LIMITS;
  const salt = randomBytes(scryptSaltBytes);
  const key = await scrypt(password, salt, scryptKeyLength, N, r, p);
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyLocalPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, nStr, rStr, pStr, saltB64, hashB64] = parts;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  // Only our own cost parameters are accepted, so a tampered row can't make
  // login burn unbounded CPU/memory.
  if (N !== LOCAL_LOGIN_LIMITS.scryptN || r !== LOCAL_LOGIN_LIMITS.scryptR || p !== LOCAL_LOGIN_LIMITS.scryptP) {
    return false;
  }
  const expected = Buffer.from(hashB64, "base64");
  if (expected.length !== LOCAL_LOGIN_LIMITS.scryptKeyLength) return false;
  const key = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length, N, r, p);
  return timingSafeEqual(key, expected);
}

let dummyHash: Promise<string> | null = null;
/**
 * Burn the same scrypt work when the username doesn't exist, so response
 * timing doesn't reveal which usernames are real.
 */
export async function burnLocalPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashLocalPassword(randomBytes(16).toString("hex"));
  await verifyLocalPassword(password, await dummyHash);
}

export interface LocalAccountRow {
  id: string;
  username: string;
  email: string;
  password_hash: string;
}

/** Live (not soft-deleted) account by lowercase username. One query. */
export async function findLocalAccountForLogin(username: string): Promise<LocalAccountRow | null> {
  const row = await systemQueryOne<LocalAccountRow>(
    `SELECT id, username, email, password_hash
       FROM local_accounts
      WHERE username = $1 AND deleted_at IS NULL
      LIMIT 1`,
    [username]
  );
  console.log(
    `[API CALL] ${new Date().toISOString()} [AUTH] local account lookup rows=${row ? 1 : 0}`
  );
  return row;
}
