// One long-lived session owns the in-memory indexes and the writer lock.
// A replacement must reload all indexes before it can accept requests.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { Client } from "pg";
import { storage, type Storage } from "./storage.ts";

const header = "getmatch-state-v1";
const digest = (name: string) => createHash("sha256").update(name).digest("hex");
type Row = { id: string; sealed: Buffer };
type Document = { name: string; text: string };

export function stateKey(encoded: string | undefined): Buffer {
  if (!encoded || !/^[0-9a-f]{64}$/i.test(encoded)) throw new Error("expected 32-byte STATE_KEY_HEX");
  return Buffer.from(encoded, "hex");
}

export class StateOpenError extends Error {}

export class PgState implements Storage {
  readonly backend = "postgres";
  private readonly client: Client;
  private readonly key: Buffer;
  private onLost?: () => void;
  private closed = false;
  private pending: Promise<void> = Promise.resolve();

  // Use one session even when an HTTP request overlaps the feed poller.
  // An ambiguous commit is fatal: memory must be rebuilt from durable state.
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      if (this.closed) throw new Error("state session closed");
      try {
        return await operation();
      } catch {
        this.lost();
        throw new Error("state query failed");
      }
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  private query(sql: string, values: unknown[]) {
    return this.run(() => this.client.query<Row>(sql, values));
  }

  private constructor(url: string, key: Buffer) {
    const target = new URL(url);
    if (!["postgres:", "postgresql:"].includes(target.protocol)) throw new Error("expected PostgreSQL");
    // URLSearchParams.get uses the first occurrence, pg uses the last.
    if (new Set(target.searchParams.keys()).size !== target.searchParams.size) throw new Error("duplicate database option");
    const host = target.searchParams.get("host") ?? target.hostname;
    if (!host.startsWith("/") && target.searchParams.get("sslmode") !== "verify-full") {
      throw new Error("require verified TLS for remote PostgreSQL");
    }
    this.key = key;
    this.client = new Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 10000, query_timeout: 15000 });
    this.client.on("error", () => this.lost());
    this.client.on("end", () => this.lost());
  }

  private lost(): void {
    if (this.closed) return;
    this.closed = true;
    this.onLost?.();
  }

  static async open(url: string, key: Buffer, onLost: () => void, initial?: Map<string, string>): Promise<PgState> {
    if (!url || key.length !== 32) throw new Error("invalid state configuration");
    let db: PgState;
    try {
      db = new PgState(url, key);
    } catch {
      throw new Error("invalid state database configuration");
    }
    const c = db.client;
    let stage = "connect";
    try {
      await c.connect();
      stage = "lock";
      const lock = await c.query("SELECT pg_try_advisory_lock(21471, 1) AS held");
      if (lock.rows[0]?.held !== true) throw new Error("state in use");
      stage = "schema";
      if (initial) {
        // No IF NOT EXISTS: an import into any existing store must fail.
        await c.query("BEGIN");
        await c.query("CREATE TABLE public.getmatch_state_v1 (id text PRIMARY KEY, sealed bytea NOT NULL)");
        stage = "import";
        await db.write(header, header);
        for (const [name, text] of initial) {
          if (name === header) throw new Error("reserved name");
          await db.write(name, text);
        }
        const restored = await db.snapshot();
        if (restored.size !== initial.size || [...initial].some(([k, v]) => restored.get(k) !== v)) throw new Error("import mismatch");
        await c.query("COMMIT");
      }
      stage = "schema";
      const { rows } = await db.query("SELECT id, sealed FROM public.getmatch_state_v1 WHERE id=$1", [digest(header)]);
      if (!rows[0]) throw new Error("missing state header");
      stage = "key or integrity";
      if (db.decode(rows[0]).text !== header) throw new Error("invalid header");
      stage = "connect";
      if (db.closed) throw new Error("session ended");
      db.onLost = onLost;
      return db;
    } catch {
      await db.close();
      throw new StateOpenError("cannot open state: " + stage);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.pending;
    await this.client.end();
  }

  private seal(name: string, text: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = cipher.update(JSON.stringify({ name, text }), "utf8");
    return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]);
  }

  private decode(row: Row): Document {
    const s = row.sealed;
    const cipher = createDecipheriv("aes-256-gcm", this.key, s.subarray(0, 12));
    cipher.setAuthTag(s.subarray(-16));
    const plain = Buffer.concat([cipher.update(s.subarray(12, -16)), cipher.final()]);
    const doc: Document = JSON.parse(plain.toString("utf8"));
    if (typeof doc.name !== "string" || typeof doc.text !== "string" || digest(doc.name) !== row.id) throw new Error("invalid state");
    return doc;
  }

  async read(name: string): Promise<string | null> {
    const { rows } = await this.query("SELECT id, sealed FROM public.getmatch_state_v1 WHERE id=$1", [digest(name)]);
    return rows[0] ? this.decode(rows[0]).text : null;
  }

  async write(name: string, text: string): Promise<void> {
    await this.query(
      "INSERT INTO public.getmatch_state_v1 VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET sealed=excluded.sealed",
      [digest(name), this.seal(name, text)],
    );
  }

  async remove(name: string): Promise<void> {
    await this.query("DELETE FROM public.getmatch_state_v1 WHERE id=$1", [digest(name)]);
  }

  async retire(id: string, marker: string): Promise<void> {
    const name = "shares/" + id + ".deleted";
    const source = digest("shares/" + id + ".json");
    const { rows } = await this.query("SELECT id, sealed FROM public.getmatch_state_v1 WHERE id=$1", [source]);
    const row = rows[0];
    if (!row) throw new Error("missing share");
    const share = JSON.parse(this.decode(row).text);
    const owner = JSON.parse(marker);
    if (share.id !== id || share.authorSub !== owner.authorSub || share.createdAt !== owner.createdAt) {
      throw new Error("share identity changed");
    }
    const result = await this.query(
      "UPDATE public.getmatch_state_v1 SET id=$1, sealed=$2 WHERE id=$3 AND sealed=$4",
      [digest(name), this.seal(name, marker), source, row.sealed],
    );
    if (result.rowCount !== 1) throw new Error("missing share");
  }

  // Startup and offline export only. Bound each result batch even at the share cap.
  private async *documents(): AsyncGenerator<Document> {
    let cursor: string | null = null;
    for (;;) {
      const { rows } = await this.query(
        "SELECT id, sealed FROM public.getmatch_state_v1 WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT 64", [cursor],
      );
      for (const row of rows) {
        const doc = this.decode(row);
        yield doc;
        cursor = row.id;
      }
      if (rows.length < 64) break;
    }
  }

  async snapshot(): Promise<Map<string, string>> {
    const records = new Map<string, string>();
    for await (const doc of this.documents()) records.set(doc.name, doc.text);
    if (records.get(header) !== header) throw new Error("missing state header");
    records.delete(header);
    return records;
  }

  async *listShares() {
    for await (const doc of this.documents()) {
      if (doc.name.startsWith("shares/")) yield { name: doc.name.slice(7), text: doc.text };
    }
  }
}

export async function runtimeState(dir: string | null, env: NodeJS.ProcessEnv) {
  const mode = env.STATE_BACKEND ?? "file";
  if (mode === "file") {
    if (env.STATE_KEY_HEX !== undefined) throw new Error("state key requires explicit postgres backend");
    if (!dir) return null;
    try {
      const root = await realpath(dir);
      const initial = await stat(root, { bigint: true });
      if (initial.isDirectory()) return storage(root, initial);
    } catch {
      // Keep the configured path out of logs.
    }
    throw new Error("STATE_DIR must be an existing directory");
  }
  if (mode !== "postgres" || dir) throw new Error("expected file or postgres without STATE_DIR");
  return PgState.open(env.DATABASE_URL ?? "", stateKey(env.STATE_KEY_HEX), () => {
    console.error("PostgreSQL state session lost, restarting to reload durable state");
    process.exit(1);
  });
}
