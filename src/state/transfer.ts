// Offline only. Read the original mount without instantiating ShareStore:
// normal startup garbage-collects old quota markers.
import { mkdir, readdir, writeFile, rename, mkdtemp, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecord, SHARE_ID } from "../a2ui/share-store.ts";
import { parseLayout } from "../a2ui/shared-file.ts";
import { EventsHub } from "../events/hub.ts";
import { parseToken } from "../feed/worker-token.ts";
import { readText, syncDirectory } from "./storage.ts";
import { StateOpenError, PgState, stateKey } from "./postgres.ts";

export function validate(records: Map<string, string>): void {
  for (const [name, text] of records) {
    if (name === "tg-worker-token") {
      if (!parseToken(text)) throw new Error("invalid worker token");
    } else if (name === "shared-layout.json") {
      parseLayout(text);
    } else if (name === "event-subscriptions.json") {
      EventsHub.validateState(text);
    } else {
      const match = /^shares\/([A-Za-z0-9_-]+)\.(json|deleted)$/.exec(name);
      const id = match?.[1];
      if (!id || !SHARE_ID.test(id)) throw new Error("unexpected state entry");
      if (name.endsWith(".json")) {
        if (typeof parseRecord(id, text) === "string") throw new Error("invalid share");
      } else {
        const m = JSON.parse(text);
        if (!m || typeof m.authorSub !== "string" || !m.authorSub || typeof m.createdAt !== "string" ||
            !Number.isFinite(Date.parse(m.createdAt)) || records.has("shares/" + id + ".json")) {
          throw new Error("invalid or ambiguous deletion marker");
        }
      }
    }
  }
}

export async function inventory(dir: string): Promise<Map<string, string>> {
  // The source must remain fenced and mounted read-only. Recheck the
  // identity and change times of every observed entry before accepting it.
  if (!(await lstat(dir)).isDirectory()) throw new Error("expected source directory");
  const source = dir;
  dir = await realpath(source);
  const observed = new Map<string, string>();
  async function inspect(path: string, directory: boolean): Promise<string> {
    const s = await lstat(path, { bigint: true });
    if (directory ? !s.isDirectory() : !s.isFile()) throw new Error("unexpected source entry");
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  }
  async function record(path: string, directory: boolean) {
    observed.set(path, await inspect(path, directory));
  }
  await record(dir, true);
  const records = new Map<string, string>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    await record(join(dir, entry.name), entry.isDirectory());
    if (entry.name === "lost+found" && entry.isDirectory()) {
      if ((await readdir(join(dir, entry.name))).length !== 0) throw new Error("inspect recovered entries before import");
      continue;
    }
    if (entry.name === "shares" && entry.isDirectory()) {
      for (const share of await readdir(join(dir, "shares"), { withFileTypes: true })) {
        if (!share.isFile()) throw new Error("unexpected share entry");
        await record(join(dir, "shares", share.name), false);
        records.set("shares/" + share.name, await readText(join(dir, "shares", share.name)));
      }
    } else {
      if (!entry.isFile()) throw new Error("unexpected entry");
      records.set(entry.name, await readText(join(dir, entry.name)));
    }
  }
  validate(records);
  for (const [path, before] of [...observed].reverse()) {
    const s = await lstat(path, { bigint: true });
    if ([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") !== before) throw new Error("source changed during inventory");
  }
  if (await realpath(source) !== dir) throw new Error("source changed during inventory");
  return records;
}

export async function exportState(db: PgState, parent: string): Promise<string> {
  const records = await db.snapshot();
  validate(records);
  // A new private staging directory. Only publish the ready child after verification.
  parent = await realpath(parent);
  const root = await mkdtemp(join(parent, "getmatch-"));
  const stage = join(root, "partial");
  await mkdir(stage, { mode: 0o700 });
  await mkdir(join(stage, "shares"), { mode: 0o700 });
  for (const [name, text] of records) {
    await writeFile(join(stage, name), text, { flag: "wx", mode: 0o600, flush: true });
  }
  await syncDirectory(join(stage, "shares"));
  await syncDirectory(stage);
  const copy = await inventory(stage);
  if (copy.size !== records.size || [...records].some(([k, v]) => copy.get(k) !== v)) throw new Error("export mismatch");
  const ready = join(root, "ready");
  await rename(stage, ready);
  await syncDirectory(root);
  await syncDirectory(parent);
  return ready;
}

async function main() {
  const [action, dir, ...extra] = process.argv.slice(2);
  if (extra.length || !dir || (action !== "import" && action !== "export")) throw new Error("expected import or export");
  const initial = action === "import" ? await inventory(dir) : undefined;
  if (initial?.size === 0) throw new Error("refuse empty source");
  const db = await PgState.open(process.env.DATABASE_URL ?? "", stateKey(process.env.STATE_KEY_HEX), () => process.exit(1), initial);
  try {
    if (initial) console.log("Verified imported records", initial.size);
    else console.log("Verified export", await exportState(db, dir));
  } finally {
    await db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (error instanceof StateOpenError) console.error(error.message);
    console.error("State transfer failed. Check source inventory, database, writer lock and key. Do not switch storage.");
    process.exitCode = 1;
  });
}
