import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export type Role = "superadmin" | "admin" | "supervisor" | "operator" | "viewer";

export type Permission =
  | "calls.view" | "customers.view" | "customers.write" | "notes.write" | "tasks.manage" | "click2dial"
  | "recordings.listen" | "kb.view" | "kb.edit" | "kb.approve" | "audio.view" | "audio.manage"
  | "users.manage" | "audit.view" | "ai.decide" | "operators.view" | "reports.view" | "settings.view" | "settings.manage";

const ALL: Permission[] = [
  "calls.view", "customers.view", "customers.write", "notes.write", "tasks.manage", "click2dial",
  "recordings.listen", "kb.view", "kb.edit", "kb.approve", "audio.view", "audio.manage",
  "users.manage", "audit.view", "ai.decide", "operators.view", "reports.view", "settings.view", "settings.manage",
];

/** Local role matrix. The platform's central access system replaces this when integrated. */
export const PERMISSIONS: Record<Role, Permission[]> = {
  superadmin: ALL,
  admin: ALL,
  supervisor: ALL.filter((p) => p !== "users.manage" && p !== "settings.manage"),
  operator: ["calls.view", "customers.view", "customers.write", "notes.write", "tasks.manage", "click2dial", "kb.view", "audio.view", "ai.decide", "operators.view"],
  viewer: ["calls.view", "kb.view", "audio.view", "operators.view", "reports.view"],
};

export const can = (role: Role, p: Permission) => PERMISSIONS[role].includes(p);

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${scryptSync(pw, salt, 32).toString("hex")}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const a = scryptSync(pw, Buffer.from(salt, "hex"), 32);
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export const newToken = () => randomBytes(32).toString("base64url");
export const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
