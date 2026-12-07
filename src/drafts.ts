import {revisionOf} from "@mdbase-dev/sdk";
export const draftRevision = (body: string): string => revisionOf(body);
export type DraftLock = <T>(operation: () => T) => Promise<T>;
export interface CreateAttempt {
  readonly mutationId: string;
  readonly recordId: string;
  readonly body: string;
  readonly typeName: string;
  readonly createdField: string;
  readonly path: string;
  readonly created: string;
  readonly account: string;
  readonly installation: string;
}
export interface JournalDraft {
  readonly id: string;
  readonly created: string;
  readonly createdMs: number;
  body: string;
  /** Revision of the text actually read, not a fresh revision borrowed at save. */
  readonly revision?: string;
  /** Explicit review is required before replaying text from a stale native view. */
  reviewRequired?: boolean;
  /** The original record was read as missing; local text is never discarded. */
  deletedElsewhere?: boolean;
  path: string | null;
  targetCollectionId: string | null;
  /** Signed-in account the destination collection belongs to. Only that
   * account is offered this draft; sign-out erases it. */
  account?: string;
  recordId: string | null;
  savedBody: string | null;
  /** Native revision associated with savedBody, separate from the local text revision. */
  savedRecordRevision?: string | undefined;
  /** Last revision witnessed in this draft's on-device write. */
  pendingRecordRevision?: string | undefined;
  /** Installation that reattached to the confirmed record after reapproval. */
  recordInstallation?: string;
  createAttempt: CreateAttempt | null;
  finished: boolean;
  touchedMs: number;
  /** Prototype text has no original native capture identity. Import is local only. */
  legacyKey?: string;
}
/** Empty text is a real edit once a page has an original save identity. */
export function hasDraftContent(draft: JournalDraft): boolean {
  return !!draft.recordId || !!draft.createAttempt || !!draft.body.trim();
}
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
const prefix = "journal.native.note.";
const checkpointPrefix = "journal.native.pending.";
interface StoredDraft {bytes: string; draft: JournalDraft; flat?: boolean}
interface Checkpoint {
  draft: JournalDraft;
  requireExisting: boolean;
}
export interface RecoveredInput extends Checkpoint {
  key: string;
  error: DraftConflictError | DraftPersistenceError;
}
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
function validDraft(value: unknown): value is JournalDraft {
  if (!object(value) || !uuid(value.id) || typeof value.created !== "string" || !Number.isFinite(Date.parse(value.created)) || !Number.isFinite(value.createdMs) ||
      typeof value.body !== "string" || value.body.length > 4 * 1024 * 1024 || !textOrNull(value.path) || !textOrNull(value.targetCollectionId) ||
      !textOrNull(value.recordId) || !textOrNull(value.savedBody) || typeof value.finished !== "boolean" || !Number.isFinite(value.touchedMs)) return false;
  if (value.legacyKey !== undefined && (typeof value.legacyKey !== "string" || !value.legacyKey.startsWith("journal.note.") || value.legacyKey.length > 1024 || value.createAttempt !== null || value.recordId !== null)) return false;
  if (value.reviewRequired !== undefined && typeof value.reviewRequired !== "boolean") return false;
  if (value.account !== undefined && (typeof value.account !== "string" || !value.account || object(value.createAttempt) && value.createAttempt.account !== value.account)) return false;
  if (value.deletedElsewhere !== undefined && typeof value.deletedElsewhere !== "boolean") return false;
  if (value.savedRecordRevision !== undefined && typeof value.savedRecordRevision !== "string" ||
      value.pendingRecordRevision !== undefined && typeof value.pendingRecordRevision !== "string") return false;
  const attempt = value.createAttempt;
  if (attempt !== null && (!object(attempt) || ["body", "typeName", "createdField", "path", "created", "account", "installation"].some(key => typeof attempt[key] !== "string") ||
      !uuid(attempt.mutationId) || !uuid(attempt.recordId) || attempt.created !== value.created || attempt.path !== value.path || !value.targetCollectionId)) return false;
  if (value.recordId !== null && (!uuid(value.recordId) || (object(attempt) && value.recordId !== attempt.recordId))) return false;
  if (value.recordInstallation !== undefined && (typeof value.recordInstallation !== "string" || !attempt || value.savedBody === null)) return false;
  return value.savedBody === null || value.recordId !== null;
}
export class DraftConflictError extends Error {
  constructor() {super("This note changed in another tab. Your text is still here. Copy your text before switching drafts.");}
}
export class DraftPersistenceError extends Error {
  constructor() {super("Keep this page open: Journal cannot preserve its text on this device.");}
}
/** Local writing is independent of registration and native readiness. Failed
 * persistence is never permission to capture a remote write or clear text. */
export interface JournalPreferences {
  folder: string;
  theme: "system" | "light" | "dark";
  entryTypes?: Record<string, string>;
}
/** Drafts tied to a collection or a signed-in account, as opposed to writing
 * started before sign-in. Imported prototype copies stay local-only. */
function accountBound(draft: JournalDraft): boolean {
  if (draft.legacyKey && !draft.account) return false;
  return !!(draft.account || draft.targetCollectionId || draft.createAttempt || draft.recordId);
}
export class JournalDrafts {
  private readonly pins = new Map<string, number>();
  /** Whose drafts are visible: undefined applies no account filter (a build
   * without sign-in), null hides every account's drafts (signed out or not
   * known yet), and an account ID shows only that account's drafts. */
  private visibleAccount: string | null | undefined = undefined;
  get account(): string | null | undefined {return this.visibleAccount;}
  private visible(draft: JournalDraft): boolean {
    return this.visibleAccount === undefined || draft.account === undefined || draft.account === this.visibleAccount;
  }
  private locked = false;
  // Metadata-only writes keep the same text revision.
  private lastBodyRevision: {body: string; revision: string} | null = null;
  revision(body: string): string {
    if (this.lastBodyRevision?.body !== body) this.lastBodyRevision = {body, revision: draftRevision(body)};
    return this.lastBodyRevision.revision;
  }
  constructor(private readonly storage: DraftStorage, private readonly limits = {maxBytes: 3 * 1024 * 1024, maxDrafts: 256}, private readonly lock?: DraftLock) {}
  /** All browser mutations share one origin lock, including metadata and pruning.
   * Operations are synchronous: no network/SDK await holds the storage lock.
   * Memory-storage tests do not need a browser lock. */
  mutate<T>(operation: () => T): Promise<T> {
    if (!this.lock || this.locked) {
      try {return Promise.resolve(operation());} catch (error) {return Promise.reject(error);}
    }
    return this.lock(() => {
      this.locked = true;
      try {return operation();} finally {this.locked = false;}
    });
  }
  private requireLock(): void {if (this.lock && !this.locked) throw new DraftPersistenceError();}
  pin(id: string): () => void {
    this.pins.set(id, (this.pins.get(id) ?? 0) + 1);
    let released = false;
    return () => {if (released) return; released = true; const count = (this.pins.get(id) ?? 1) - 1; if (count) this.pins.set(id, count); else this.pins.delete(id);};
  }
  preferences(): JournalPreferences {
    try {
      const parse = (bytes: string | null): unknown => {try {return JSON.parse(bytes ?? "null");} catch {return null;}};
      const modern = parse(this.storage.getItem("journal.prefs.v2"));
      const oldBytes = object(modern) ? null : this.storage.getItem("journal.prefs.v1");
      const value = object(modern) ? modern : parse(oldBytes);
      const preferences: JournalPreferences = {folder: object(value) && typeof value.folder === "string" ? value.folder : "journal",
        theme: object(value) && (value.theme === "light" || value.theme === "dark") ? value.theme : "system"};
      if (object(value) && object(value.entryTypes)) preferences.entryTypes = Object.fromEntries(Object.entries(value.entryTypes)
        .filter(([id, type]) => id.length <= 200 && typeof type === "string" && type.length <= 200).slice(-64)) as Record<string, string>;
      if (!object(modern) && oldBytes !== null) {
        try {this.savePreferences(preferences);} catch {/* Keep legacy choices in RAM; retry migration after storage recovers. */}
      }
      return preferences;
    } catch { /* Defaults are writing preferences, never native authority. */ }
    return {folder: "journal", theme: "system"};
  }
  savePreferences(preferences: JournalPreferences): void {
    this.requireLock();
    try {const bytes = JSON.stringify(preferences); this.bound("journal.prefs.v2", bytes); this.storage.setItem("journal.prefs.v2", bytes);
      if (this.storage.getItem("journal.prefs.v2") !== bytes) throw new DraftPersistenceError();} catch {throw new DraftPersistenceError();}
  }
  private lastRead: StoredDraft | null = null;
  private listed: Map<string, StoredDraft> | undefined;
  private read(id: string, previous: StoredDraft | null | undefined): StoredDraft | null {
    let bytes: string | null;
    try {bytes = this.storage.getItem(prefix + id);} catch {throw new DraftPersistenceError();}
    if (!bytes) return null;
    if (previous?.bytes === bytes) return previous.draft.id === id && this.visible(previous.draft) ? previous : null;
    let data: unknown;
    try {data = JSON.parse(bytes);} catch {return null;}
    if (!validDraft(data) || data.id !== id || !this.visible(data)) return null;
    return {bytes, draft: {...data, revision: this.revision(data.body)}};
  }
  get(id: string): JournalDraft | null {
    const stored = this.read(id, this.lastRead);
    if (!stored) return null;
    this.lastRead = stored;
    const {draft} = stored;
    return {...draft, createAttempt: draft.createAttempt ? {...draft.createAttempt} : null};
  }
  put(draft: JournalDraft): JournalDraft {
    this.requireLock();
    return this.write(draft, this.get(draft.id));
  }
  // Callers hold the origin lock from the original read through readback.
  private write(draft: JournalDraft, existing: JournalDraft | null): JournalDraft {
    if (!validDraft(draft)) throw new DraftPersistenceError();
    if (existing && existing.revision !== draft.revision) throw new DraftConflictError();
    const next: JournalDraft = {...draft, revision: this.revision(draft.body)};
    // A draft bound to a collection belongs to the account that is signed in.
    if (typeof this.visibleAccount === "string" && next.account === undefined && !next.legacyKey &&
        (next.targetCollectionId || next.createAttempt)) next.account = this.visibleAccount;
    if (!validDraft(next) || !this.visible(next)) throw new DraftPersistenceError();
    const bytes = JSON.stringify(next);
    try {
      this.bound(prefix + draft.id, bytes);
      this.storage.setItem(prefix + draft.id, bytes);
      if (this.storage.getItem(prefix + draft.id) !== bytes) throw new DraftPersistenceError();
    } catch {throw new DraftPersistenceError();}
    // The write and readback agreed. Keep an independent snapshot so the next
    // status render can use these bytes without parsing the full note again.
    this.lastRead = {bytes, draft: {...next, createAttempt: next.createAttempt ? {...next.createAttempt} : null}};
    return next;
  }
  /** Change only text against the displayed base. Retain newer save metadata,
   * original creation identities and destination, never stale UI metadata. */
  updateBody(base: JournalDraft, body: string, path: string | null, requireExisting = false): JournalDraft {
    this.requireLock();
    const existing = this.get(base.id);
    if (requireExisting && !existing) throw new DraftPersistenceError();
    if (existing && (existing.revision !== base.revision || existing.targetCollectionId !== base.targetCollectionId)) throw new DraftConflictError();
    return this.write({...existing ?? base, body, path: existing?.path ?? path, touchedMs: Date.now()}, existing);
  }
  /** Page teardown cannot wait for a Web Lock. Persist an immutable intent in
   * its own slot. Only a locked mutation may publish it as the shared draft. */
  checkpoint(draft: JournalDraft, requireExisting: boolean, previousKey: string | null): string {
    if (!validDraft(draft)) throw new DraftPersistenceError();
    const key = checkpointPrefix + crypto.randomUUID();
    const bytes = JSON.stringify({draft, requireExisting} satisfies Checkpoint);
    try {
      if (previousKey && this.storage.getItem(previousKey) === bytes) return previousKey;
      this.bound(key, bytes, false);
      this.storage.setItem(key, bytes);
      if (this.storage.getItem(key) !== bytes) throw new DraftPersistenceError();
      if (previousKey) this.forgetCheckpoint(previousKey);
    } catch {throw new DraftPersistenceError();}
    return key;
  }
  forgetCheckpoint(key: string): void {
    if (!key.startsWith(checkpointPrefix)) throw new DraftPersistenceError();
    this.storage.removeItem(key);
    if (this.storage.getItem(key) !== null) throw new DraftPersistenceError();
  }
  /** Restart under the ordinary origin lock. An incompatible checkpoint
   * stays in its own slot and opens for explicit copy/use-saved recovery. */
  recoverInputs(collection: string | null): RecoveredInput | undefined {
    const keys: string[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (key?.startsWith(checkpointPrefix)) keys.push(key);
    }
    for (const key of keys) {
      const bytes = this.storage.getItem(key);
      if (!bytes) continue;
      const value: unknown = JSON.parse(bytes);
      if (!object(value) || !validDraft(value.draft) || typeof value.requireExisting !== "boolean") throw new DraftPersistenceError();
      const {draft, requireExisting} = value;
      if (!this.visible(draft) || collection && draft.targetCollectionId !== collection) continue;
      try {
        this.requireLock();
        const existing = this.get(draft.id);
        if (!existing || existing.body !== draft.body || existing.targetCollectionId !== draft.targetCollectionId) {
          this.updateBody(draft, draft.body, draft.path, requireExisting);
        }
        this.forgetCheckpoint(key);
      } catch (error) {
        return {key, draft, requireExisting, error: error instanceof DraftConflictError ? error : new DraftPersistenceError()};
      }
    }
  }
  private canPrune(draft: JournalDraft, now: number): boolean {
    return !this.pins.has(draft.id) && draft.finished && !!draft.recordId && !draft.legacyKey && !draft.reviewRequired && !draft.pendingRecordRevision &&
      draft.body === draft.savedBody && draft.touchedMs <= now - 6 * 60 * 60 * 1000;
  }
  /** Reclaim old confirmed copies on a new visit, before hitting a quota.
   * Unresolved writing and borrowed leases stay protected by the same rule. */
  pruneConfirmed(now = Date.now()): number {
    this.requireLock();
    let removed = 0;
    for (const draft of this.list()) {
      if (!this.canPrune(draft, now)) continue;
      const key = prefix + draft.id, bytes = this.storage.getItem(key), current = this.get(draft.id);
      if (!current || !this.canPrune(current, now) || this.storage.getItem(key) !== bytes) continue;
      this.storage.removeItem(key);
      if (this.storage.getItem(key) !== null) throw new DraftPersistenceError();
      removed++;
    }
    return removed;
  }
  /** Show only this account's drafts from now on, and erase any draft kept
   * for another account or kept before drafts recorded their account. */
  useAccount(account: string): number {
    this.visibleAccount = null;
    const removed = this.erase(draft => accountBound(draft) && draft.account !== account);
    this.visibleAccount = account;
    return removed;
  }
  /** Signed out, or not known yet: no account's drafts are offered. When the
   * device is known to be signed out, drafts kept for an account are erased. */
  hideAccounts(signedOut: boolean): number {
    this.visibleAccount = null;
    return signedOut ? this.erase(accountBound) : 0;
  }
  /** Drafts written before drafts recorded their account cannot be told apart
   * from another account's. Erase them; writing started before sign-in stays. */
  eraseUnscoped(): number {
    return this.erase(draft => accountBound(draft) && draft.account === undefined);
  }
  /** Access to one collection was removed. Erase its drafts only. */
  eraseCollection(collectionId: string): number {
    return this.erase(draft => !(draft.legacyKey && !draft.account) && draft.targetCollectionId === collectionId);
  }
  /** Sign-out: erase every note Journal keeps in this browser, including
   * pending input checkpoints and earlier prototype copies. Settings stay. */
  eraseAll(): number {
    this.visibleAccount = null;
    return this.remove(key => key.startsWith(prefix) || key.startsWith(checkpointPrefix) || key.startsWith("journal.note."));
  }
  /** Erasure never waits for the origin lock: sign-out must finish even when
   * locks or a peer tab are unavailable. It only removes keys. */
  private erase(match: (draft: JournalDraft) => boolean): number {
    return this.remove((key, bytes) => {
      if (!key.startsWith(prefix) && !key.startsWith(checkpointPrefix)) return false;
      let value: unknown;
      try {value = JSON.parse(bytes);} catch {return false;}
      const draft = key.startsWith(checkpointPrefix) && object(value) ? value.draft : value;
      return validDraft(draft) && match(draft);
    });
  }
  private remove(match: (key: string, bytes: string) => boolean): number {
    const keys: string[] = [];
    try {
      for (let i = 0; i < this.storage.length; i++) {
        const key = this.storage.key(i);
        if (key?.startsWith("journal.") && match(key, this.storage.getItem(key) ?? "")) keys.push(key);
      }
      for (const key of keys) this.storage.removeItem(key);
    } catch {throw new DraftPersistenceError();}
    this.lastRead = null; this.listed = undefined;
    for (const key of keys) if (this.storage.getItem(key) !== null) throw new DraftPersistenceError();
    return keys.length;
  }
  /** Evict only old, finished, confirmed native copies, never unsaved
   * text, imported text, pinned SDK leases, or another application's storage. */
  private bound(key: string, bytes: string, prune = true): void {
    // A fresh journal usually has only the current note. Skip the quota
    // inventory when replacing that single key, including its full UTF-16 cost.
    const length = this.storage.length;
    if ((length === 0 || length === 1 && this.storage.key(0) === key) &&
        2 * (key.length + bytes.length) <= this.limits.maxBytes &&
        (key.startsWith(prefix) ? 1 : 0) <= this.limits.maxDrafts) return;
    const entries = new Map<string, string>();
    for (let i = 0; i < this.storage.length; i++) {
      const name = this.storage.key(i);
      if (name !== key && name?.startsWith("journal.")) entries.set(name, this.storage.getItem(name) ?? "");
    }
    entries.set(key, bytes);
    let size = 0, count = 0;
    entries.forEach((value, name) => {
      size += 2 * (name.length + value.length);
      if (name.startsWith(prefix)) count++;
    });
    if (size <= this.limits.maxBytes && count <= this.limits.maxDrafts) return;
    if (!prune) throw new DraftPersistenceError();
    for (const draft of this.list().sort((a, b) => a.touchedMs - b.touchedMs)) {
      if (draft.id === key.slice(prefix.length) || !this.canPrune(draft, Date.now())) continue;
      const name = prefix + draft.id;
      const value = entries.get(name);
      if (this.storage.getItem(name) !== value) continue;
      this.storage.removeItem(name);
      if (this.storage.getItem(name) !== null) throw new DraftPersistenceError();
      entries.delete(name);
      size -= 2 * (name.length + value.length);
      count--;
      if (size <= this.limits.maxBytes && count <= this.limits.maxDrafts) return;
    }
    throw new DraftPersistenceError();
  }
  patch(id: string, patch: Partial<JournalDraft>): JournalDraft {
    this.requireLock();
    const draft = this.get(id);
    if (!draft) throw new DraftPersistenceError();
    return this.write({...draft, ...patch, id: draft.id}, draft);
  }
  list(): JournalDraft[] {
    const result: JournalDraft[] = [];
    let next: Map<string, StoredDraft> | undefined;
    let listedBytes = 0;
    try {
      const length = this.storage.length;
      if (length <= 1) {
        this.listed = undefined;
        const key = length === 1 ? this.storage.key(0) : null;
        const draft = key?.startsWith(prefix) ? this.get(key.slice(prefix.length)) : null;
        return draft ? [draft] : [];
      }
      for (let i = 0; i < this.storage.length; i++) {
        const key = this.storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        const stored = this.read(id, this.listed?.get(id));
        if (!stored) continue;
        // Validated JSON can include extension fields. Share only immutable
        // field values, and classify the snapshot once per durable byte change.
        stored.flat ??= Object.values(stored.draft).every(value => value === null || typeof value !== "object");
        result.push(stored.flat ? {...stored.draft} : structuredClone(stored.draft));
        // Only this inventory survives until the next list. A hit still reads
        // the slot and compares all durable bytes, including peer metadata.
        listedBytes += 2 * (key.length + stored.bytes.length);
        if (listedBytes <= this.limits.maxBytes && result.length <= this.limits.maxDrafts) {
          next ??= new Map();
          next.set(id, stored);
        }
      }
    } catch {throw new DraftPersistenceError();}
    this.listed = next;
    return result.sort((a, b) => a.createdMs - b.createdMs);
  }
  blank(collectionId: string | null, now = new Date()): JournalDraft {
    return {id: crypto.randomUUID(), created: localIso(now), createdMs: now.getTime(), body: "", path: null,
      targetCollectionId: collectionId, recordId: null, savedBody: null, createAttempt: null,
      finished: false, touchedMs: now.getTime()};
  }
  create(collectionId: string | null, now = new Date()): JournalDraft {
    return this.put(this.blank(collectionId, now));
  }
  /** Import pending prototype writing once per source key. Original bytes and
   * destination survive; missing native identities never become new writes. */
  importLegacy(): void {
    this.requireLock();
    const keys: string[] = [];
    for (let i = 0; i < this.storage.length; i++) {const key = this.storage.key(i); if (key?.startsWith("journal.note.")) keys.push(key);}
    if (!keys.length) return;
    const imported = new Set(this.list().flatMap(draft => draft.legacyKey ? [draft.legacyKey] : []));
    let failed = false;
    for (const key of keys) {
      if (imported.has(key)) continue;
      let value: unknown;
      try {value = JSON.parse(this.storage.getItem(key) ?? "null");} catch {continue;}
      if (!object(value) || typeof value.body !== "string" || !value.body.trim() || value.body === value.savedBody) continue;
      const legacyMs = typeof value.createdMs === "number" && Number.isFinite(value.createdMs) && Number.isFinite(new Date(value.createdMs).getTime()) ? value.createdMs : null;
      const date = typeof value.created === "string" && Number.isFinite(Date.parse(value.created)) ? new Date(value.created) :
        legacyMs !== null ? new Date(legacyMs) : new Date();
      const draft = this.blank(typeof value.targetCollectionId === "string" ? value.targetCollectionId : typeof value.createdIn === "string" ? value.createdIn : null, date);
      if (uuid(value.id) && this.storage.getItem(prefix + value.id) === null) Object.assign(draft, {id: value.id});
      try {
        this.put({...draft, body: value.body, path: typeof value.path === "string" ? value.path : null,
          created: typeof value.created === "string" && Number.isFinite(Date.parse(value.created)) ? value.created : draft.created,
          createdMs: legacyMs ?? draft.createdMs,
          touchedMs: typeof value.touchedMs === "number" && Number.isFinite(value.touchedMs) ? value.touchedMs : draft.touchedMs,
          finished: true, legacyKey: key});
        imported.add(key);
      } catch {failed = true;}
    }
    if (failed) throw new DraftPersistenceError();
  }
  legacyPendingCount(): number {
    let count = 0;
    try {
      let imported: Set<string> | undefined;
      for (let i = 0; i < this.storage.length; i++) {
        const key = this.storage.key(i);
        if (!key?.startsWith("journal.note.")) continue;
        imported ??= new Set(this.list().flatMap(draft => draft.legacyKey ? [draft.legacyKey] : []));
        if (imported.has(key)) continue;
        let data: unknown;
        try {data = JSON.parse(this.storage.getItem(key) ?? "null");} catch {continue;}
        if (object(data) && typeof data.body === "string" && data.body.trim() && data.savedBody !== data.body) count++;
      }
    } catch { /* Preserve original legacy storage, including malformed entries. */ }
    return count;
  }
}
const pad = (n: number) => String(n).padStart(2, "0");
export function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}
/** A recognisable local date-time name (`2026-10-12 18.57 efe038.md`). The
 * short suffix comes from the draft's random identity, so pages started in the
 * same minute get distinct paths up front and creation never retries a sibling. */
export function notePath(date: Date, folder: string, draftId?: string): string {
  if (draftId !== undefined && !uuid(draftId)) throw new Error("The original local note identity is missing.");
  const root = folder.trim().replace(/^\/+|\/+$/g, "");
  if (root.split("/").some(part => part === "." || part === "..") || /[\u0000-\u001f\u007f\\]/.test(root)) throw new Error("Choose a folder within this collection.");
  return `${root ? root + "/" : ""}${date.getFullYear()}/${pad(date.getMonth() + 1)}/${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}.${pad(date.getMinutes())}${draftId ? ` ${draftId.slice(0, 6).toLowerCase()}` : ""}.md`;
}
