const express = require("express");
const path = require("path");
const fs = require("fs");
const cron = require("node-cron");
require("dotenv").config();

const { db, POSTED_AT, getJobById, getStats, updateJobStatus, logScrape } = require("./database");
const { scrapeRemoteOK } = require("./scrapers/remoteok");
const { scrapeLinkedIn } = require("./scrapers/linkedin");
const { scrapeKariyer } = require("./scrapers/kariyer");
const { scrapeArbeitnow } = require("./scrapers/arbeitnow");
const { scrapeRemotive } = require("./scrapers/remotive");
const { scrapeJobicy } = require("./scrapers/jobicy");
const { scrapeWWR } = require("./scrapers/weworkremotely");
const { scrapeHNHiring } = require("./scrapers/hnhiring");
const { scrapeBoards } = require("./scrapers/boards");
const { scrapeWorkable } = require("./scrapers/workable");
const { scrapeIndeed } = require("./scrapers/indeed");
const { scrapeHimalayas } = require("./scrapers/himalayas");
const { scrapeWorkingNomads } = require("./scrapers/workingnomads");
const outreach = require("./outreach");

// Rotate server.log if it's grown past 5 MB
try {
  const logPath = path.join(__dirname, "server.log");
  if (fs.existsSync(logPath) && fs.statSync(logPath).size > 5 * 1024 * 1024) {
    fs.renameSync(logPath, logPath + ".1");
  }
} catch (e) { /* ignore rotation failures */ }

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/api/outreach", outreach.router);
app.use("/api/skills", require("./skills").router);

// Serve CV for download
app.get("/api/cv", (req, res) => {
  const cv = ["cv.pdf", "cv-en.pdf", "cv-tr.pdf"].map((f) => path.join(__dirname, f)).find((f) => fs.existsSync(f));
  if (!cv) return res.status(404).send("No CV found — put cv.pdf (or cv-en.pdf / cv-tr.pdf) in the JobHunter folder.");
  res.sendFile(cv);
});

// ─── API Routes ───────────────────────────────────────────────────────────────

const LOCATION_PATTERNS = {
  ireland: ["%ireland%", "%dublin%", "%cork%", "%galway%", "%sligo%", "%limerick%", "%waterford%"],
  turkey: [
    "%turkey%", "%türkiye%", "%istanbul%", "%i̇stanbul%", "%ankara%", "%izmir%",
    "%bursa%", "%antalya%", "%kocaeli%", "%gebze%", "%adana%", "%eskişehir%", "%konya%"
  ],
  uk: ["uk", "%, uk%", "% uk", "uk %", "%london%", "%united kingdom%", "%england%", "%manchester%", "%edinburgh%", "%scotland%", "%wales%"],
  europe: [
    "%germany%", "%berlin%", "%netherlands%", "%amsterdam%", "%france%", "%paris%",
    "%spain%", "%portugal%", "%sweden%", "%europe%"
  ],
  canada: ["%canada%", "%toronto%", "%vancouver%", "%montreal%", "%ontario%"],
  singapore: ["%singapore%"],
  gulf: ["%united arab emirates%", "%dubai%", "%abu dhabi%", "%qatar%", "%doha%", "%saudi%", "%riyadh%"],
  anz: ["%australia%", "%sydney%", "%melbourne%", "%new zealand%", "%auckland%"],
};

const TIME_MAP = {
  "24h": "-1 day",
  "week": "-7 days",
  "2weeks": "-14 days",
  "month": "-1 month",
  "3months": "-3 months",
};

function buildJobFilters({ status, source, search, priority, location, time }) {
  const where = [];
  const params = [];

  if (status === "favorites") {
    // Every starred job, whatever its status — applied ones included.
    where.push("favorite = 1");
  } else if (status === "filtered") {
    // Jobs the scorer's rules removed — for checking a rule isn't too strict.
    where.push("status = 'new' AND filter_reason IS NOT NULL AND is_expired = 0");
  } else if (status && status !== "all") {
    where.push("status = ?");
    params.push(status);
  } else {
    where.push("status != 'hidden'");
  }

  // Rules (US-only, senior…) and expiry only prune the "new" feed — anything
  // you saved, applied to or hid yourself always stays visible.
  if (!status || status === "new" || status === "all") where.push("filter_reason IS NULL AND is_expired = 0");

  if (source && source !== "all") {
    where.push("source = ?");
    params.push(source);
  }

  if (location && location !== "all") {
    if (location === "remote") {
      where.push("is_remote = 1");
    } else if (LOCATION_PATTERNS[location]) {
      const patterns = LOCATION_PATTERNS[location];
      where.push("(" + patterns.map(() => "LOWER(location) LIKE ?").join(" OR ") + ")");
      params.push(...patterns);
    }
  }

  if (priority === "S") where.push("score >= 80");
  else if (priority === "A") where.push("score >= 60 AND score < 80");
  else if (priority === "B") where.push("score < 60");

  // Filter on when the job was POSTED, not when we happened to scrape it.
  if (time && time !== "all" && TIME_MAP[time]) {
    where.push(`julianday(${POSTED_AT}) > julianday('now', ?)`);
    params.push(TIME_MAP[time]);
  }

  if (search) {
    where.push("(title LIKE ? OR company LIKE ? OR description LIKE ? OR tags LIKE ? OR location LIKE ?)");
    const q = `%${search}%`;
    params.push(q, q, q, q, q);
  }

  return { whereClause: where.length ? "WHERE " + where.join(" AND ") : "", params };
}

// Get all jobs with filters
app.get("/api/jobs", (req, res) => {
  const { sort, limit, offset } = req.query;
  const { whereClause, params } = buildJobFilters(req.query);

  let orderBy = `ORDER BY score DESC, julianday(${POSTED_AT}) DESC`;
  if (sort === "date") orderBy = `ORDER BY julianday(${POSTED_AT}) DESC`;
  else if (sort === "company") orderBy = "ORDER BY company ASC";
  else if (sort === "applied") orderBy = "ORDER BY applied_at DESC";

  const lim = Math.min(Math.max(parseInt(limit) || 50, 1), 500);
  const off = Math.max(parseInt(offset) || 0, 0);

  const jobs = db.prepare(`SELECT * FROM jobs ${whereClause} ${orderBy} LIMIT ? OFFSET ?`)
    .all(...params, lim, off);

  const total = db.prepare(`SELECT COUNT(*) as count FROM jobs ${whereClause}`).get(...params);

  res.json({ jobs, total: total.count });
});

// Get stats
app.get("/api/stats", (req, res) => {
  const stats = getStats.get();
  const sources = db.prepare(
    "SELECT source, COUNT(*) as count FROM jobs GROUP BY source"
  ).all();
  const recentScrapes = db.prepare(
    "SELECT * FROM scrape_log ORDER BY scraped_at DESC LIMIT 10"
  ).all();

  res.json({ stats, sources, recentScrapes });
});

// Market pulse: ads POSTED in the last 7 / 30 days against the 7 / 30 days
// before, plus a bar per week (8) and per 30 days (12 — the yearly lap).
// A period from before the app started collecting reads 0, not a guess:
// only ads still online at that point were ever seen.
app.get("/api/market", (req, res) => {
  const rows = db.prepare(`
    SELECT CAST(julianday('now') - julianday(${POSTED_AT}) AS INTEGER) age, COUNT(*) n FROM jobs
    WHERE julianday(${POSTED_AT}) > julianday('now', '-360 days') AND julianday(${POSTED_AT}) <= julianday('now')
    GROUP BY age
  `).all();
  const tracked = Math.floor(db.prepare("SELECT julianday('now') - julianday(MIN(scraped_at)) d FROM jobs").get().d || 0);
  // Total for the `i`-th period back (0 = current), each `days` long.
  const period = (i, days) => (i > 0 && tracked < (i + 1) * days ? 0
    : rows.reduce((t, r) => t + (r.age >= i * days && r.age < (i + 1) * days ? r.n : 0), 0));
  const series = (count, days) => Array.from({ length: count }, (_, k) => period(count - 1 - k, days)); // oldest → newest
  res.json({ week: series(8, 7), month: series(12, 30), trackedDays: tracked });
});

// Update job status
app.put("/api/jobs/:id/status", (req, res) => {
  const { status } = req.body;
  const validStatuses = ["new", "applied", "interview", "rejected", "saved", "hidden"];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: "Invalid status" });
  }
  updateJobStatus.run({ id: req.params.id, status });
  res.json({ success: true });
});

// Star / unstar a job
app.put("/api/jobs/:id/favorite", (req, res) => {
  db.prepare("UPDATE jobs SET favorite = ? WHERE id = ?").run(req.body.favorite ? 1 : 0, req.params.id);
  res.json({ success: true });
});

// Get single job
app.get("/api/jobs/:id", (req, res) => {
  const job = getJobById.get({ id: req.params.id });
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json(job);
});

// Manual scrape trigger
app.post("/api/scrape", async (req, res) => {
  if (isScraping) {
    askedByUser = true;
    return res.status(409).json({ error: "A scrape run is already in progress" });
  }
  const { source } = req.body || {};
  res.json({ message: `Scraping ${source || "all"} started...` });

  runAllScrapers({ onlySource: source, force: true }).catch((err) => {
    console.error(`Scrape error: ${err.message}`);
  });
});

// percent is time-weighted, so it moves steadily instead of jumping to 90% and stalling.
app.get("/api/scrape/status", (req, res) => {
  const total = [...scan.values()].reduce((t, x) => t + x.seconds, 0);
  const done = [...scan.values()].reduce((t, x) => t + x.seconds * x.part, 0);
  res.json({
    running: isScraping,
    manual: isScraping && askedByUser,
    percent: isScraping && total ? Math.min(99, Math.floor((done / total) * 100)) : isScraping ? 0 : 100,
    current: [...scan].filter(([, x]) => x.part < 1).map(([name]) => name),
    startedAt: isScraping ? scanStartedAt : null,
    last: JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'last_scan'").get()?.value || "null"),
  });
});

// ─── Scraper Scheduler ────────────────────────────────────────────────────────
let isScraping = false;
let scanStartedAt = null;      // ISO time the running scan began (shown in the header)
// True when the running scan was asked for with the button, so a reloaded page shows it again.
let askedByUser = false;
// Progress of the current run: name → { seconds: typical duration, part: 0..1 done }.
const scan = new Map();
const TYPICAL_SECONDS = {
  linkedin: 800, boards: 95, kariyer: 240, indeed: 400, himalayas: 30, hnhiring: 25, workable: 18, jobicy: 8,
};

const MIN = 60 * 1000;
// Each entry: [name, fn, tier, everyHours, timeoutMinutes]
// tier "fast"    — each against its own site; safe to run together.
//                  (LinkedIn has its own Chrome and is one runner, so it never races itself.)
// tier "browser" — opens a real Chrome; one at a time.
// everyHours     — how often the scheduled run includes it. Company boards and
//                  the monthly HN thread barely change within an hour.
const RUNNERS = [
  ["remoteok",       scrapeRemoteOK,      "fast", 1, 5],
  ["arbeitnow",      scrapeArbeitnow,     "fast", 1, 5],
  ["remotive",       scrapeRemotive,      "fast", 1, 5],
  ["jobicy",         scrapeJobicy,        "fast", 1, 5],
  ["weworkremotely", scrapeWWR,           "fast", 1, 5],
  ["workingnomads",  scrapeWorkingNomads, "fast", 1, 5],
  ["himalayas",      scrapeHimalayas,     "fast", 2, 10],
  ["workable",       scrapeWorkable,      "fast", 2, 10],
  ["hnhiring",       scrapeHNHiring,      "fast", 6, 10],
  ["boards",         scrapeBoards,        "fast", 6, 15],
  ["linkedin",       scrapeLinkedIn,      "fast", 1, 50],  // Patchright, own Chrome
  ["kariyer",        scrapeKariyer,       "browser", 3, 10], // Patchright, PerimeterX scores the IP: go easy
  ["indeed",         scrapeIndeed,        "browser", 3, 15],
];
// When each source last ran, read from scrape_log — so opening the app after a
// break scans everything, but a restart ten minutes later scans nothing.
const lastRunAt = db.prepare("SELECT MAX(scraped_at) t FROM scrape_log WHERE source = ?");
const hoursSince = (name) => {
  const t = lastRunAt.get(name).t;
  return t ? (Date.now() - new Date(t.replace(" ", "T") + "Z")) / (60 * MIN) : Infinity;
};

// A scraper that hangs must not hold the "scrape in progress" lock forever.
// shortcut: the timed-out scraper isn't cancelled, only abandoned; add an AbortSignal if one ever piles up.
function withTimeout(promise, minutes, name) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${minutes} min`)), minutes * MIN); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runAllScrapers({ onlySource, force = false } = {}) {
  if (isScraping) return;
  const startTime = Date.now();
  const selected = RUNNERS.filter(([name, , , everyHours]) =>
    onlySource ? name === onlySource
      : force || hoursSince(name) > everyHours - 0.1);
  if (selected.length === 0) return; // nothing due yet
  isScraping = true;
  askedByUser = force;
  scanStartedAt = new Date().toISOString();

  const lastId = db.prepare("SELECT COALESCE(MAX(id), 0) id FROM jobs").get().id;
  const errors = [];

  try {
    console.log(`\n=== Running scrapers: ${selected.map(([name]) => name).join(", ")} ===`);

    scan.clear();
    for (const [name] of selected) scan.set(name, { seconds: TYPICAL_SECONDS[name] || 4, part: 0 });
    const run = async ([name, fn, , , timeoutMinutes]) => {
      // Only LinkedIn reports partial progress; the rest are short enough to count when done.
      try { await withTimeout(fn((part) => { scan.get(name).part = part; }), timeoutMinutes, name); }
      catch (e) {
        console.error(`${name} scraper failed:`, e.message);
        errors.push(`${name}: ${e.message}`);
        // Recorded so a source that keeps failing waits for its next slot like any other.
        logScrape.run({ source: name, jobs_found: 0, new_jobs: 0, errors: e.message, duration_ms: Date.now() - startTime });
      }
      scan.get(name).part = 1;
    };

    // The browser lane (Kariyer → Indeed) runs alongside LinkedIn and the rest.
    await Promise.all([
      ...selected.filter(([, , tier]) => tier === "fast").map(run),
      (async () => { for (const runner of selected.filter(([, , tier]) => tier === "browser")) await run(runner); })(),
    ]);

    // Expire anything posted more than 30 days ago, from every source.
    try {
      const result = db.prepare(`
        UPDATE jobs SET is_expired = 1
        WHERE is_expired = 0 AND julianday('now') - julianday(${POSTED_AT}) > 30
      `).run();
      if (result.changes > 0) console.log(`Marked ${result.changes} stale jobs as expired.`);
    } catch (e) { /* non-fatal */ }

    const newJobs = db.prepare("SELECT COUNT(*) n FROM jobs WHERE id > ? AND filter_reason IS NULL").get(lastId).n;
    const duration = Date.now() - startTime;
    console.log(`=== Scraping complete. ${newJobs} new jobs in ${Math.round(duration / 1000)}s ===\n`);

    try {
      logScrape.run({
        source: onlySource || "all",
        jobs_found: getStats.get().total,
        new_jobs: newJobs,
        errors: errors.length ? errors.join("; ") : null,
        duration_ms: duration,
      });
    } catch (e) { /* log table is best-effort */ }
  } finally {
    isScraping = false;
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_scan', ?)")
      .run(JSON.stringify({ started: scanStartedAt, finished: new Date().toISOString() }));
  }
}

// ─── Start ────────────────────────────────────────────────────────────────────
let httpServer;
let cronJob;
let stopOutreach;

async function start() {
  httpServer = app.listen(PORT, () => {
    console.log(`\n  Job Hunter Dashboard: http://localhost:${PORT}\n`);
  });

  stopOutreach = outreach.startOutreach();

  // Checked every 10 minutes; each source runs when its own interval (RUNNERS)
  // is up, so a 2-hour sitting gets a full scan at start and fresh ones after.
  cronJob = cron.schedule("*/10 * * * *", () => {
    runAllScrapers().catch((err) => console.error("Scheduled scrape failed:", err.message));
  });
  console.log("Running initial scrape of every source...");
  await runAllScrapers();
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal}, shutting down...`);

  if (cronJob) { try { cronJob.stop(); } catch (e) {} }
  if (stopOutreach) { try { stopOutreach(); } catch (e) {} }
  if (httpServer) { await new Promise((r) => httpServer.close(() => r())); }
  try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch (e) {}
  try { db.close(); } catch (e) {}

  console.log("Shutdown complete.");
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

start().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
