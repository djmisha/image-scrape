#!/usr/bin/env node
// Drip-sync EDM Train artist images into Cloudflare R2 (artists/{edmtrain_id}.webp, originals byte-for-byte).
// One request at a time, checkpointed, resumable. See README for run commands.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { S3Client, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(DIR, "state");
const QUEUE_FILE = path.join(STATE_DIR, "queue.json");
const PROGRESS_FILE = path.join(STATE_DIR, "progress.jsonl");

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error("Missing env " + name);
  return v;
};
const SUPABASE_URL = env("SUPABASE_URL", "https://xdzbnhfihzfzixeknllj.supabase.co");
const SUPABASE_ANON_KEY = env("SUPABASE_ANON_KEY");
const BUCKET = env("R2_BUCKET", "grooverooster-images");
const PREFIX = env("R2_PREFIX", "artists");
const CDN = "https://d2po6uops3e7id.cloudfront.net/img/artist";
const CANARY_ID = 2910;
const MIN_DELAY_MS = 1000;
const JITTER_MS = 1000;
const MAX_ATTEMPTS = 6;
const STOP_AT = process.env.STOP_AT;
const argv = process.argv.slice(2);
const args = new Set(argv);
const limitIdx = argv.findIndex((a) => a === "--limit" || a.startsWith("--limit="));
const LIMIT = limitIdx === -1
  ? Infinity
  : Number(argv[limitIdx].includes("=") ? argv[limitIdx].split("=")[1] : argv[limitIdx + 1]);
if (!(LIMIT > 0)) throw new Error("--limit must be a positive number");

let s3;
const getS3 = () => {
  s3 ??= new S3Client({
    region: "auto",
    endpoint: "https://" + env("R2_ACCOUNT_ID") + ".r2.cloudflarestorage.com",
    credentials: {
      accessKeyId: env("R2_ACCESS_KEY_ID"),
      secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
    },
  });
  return s3;
};

let stopping = false;
const log = (level, event, data = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }));
const sleep = async (ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopping && !pastStopAt()) {
    await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
  }
};
const backoffMs = (attempt) =>
  Math.min(30_000 * 2 ** attempt, 15 * 60_000) + Math.floor(Math.random() * 5_000);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) process.exit(130);
    stopping = true;
    log("warn", "stop_requested", { signal: sig });
  });
}
process.on("unhandledRejection", (e) => {
  log("error", "unhandled_rejection", { error: String(e) });
  process.exit(1);
});

async function pagedGet(pathAndQuery) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(SUPABASE_URL + "/rest/v1/" + pathAndQuery, {
          headers: { apikey: SUPABASE_ANON_KEY, Range: from + "-" + (from + 999) },
          signal: AbortSignal.timeout(30_000),
        });
        if (res.ok) break;
        throw new Error("HTTP " + res.status + " " + (await res.text()).slice(0, 200));
      } catch (e) {
        if (attempt >= MAX_ATTEMPTS - 1) throw e;
        log("warn", "supabase_retry", { attempt, error: String(e) });
        await sleep(backoffMs(attempt));
      }
    }
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

async function buildQueue() {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  const edmId = (ext) => Number(String(ext).split(":")[1]);
  const upcomingRows = await pagedGet(
    "prtnr_event_artists?select=prtnr_artists!inner(external_id),prtnr_events!inner(date)" +
      "&prtnr_events.date=gte." + today + "&prtnr_artists.external_id=like.edmtrain:*&order=event_id,artist_id"
  );
  const partnerRows = await pagedGet("prtnr_artists?select=external_id&external_id=like.edmtrain:*&order=external_id");
  const legacyRows = await pagedGet("artists?select=edmtrain_id&edmtrain_id=not.is.null&order=edmtrain_id");

  const upcoming = new Set(upcomingRows.map((r) => edmId(r.prtnr_artists.external_id)));
  const all = new Set([
    ...partnerRows.map((r) => edmId(r.external_id)),
    ...legacyRows.map((r) => Number(r.edmtrain_id)),
    ...upcoming,
  ]);
  const valid = (id) => Number.isInteger(id) && id > 0;
  const first = [...upcoming].filter(valid).sort((a, b) => a - b);
  const rest = [...all].filter((id) => valid(id) && !upcoming.has(id)).sort((a, b) => a - b);
  const queue = { builtAt: new Date().toISOString(), upcoming: first.length, ids: [...first, ...rest] };
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue));
  log("info", "queue_built", { upcoming: first.length, rest: rest.length, total: queue.ids.length });
  return queue;
}

function loadProgress() {
  const done = new Map();
  if (!fs.existsSync(PROGRESS_FILE)) return done;
  for (const line of fs.readFileSync(PROGRESS_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      done.set(r.id, r.status);
    } catch {
      // A hard kill can leave a torn final line.
    }
  }
  return done;
}

const record = (id, status, extra = {}) =>
  fs.appendFileSync(PROGRESS_FILE, JSON.stringify({ id, status, ts: new Date().toISOString(), ...extra }) + "\n");

async function existsInR2(key) {
  try {
    await getS3().send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch (e) {
    if (e?.$metadata?.httpStatusCode === 404 || e?.name === "NotFound") return false;
    throw e;
  }
}

async function putWithRetry(key, body, contentType) {
  for (let attempt = 0; ; attempt++) {
    try {
      await getS3().send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: key,
          Body: body,
          ContentType: contentType,
          CacheControl: "public, max-age=604800",
        })
      );
      return true;
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS - 1) throw e;
      log("warn", "r2_put_retry", { key, attempt, error: String(e) });
      await sleep(backoffMs(attempt));
      if (stopping || pastStopAt()) return false;
    }
  }
}

async function classify(res) {
  if (res.status === 200 && (res.headers.get("content-type") || "").startsWith("image/")) return "ok";
  const body = await res.text();
  if (res.status === 404) return "missing";
  if (res.status === 403) {
    if ((res.headers.get("content-type") || "").includes("xml") && body.includes("<Code>AccessDenied</Code>")) {
      return "missing";
    }
    return "retry";
  }
  if (res.status === 429) return "throttled";
  return "retry";
}

async function fetchImage(id) {
  return fetch(CDN + "/" + id + "-large.webp", {
    headers: { "User-Agent": "GrooveRoosterImageSync/1.0 (+https://www.grooverooster.com)" },
    signal: AbortSignal.timeout(20_000),
  });
}

let consecutive429 = 0;
let consecutiveMissing = 0;

async function processArtist(id) {
  const key = PREFIX + "/" + id + ".webp";
  if (!args.has("--refresh") && (await existsInR2(key))) return { status: "exists", paced: false };

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetchImage(id);
    } catch (e) {
      consecutive429 = 0;
      log("warn", "network_error", { id, attempt, error: String(e) });
      if (attempt < MAX_ATTEMPTS - 1) await sleep(backoffMs(attempt));
      if (stopping || pastStopAt()) return { status: "interrupted", paced: false };
      continue;
    }
    const kind = await classify(res);
    if (kind === "ok") {
      consecutive429 = 0;
      consecutiveMissing = 0;
      const input = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get("content-type");
      if (!(await putWithRetry(key, input, contentType))) {
        return { status: "interrupted", paced: false };
      }
      return { status: "ok", paced: true, bytes: input.length };
    }
    if (kind === "missing") {
      consecutive429 = 0;
      consecutiveMissing++;
      return { status: "missing", paced: true, http: res.status };
    }
    if (kind === "throttled") {
      consecutive429++;
      const wait = consecutive429 >= 3 ? 30 * 60_000 : backoffMs(attempt);
      log("warn", "throttled", { id, attempt, consecutive429, waitMs: wait });
      await sleep(wait);
      if (stopping || pastStopAt()) return { status: "interrupted", paced: false };
      continue;
    }
    consecutive429 = 0;
    log("warn", "retryable_status", { id, attempt, http: res.status });
    if (attempt < MAX_ATTEMPTS - 1) await sleep(backoffMs(attempt));
    if (stopping || pastStopAt()) return { status: "interrupted", paced: false };
  }
  return { status: "failed", paced: true };
}

async function canaryOk() {
  try {
    const res = await fetchImage(CANARY_ID);
    await res.arrayBuffer();
    return res.status === 200;
  } catch {
    return false;
  }
}

function pastStopAt() {
  if (!STOP_AT) return false;
  const now = ptMinutes();
  const stop = toMin(STOP_AT);
  if (!START_AT) return now >= stop && now < 12 * 60;
  const start = toMin(START_AT);
  const inWindow = start <= stop ? now >= start && now < stop : now >= start || now < stop;
  return !inWindow;
}

const START_AT = process.env.START_AT;
const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
function ptMinutes() {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  return Number(p.find((x) => x.type === "hour").value) * 60
    + Number(p.find((x) => x.type === "minute").value);
}

async function main() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const queue = !args.has("--replan") && fs.existsSync(QUEUE_FILE)
    ? JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"))
    : await buildQueue();
  if (args.has("--plan-only")) return;

  const progress = loadProgress();
  const retryFailed = args.has("--retry-failed");
  const todo = queue.ids.filter((id) => {
    const s = progress.get(id);
    return !s || (retryFailed && s === "failed");
  });
  const counts = {};
  for (const s of progress.values()) counts[s] = (counts[s] || 0) + 1;
  log("info", "start", { total: queue.ids.length, remaining: todo.length, ...counts });

  let uploaded = 0;
  for (let i = 0; i < todo.length; i++) {
    if (stopping) break;
    if (pastStopAt()) {
      log("info", "stop_at_reached", { stopAt: STOP_AT });
      break;
    }
    if (consecutiveMissing >= 100 || (i > 0 && i % 500 === 0)) {
      while (!(await canaryOk()) && !stopping && !pastStopAt()) {
        log("warn", "canary_failed_pausing", { minutes: 60 });
        await sleep(60 * 60_000);
      }
      if (stopping || pastStopAt()) break;
      await sleep(MIN_DELAY_MS + Math.floor(Math.random() * JITTER_MS));
      if (stopping || pastStopAt()) break;
      consecutiveMissing = 0;
    }
    const id = todo[i];
    const t0 = Date.now();
    const r = await processArtist(id);
    if (r.status === "interrupted") break;
    record(id, r.status, { http: r.http, bytes: r.bytes });
    log("info", "artist", { id, ...r, ms: Date.now() - t0, n: i + 1, remaining: todo.length - i - 1 });
    if (r.status === "ok" && ++uploaded >= LIMIT) {
      log("info", "limit_reached", { limit: LIMIT });
      break;
    }
    if (r.paced) await sleep(MIN_DELAY_MS + Math.floor(Math.random() * JITTER_MS));
  }
  log("info", "exit", { stopped: stopping });
}

main().then(
  () => process.exit(0),
  (e) => {
    log("error", "fatal", { error: String(e?.stack || e) });
    process.exit(1);
  }
);
