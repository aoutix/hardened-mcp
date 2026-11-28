import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import {
  SecretMissing,
  SecretStore,
  type FileStamp,
  type SecretEntry,
  type SecretRef,
  type SecretSummary,
  type SecretsFileV1
} from "hmcp-core";

/**
 * A stand-in for workstream A's SecretStore while it is being written in
 * parallel: the same public methods, file-backed, with a lock file and a
 * re-read on every update, which is all the OAuth tests rely on. Two
 * instances on one path behave like two gateway processes sharing the file.
 *
 * Once the real store lands, the tests can use `new SecretStore(path)`.
 */
export class FileSecretStoreDouble extends SecretStore {
  constructor(path: string) {
    super(path);
  }

  private read(): SecretsFileV1 {
    if (!existsSync(this.path)) return { version: 1, secrets: {} };
    return JSON.parse(readFileSync(this.path, "utf8")) as SecretsFileV1;
  }

  private write(file: SecretsFileV1): void {
    const tmp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  private locked<T>(fn: () => T): T {
    const lock = `${this.path}.lock`;
    const deadline = Date.now() + 5000;
    let fd: number;
    for (;;) {
      try {
        fd = openSync(lock, "wx");
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (Date.now() > deadline) throw new Error("lock timeout");
        const spin = Date.now() + 2;
        while (Date.now() < spin) {
          /* spin */
        }
      }
    }
    try {
      return fn();
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
  }

  override list(): SecretSummary[] {
    return Object.entries(this.read().secrets).map(([name, e]) => ({
      name,
      kind: e.kind,
      ...(e.label ? { label: e.label } : {}),
      ...(e.kind === "oauth" ? { status: e.status, server_url: e.server_url, ...(e.tokens?.expires_at ? { expires_at: e.tokens.expires_at } : {}) } : {}),
      updated_at: e.updated_at
    }));
  }

  override get(name: string): SecretEntry | undefined {
    return this.read().secrets[name];
  }

  override resolve(ref: SecretRef): string {
    const e = this.get(ref.secret);
    const value = e?.kind === "value" ? e.value : e?.kind === "oauth" ? e.tokens?.access_token : undefined;
    if (value === undefined) throw new SecretMissing(ref.secret);
    return `${ref.prefix ?? ""}${value}`;
  }

  override set(name: string, entry: SecretEntry): void {
    this.locked(() => {
      const file = this.read();
      file.secrets[name] = entry;
      this.write(file);
    });
  }

  override delete(name: string): boolean {
    return this.locked(() => {
      const file = this.read();
      if (!(name in file.secrets)) return false;
      delete file.secrets[name];
      this.write(file);
      return true;
    });
  }

  override update(name: string, fn: (current: SecretEntry | undefined) => SecretEntry | undefined): SecretEntry | undefined {
    return this.locked(() => {
      const file = this.read();
      const before = file.secrets[name];
      const next = fn(before);
      if (next === before) return before;
      if (next === undefined) delete file.secrets[name];
      else file.secrets[name] = next;
      this.write(file);
      return next;
    });
  }

  override stamp(): FileStamp {
    if (!existsSync(this.path)) return null;
    const s = statSync(this.path);
    return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino };
  }
}
