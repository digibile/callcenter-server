import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { EventStore, StoredEvent } from "./webhook.ts";
import type { FollowUpTask } from "./calls.ts";
import type { AudioMeta } from "./audio.ts";
import type { Role } from "./auth.ts";

export type KbStatus = "draft" | "approved" | "retired";
export type KbEntry = { id: string; intent: string; language: string; text: string; status: KbStatus; version: number; updatedAt: string; approvedAt: string | null };
export type KbVersion = { version: number; text: string; at: string };
export type AuditEntry = { at: string; action: string; detail?: unknown };
export type User = { id: string; username: string; displayName: string; role: Role; extension: string | null; active: boolean; createdAt: string };
export type Customer = { id: string; name: string; phones: string[]; note: string; createdAt: string; updatedAt: string };
export type NoteOutcome = "resolved" | "needs_followup" | "transferred" | "no_answer" | "wrong_number" | "other";
export type CallNote = { id: number; callKey: string; customerId: string | null; userId: string; userName: string; text: string; outcome: NoteOutcome; at: string };

export class DuplicateError extends Error {}

/** Everything the app persists. Implement it on the platform's own database when integrating. */
export interface AppStore extends EventStore {
  kind: "memory" | "sqlite";
  list(): StoredEvent[];
  listTasks(): FollowUpTask[];
  addTasks(t: FollowUpTask[]): void; // ignores tasks whose callKey already exists
  setTaskStatus(callKey: string, status: FollowUpTask["status"]): FollowUpTask | null;
  assignTask(callKey: string, userId: string | null): void;
  appendAudit(e: AuditEntry): void;
  recentAudit(n: number): AuditEntry[];
  kbList(): KbEntry[];
  kbCreate(e: { intent: string; language: string; text: string }): KbEntry;
  kbUpdate(id: string, text: string): KbEntry | null;
  kbSetStatus(id: string, status: KbStatus): KbEntry | null;
  kbHistory(id: string): KbVersion[];
  audioList(): AudioMeta[];
  audioGet(id: string): AudioMeta | null;
  audioSave(m: AudioMeta): void;
  // users and sessions
  userCount(): number;
  userCreate(u: { username: string; displayName: string; role: Role; extension: string | null; passHash: string }): User; // throws DuplicateError
  userAuth(username: string): { user: User; passHash: string } | null;
  userGet(id: string): User | null;
  userList(): User[];
  userUpdate(id: string, p: Partial<{ displayName: string; role: Role; extension: string | null; active: boolean; passHash: string }>): User | null;
  sessionCreate(tokenHash: string, userId: string, expiresAt: Date): void;
  sessionUser(tokenHash: string): User | null; // null when unknown, expired, or the user is inactive
  sessionDelete(tokenHash: string): void;
  sessionsDeleteForUser(userId: string): void;
  sessionsDeleteForUserExcept(userId: string, keepTokenHash: string): void;
  // customers and call notes
  customerCreate(c: { name: string; phones: string[]; note: string }): Customer; // throws DuplicateError if a phone is taken
  customerGet(id: string): Customer | null;
  customerUpdate(id: string, p: Partial<{ name: string; phones: string[]; note: string }>): Customer | null;
  customerByPhone(phone: string): Customer | null;
  customerSearch(q: string, limit: number): Customer[];
  settingGet(key: string): unknown | null;
  settingSet(key: string, value: unknown): void;
  settingDelete(key: string): void;
  purgeEventsBefore(iso: string): number;
  purgeAuditBefore(iso: string): number;
  noteAdd(n: Omit<CallNote, "id" | "at" | "userName">): CallNote;
  notesForCall(callKey: string): CallNote[];
  notesForCustomer(customerId: string): CallNote[];
  cdrPageSave(page: { source: "cdrLogs" | "cdrFullLogs"; from: string; to: string; offset: number; payload: unknown }): void;
  cdrPageList(from?: string, to?: string): Array<{ source: "cdrLogs" | "cdrFullLogs"; from: string; to: string; offset: number; fetchedAt: string; payload: unknown }>;
}

const reviveEvent = (j: string): StoredEvent => {
  const e = JSON.parse(j);
  return { ...e, receivedAt: new Date(e.receivedAt), eventTime: e.eventTime ? new Date(e.eventTime) : null };
};

/** Durable store on Node's built-in SQLite (no dependencies). Use ":memory:" for tests. */
export class SqliteStore implements AppStore {
  kind: "memory" | "sqlite" = "sqlite";
  private db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT NOT NULL UNIQUE, call_id TEXT NOT NULL, doc TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_events_call ON events(call_id);
      CREATE TABLE IF NOT EXISTS tasks (call_key TEXT PRIMARY KEY, customer TEXT, line TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, assigned_to TEXT);
      CREATE TABLE IF NOT EXISTS kb (id TEXT PRIMARY KEY, intent TEXT NOT NULL, language TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL, approved_at TEXT);
      CREATE TABLE IF NOT EXISTS kb_history (id TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audio (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, detail TEXT);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL, role TEXT NOT NULL, extension TEXT, active INTEGER NOT NULL DEFAULT 1, pass_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS customer_phones (phone TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, doc TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, call_key TEXT NOT NULL, customer_id TEXT, user_id TEXT NOT NULL, user_name TEXT NOT NULL, text TEXT NOT NULL, outcome TEXT NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_notes_call ON notes(call_key);
      CREATE INDEX IF NOT EXISTS idx_notes_customer ON notes(customer_id);
      CREATE TABLE IF NOT EXISTS cdr_pages (
        source TEXT NOT NULL CHECK (source IN ('cdrLogs', 'cdrFullLogs')),
        range_from TEXT NOT NULL,
        range_to TEXT NOT NULL,
        offset INTEGER NOT NULL CHECK (offset >= 0),
        payload TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (source, range_from, range_to, offset)
      );
      CREATE INDEX IF NOT EXISTS idx_cdr_pages_range ON cdr_pages(range_from, range_to, fetched_at);
    `);
  }
  private all<T>(sql: string, ...p: any[]): T[] { return this.db.prepare(sql).all(...p) as T[]; }
  private one<T>(sql: string, ...p: any[]): T | null { return (this.db.prepare(sql).get(...p) as T | undefined) ?? null; }
  private run(sql: string, ...p: any[]) { return this.db.prepare(sql).run(...p); }

  // events
  async insertIfNew(ev: StoredEvent) {
    return Number(this.run("INSERT OR IGNORE INTO events (dedupe_key, call_id, doc) VALUES (?, ?, ?)", ev.dedupeKey, ev.callID, JSON.stringify(ev)).changes) > 0;
  }
  list() { return this.all<{ doc: string }>("SELECT doc FROM events ORDER BY id").map((r) => reviveEvent(r.doc)); }

  // tasks
  private taskRow(r: any): FollowUpTask {
    return { callKey: r.call_key, customerNumber: r.customer, lineNumber: r.line, status: r.status, createdAt: new Date(r.created_at), assignedTo: r.assigned_to };
  }
  listTasks() { return this.all<any>("SELECT * FROM tasks ORDER BY created_at, call_key").map((r) => this.taskRow(r)); }
  addTasks(t: FollowUpTask[]) {
    for (const x of t) this.run("INSERT OR IGNORE INTO tasks (call_key, customer, line, status, created_at, assigned_to) VALUES (?, ?, ?, ?, ?, ?)", x.callKey, x.customerNumber, x.lineNumber, x.status, x.createdAt.toISOString(), x.assignedTo ?? null);
  }
  setTaskStatus(k: string, status: FollowUpTask["status"]) {
    this.run("UPDATE tasks SET status = ? WHERE call_key = ?", status, k);
    const r = this.one<any>("SELECT * FROM tasks WHERE call_key = ?", k);
    return r ? this.taskRow(r) : null;
  }
  assignTask(k: string, userId: string | null) { this.run("UPDATE tasks SET assigned_to = ? WHERE call_key = ?", userId, k); }

  // audit
  appendAudit(e: AuditEntry) { this.run("INSERT INTO audit (at, action, detail) VALUES (?, ?, ?)", e.at, e.action, e.detail === undefined ? null : JSON.stringify(e.detail)); }
  recentAudit(n: number) {
    return this.all<any>("SELECT at, action, detail FROM audit ORDER BY id DESC LIMIT ?", n).reverse().map((r) => ({ at: r.at, action: r.action, detail: r.detail ? JSON.parse(r.detail) : undefined }));
  }

  // knowledge base
  private kbRow(r: any): KbEntry {
    return { id: r.id, intent: r.intent, language: r.language, text: r.text, status: r.status, version: Number(r.version), updatedAt: r.updated_at, approvedAt: r.approved_at };
  }
  private kbGet(id: string) { const r = this.one<any>("SELECT * FROM kb WHERE id = ?", id); return r ? this.kbRow(r) : null; }
  kbList() { return this.all<any>("SELECT * FROM kb ORDER BY updated_at, id").map((r) => this.kbRow(r)); }
  kbCreate(e: { intent: string; language: string; text: string }) {
    const id = randomUUID();
    this.run("INSERT INTO kb (id, intent, language, text, status, version, updated_at, approved_at) VALUES (?, ?, ?, ?, 'draft', 1, ?, NULL)", id, e.intent, e.language, e.text, new Date().toISOString());
    return this.kbGet(id)!;
  }
  kbUpdate(id: string, text: string) {
    const x = this.kbGet(id);
    if (!x) return null;
    this.run("INSERT INTO kb_history (id, version, text, at) VALUES (?, ?, ?, ?)", id, x.version, x.text, x.updatedAt);
    this.run("UPDATE kb SET text = ?, version = version + 1, status = 'draft', approved_at = NULL, updated_at = ? WHERE id = ?", text, new Date().toISOString(), id);
    return this.kbGet(id);
  }
  kbSetStatus(id: string, status: KbStatus) {
    if (!this.kbGet(id)) return null;
    this.run("UPDATE kb SET status = ?, approved_at = ? WHERE id = ?", status, status === "approved" ? new Date().toISOString() : null, id);
    return this.kbGet(id);
  }
  kbHistory(id: string) { return this.all<any>("SELECT version, text, at FROM kb_history WHERE id = ? ORDER BY version", id).map((r) => ({ version: Number(r.version), text: r.text, at: r.at })); }

  // audio metadata
  audioList() { return this.all<{ doc: string }>("SELECT doc FROM audio").map((r) => JSON.parse(r.doc) as AudioMeta); }
  audioGet(id: string) { const r = this.one<{ doc: string }>("SELECT doc FROM audio WHERE id = ?", id); return r ? (JSON.parse(r.doc) as AudioMeta) : null; }
  audioSave(m: AudioMeta) { this.run("INSERT OR REPLACE INTO audio (id, doc) VALUES (?, ?)", m.id, JSON.stringify(m)); }

  // users and sessions
  private userRow(r: any): User {
    return { id: r.id, username: r.username, displayName: r.display_name, role: r.role, extension: r.extension, active: !!r.active, createdAt: r.created_at };
  }
  userCount() { return Number(this.one<any>("SELECT COUNT(*) AS n FROM users")!.n); }
  userCreate(u: { username: string; displayName: string; role: Role; extension: string | null; passHash: string }) {
    const id = randomUUID();
    try {
      this.run("INSERT INTO users (id, username, display_name, role, extension, active, pass_hash, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)", id, u.username, u.displayName, u.role, u.extension, u.passHash, new Date().toISOString());
    } catch { throw new DuplicateError("username taken"); }
    return this.userGet(id)!;
  }
  userAuth(username: string) {
    const r = this.one<any>("SELECT * FROM users WHERE username = ?", username);
    return r ? { user: this.userRow(r), passHash: r.pass_hash as string } : null;
  }
  userGet(id: string) { const r = this.one<any>("SELECT * FROM users WHERE id = ?", id); return r ? this.userRow(r) : null; }
  userList() { return this.all<any>("SELECT * FROM users ORDER BY created_at, username").map((r) => this.userRow(r)); }
  userUpdate(id: string, p: Partial<{ displayName: string; role: Role; extension: string | null; active: boolean; passHash: string }>) {
    if (!this.userGet(id)) return null;
    if (p.displayName !== undefined) this.run("UPDATE users SET display_name = ? WHERE id = ?", p.displayName, id);
    if (p.role !== undefined) this.run("UPDATE users SET role = ? WHERE id = ?", p.role, id);
    if (p.extension !== undefined) this.run("UPDATE users SET extension = ? WHERE id = ?", p.extension, id);
    if (p.active !== undefined) this.run("UPDATE users SET active = ? WHERE id = ?", p.active ? 1 : 0, id);
    if (p.passHash !== undefined) this.run("UPDATE users SET pass_hash = ? WHERE id = ?", p.passHash, id);
    return this.userGet(id);
  }
  sessionCreate(h: string, userId: string, expiresAt: Date) {
    this.run("DELETE FROM sessions WHERE expires_at < ?", new Date().toISOString());
    this.run("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", h, userId, expiresAt.toISOString());
  }
  sessionUser(h: string) {
    const r = this.one<any>("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1", h, new Date().toISOString());
    return r ? this.userRow(r) : null;
  }
  sessionDelete(h: string) { this.run("DELETE FROM sessions WHERE token_hash = ?", h); }
  sessionsDeleteForUser(userId: string) { this.run("DELETE FROM sessions WHERE user_id = ?", userId); }
  sessionsDeleteForUserExcept(userId: string, keep: string) { this.run("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", userId, keep); }

  // customers and notes
  private customer(r: any): Customer {
    return { id: r.id, name: r.name, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at, phones: this.all<{ phone: string }>("SELECT phone FROM customer_phones WHERE customer_id = ? ORDER BY phone", r.id).map((p) => p.phone) };
  }
  customerCreate(c: { name: string; phones: string[]; note: string }) {
    const id = randomUUID(), at = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.run("INSERT INTO customers (id, name, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", id, c.name, c.note, at, at);
      for (const p of c.phones) this.run("INSERT INTO customer_phones (phone, customer_id) VALUES (?, ?)", p, id);
      this.db.exec("COMMIT");
    } catch { this.db.exec("ROLLBACK"); throw new DuplicateError("phone already belongs to a customer"); }
    return this.customerGet(id)!;
  }
  customerGet(id: string) { const r = this.one<any>("SELECT * FROM customers WHERE id = ?", id); return r ? this.customer(r) : null; }
  customerUpdate(id: string, p: Partial<{ name: string; phones: string[]; note: string }>) {
    if (!this.customerGet(id)) return null;
    this.db.exec("BEGIN");
    try {
      if (p.name !== undefined) this.run("UPDATE customers SET name = ? WHERE id = ?", p.name, id);
      if (p.note !== undefined) this.run("UPDATE customers SET note = ? WHERE id = ?", p.note, id);
      if (p.phones !== undefined) {
        this.run("DELETE FROM customer_phones WHERE customer_id = ?", id);
        for (const ph of p.phones) this.run("INSERT INTO customer_phones (phone, customer_id) VALUES (?, ?)", ph, id);
      }
      this.run("UPDATE customers SET updated_at = ? WHERE id = ?", new Date().toISOString(), id);
      this.db.exec("COMMIT");
    } catch { this.db.exec("ROLLBACK"); throw new DuplicateError("phone already belongs to another customer"); }
    return this.customerGet(id);
  }
  customerByPhone(phone: string) {
    const r = this.one<any>("SELECT c.* FROM customers c JOIN customer_phones p ON p.customer_id = c.id WHERE p.phone = ?", phone);
    return r ? this.customer(r) : null;
  }
  customerSearch(q: string, limit: number) {
    const like = `%${q.replace(/[%_\\]/g, (c) => "\\" + c)}%`;
    return this.all<any>("SELECT DISTINCT c.* FROM customers c LEFT JOIN customer_phones p ON p.customer_id = c.id WHERE c.name LIKE ? ESCAPE '\\' OR p.phone LIKE ? ESCAPE '\\' ORDER BY c.updated_at DESC LIMIT ?", like, like, limit).map((r) => this.customer(r));
  }
  noteAdd(n: Omit<CallNote, "id" | "at" | "userName">) {
    const u = this.userGet(n.userId), at = new Date().toISOString();
    const r = this.run("INSERT INTO notes (call_key, customer_id, user_id, user_name, text, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?)", n.callKey, n.customerId, n.userId, u?.displayName ?? "", n.text, n.outcome, at);
    return { ...n, id: Number(r.lastInsertRowid), at, userName: u?.displayName ?? "" };
  }
  private noteRow(r: any): CallNote { return { id: Number(r.id), callKey: r.call_key, customerId: r.customer_id, userId: r.user_id, userName: r.user_name, text: r.text, outcome: r.outcome, at: r.at }; }
  notesForCall(k: string) { return this.all<any>("SELECT * FROM notes WHERE call_key = ? ORDER BY id", k).map((r) => this.noteRow(r)); }
  notesForCustomer(id: string) { return this.all<any>("SELECT * FROM notes WHERE customer_id = ? ORDER BY id DESC LIMIT 100", id).map((r) => this.noteRow(r)); }
  cdrPageSave(page: { source: "cdrLogs" | "cdrFullLogs"; from: string; to: string; offset: number; payload: unknown }) {
    this.run(
      "INSERT OR REPLACE INTO cdr_pages (source, range_from, range_to, offset, payload, fetched_at) VALUES (?, ?, ?, ?, ?, ?)",
      page.source, page.from, page.to, page.offset, JSON.stringify(page.payload), new Date().toISOString(),
    );
  }
  cdrPageList(from?: string, to?: string) {
    const rows = from && to
      ? this.all<any>("SELECT * FROM cdr_pages WHERE range_from >= ? AND range_to <= ? ORDER BY range_from, range_to, source, offset", from, to)
      : this.all<any>("SELECT * FROM cdr_pages ORDER BY fetched_at DESC LIMIT 100");
    return rows.map((r) => ({
      source: r.source as "cdrLogs" | "cdrFullLogs",
      from: r.range_from,
      to: r.range_to,
      offset: Number(r.offset),
      fetchedAt: r.fetched_at,
      payload: JSON.parse(r.payload) as unknown,
    }));
  }
  settingGet(key: string) { const r = this.one<{ doc: string }>("SELECT doc FROM settings WHERE key = ?", key); return r ? JSON.parse(r.doc) : null; }
  settingSet(key: string, value: unknown) { this.run("INSERT OR REPLACE INTO settings (key, doc) VALUES (?, ?)", key, JSON.stringify(value)); }
  settingDelete(key: string) { this.run("DELETE FROM settings WHERE key = ?", key); }
  purgeEventsBefore(iso: string) { return Number(this.run("DELETE FROM events WHERE json_extract(doc, '$.receivedAt') < ?", iso).changes); }
  purgeAuditBefore(iso: string) { return Number(this.run("DELETE FROM audit WHERE at < ?", iso).changes); }
  close() { this.db.close(); }
}

/** Non-persistent store (tests, or STORAGE=memory): an in-memory SQLite database. */
export class MemoryStore extends SqliteStore {
  constructor() { super(":memory:"); this.kind = "memory"; }
}
