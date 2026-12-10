const fs = require("fs");
const path = require("path");
const { chromium } = require("patchright");
const { db, ingestJob, logScrape } = require("../database");
const { decodeEntities, stripHTML, sleep } = require("./_http");
const { scoreJob } = require("../scorer");

// LinkedIn's public (logged-out) job pages, loaded in a real off-screen Chrome.
//
// Since ~2026-12-03 LinkedIn answers plain HTTP clients with a JavaScript bot
// check (a 429 page) after 2–3 requests, on any IP. Plain HTTP can't pass it, a
// real browser does without anyone noticing (tested 2026-12-07: plain HTTP died
// on request 3; Patchright paged the guest feed 18/18 at ~6 s a load).
// Same Patchright setup as scrapers/kariyer.js. EVERY LinkedIn request in the
// app goes through this one file, one at a time, ~6 s apart, capped per run.
//
// Each run does:
//   1. CORE — the Türkiye and Ireland queries, as a ring: a run cut short
//      continues where it stopped next time instead of redoing the same ones.
//   2. WIDE — remote + abroad queries, as a ring with what budget is left.
// The guest feed is newest-first, 10 a page; paging stops at the first page
// with nothing new, so a query usually costs one load. Don't use the full
// /jobs/search page: it shows 60 by relevance and can't page — it missed
// "Engineer - R&D" at Beko (#68 of 68 that day for "software engineer").

const KEYWORDS_TR = [
  // Turkish
  "yazılım geliştirici", "yazılım mühendisi", "yazılım uzmanı",
  "yazılım geliştirme uzmanı", "junior yazılım", "yeni mezun yazılım",
  "bilgisayar mühendisi", "programcı", "uygulama geliştirici",
  ".net geliştirici", "c# geliştirici", "backend geliştirici",
  "frontend geliştirici", "full stack geliştirici", "mobil uygulama geliştirici",
  "erp geliştirici", "erp danışmanı", "sap abap",
  // English
  "software engineer", "software developer", "junior software engineer",
  "junior developer", "graduate software engineer", "associate software engineer",
  ".NET developer", "C# developer", "backend developer", "full stack developer",
  "frontend developer", "web developer", "application developer", "programmer",
  "ERP developer", "ERP consultant", "SAP ABAP developer", "Dynamics 365 developer",
  "Python developer", "Java developer", "React developer", "Node.js developer",
];

const KEYWORDS_IE = [
  "software engineer", "software developer", "junior developer", "junior software engineer",
  "graduate software engineer", "associate software engineer", "full stack developer",
  "backend developer", "frontend developer", ".NET developer", "C# developer",
  "Python developer", "React developer", "machine learning engineer", "AI engineer",
  "cyber security analyst",
];

// Shorter list for everywhere else: remote (A tier) and on-site abroad (B tier).
const KEYWORDS_WIDE = [
  "junior software engineer", "software developer", "graduate software engineer",
  ".NET developer", "Python developer", "AI engineer", "full stack developer",
  "cyber security analyst",
];
const ABROAD_LOCATIONS = [
  "Canada", "Singapore", "United Arab Emirates", "Qatar", "Saudi Arabia",
  "Australia", "New Zealand", "Switzerland", "Luxembourg",
];
const REMOTE_LOCATIONS = ["Worldwide", "EMEA", "European Union", "Türkiye", "Ireland", "United Kingdom", "Germany", "Netherlands"];

// f_E=1,2 is LinkedIn's own "Internship + Entry level" filter: every junior ad
// in the country, whatever the title says.
const CORE = [
  { keywords: "yazılım", location: "Türkiye", level: "1,2" },
  { keywords: "software", location: "Türkiye", level: "1,2" },
  { keywords: "developer", location: "Türkiye", level: "1,2" },
  { keywords: "software", location: "Ireland", level: "1,2" },
  { keywords: "developer", location: "Ireland", level: "1,2" },
  // Generic titles the keyword lists miss ("Engineer - R&D" at Beko); the scorer
  // drops the non-software ones. shortcut: dropped cards aren't stored, so these
  // page deeper on a server's first run each day; store dropped ids if it drags.
  { keywords: "engineer", location: "Türkiye" },
  { keywords: "mühendis", location: "Türkiye" },
  { keywords: "R&D", location: "Türkiye" },
  ...KEYWORDS_TR.map((keywords) => ({ keywords, location: "Türkiye" })),
  ...KEYWORDS_IE.map((keywords) => ({ keywords, location: "Ireland" })),
];
const WIDE = [
  ...REMOTE_LOCATIONS.flatMap((location) => KEYWORDS_WIDE.map((keywords) => ({ keywords, location, remote: true }))),
  ...ABROAD_LOCATIONS.flatMap((location) => KEYWORDS_WIDE.map((keywords) => ({ keywords, location }))),
];

const MAX_PAGES = 15;          // 10 cards per page; "yazılım" in Türkiye is ~100 a day
// ~6 s per load: 130 + 40 ≈ 17 min for a full run.
const SEARCH_BUDGET = 130;     // search loads per run (all 61 CORE + some WIDE)
const DETAIL_BUDGET = 40;      // description / still-open loads per run
const GUEST = "https://www.linkedin.com/jobs-guest/jobs/api";
const PROFILE_DIR = path.join(__dirname, "..", "session", "linkedin");

// Where each ring continues — kept in the DB so it survives restarts.
db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
const getCursor = (key) => Number(db.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value) || 0;
const setCursor = (key, n) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, String(n));

const seen = new Set();        // ids already looked at since the server started

// The only way this app talks to LinkedIn: load url in the browser page.
// A 429 there is the bot check, which reloads the page itself once passed, so
// we wait for the page to land back on url. Returns null after 3 loads in a
// row fail (blocked) — the run stops and the next one starts a fresh profile.
let page = null;
let limited = false;
let misses = 0;
let requestsMade = 0;          // this run, for the progress bar
let report = () => {};
async function linkedin(url) {
  if (limited) return null;
  report(Math.min(1, ++requestsMade / (SEARCH_BUDGET + DETAIL_BUDGET)));
  const wanted = url.split("?")[0];
  for (let attempt = 0; attempt < 2; attempt++) {
    await sleep((attempt ? 30000 : 3000) + Math.random() * 2000);
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => null);
    for (let i = 0; i < 4; i++) {
      await sleep(1500);
      const html = await page.content().catch(() => "");
      if (page.url().split("?")[0] === wanted && html && !isBotCheck(html)) {
        misses = 0;
        return { status: res?.status() === 404 ? 404 : 200, body: html };
      }
    }
  }
  if (++misses >= 3) limited = true;
  return { status: 429, body: "" };
}

// Pure: LinkedIn's bot-check page (obfuscated JS that refreshes to the home page).
const isBotCheck = (html) => /http-equiv="refresh" content="\d+;url=https:\/\/www\.linkedin\.com\/?"/.test(html);

const pick = (html, re) => decodeEntities((html.match(re)?.[1] || "").replace(/\s+/g, " ").trim());

// Pure: parse one page of guest-search HTML into job rows.
function parseCards(html) {
  return html.split("<li>").slice(1).map((li) => {
    const id = pick(li, /data-entity-urn="(urn:li:jobPosting:\d+)"/);
    const url = pick(li, /class="base-card__full-link[^"]*"\s+href="([^"?]+)/);
    if (!id || !url) return null;
    return {
      external_id: id,
      source: "linkedin",
      title: pick(li, /base-search-card__title">([\s\S]*?)<\/h3>/) || "Unknown",
      company: pick(li, /base-search-card__subtitle">[\s\S]*?>([\s\S]*?)<\/a>/),
      location: pick(li, /job-search-card__location">([\s\S]*?)<\/span>/),
      salary: null,
      description: "",
      url,
      posted_date: pick(li, /<time[^>]*datetime="([^"]+)"/) || null,
      tags: "",
      job_type: null,
      experience_level: null,
      is_remote: 0,
      is_easy_apply: 0,
      score: 0,
      rating: "+",
      score_breakdown: "",
    };
  }).filter(Boolean);
}

const known = db.prepare("SELECT 1 FROM jobs WHERE source = 'linkedin' AND external_id = ?");

// onProgress(0..1) is called as the run's request budget is used up.
async function scrapeLinkedIn(onProgress = () => {}) {
  report = onProgress;
  requestsMade = 0;
  const start = Date.now();
  let jobsFound = 0, newJobs = 0, requests = 0, wideDone = 0;
  const errors = [];
  limited = false;
  misses = 0;

  // One query, newest first, until a page brings nothing new. false = stop the run.
  const search = async (q) => {
    for (let p = 0; p < MAX_PAGES; p++) {
      if (requests >= SEARCH_BUDGET) return false;
      const params = new URLSearchParams({
        keywords: q.keywords, location: q.location, f_TPR: "r2592000", sortBy: "DD", start: String(p * 10),
      });
      if (q.remote) params.set("f_WT", "2");
      if (q.level) params.set("f_E", q.level);
      const res = await linkedin(`${GUEST}/seeMoreJobPostings/search?${params}`);
      requests++;
      if (!res) { errors.push("blocked by LinkedIn's bot check — stopped early"); return false; }
      if (res.status !== 200) { errors.push(`${q.keywords}@${q.location}: HTTP ${res.status}`); return true; }
      const jobs = parseCards(res.body);
      jobsFound += jobs.length;
      let fresh = 0;
      for (const j of jobs) {
        if (seen.has(j.external_id)) continue;
        seen.add(j.external_id);
        if (known.get(j.external_id)) continue;
        fresh++;
        if (q.remote) { j.is_remote = 1; j.tags = "remote"; }
        if (ingestJob(j)) newJobs++;
      }
      if (fresh === 0) return true; // newest-first: the rest of this query is already known
    }
    return true;
  };

  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel: "chrome",
    viewport: null,
    args: ["--window-position=-2400,0"], // off-screen; headless gets blocked
  });
  page = ctx.pages()[0] || (await ctx.newPage());
  try {
    // A fresh profile's first page is the login wall; this visit gets the cookies.
    await page.goto("https://www.linkedin.com/jobs", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});

    let go = true, coreDone = 0;
    const core0 = getCursor("linkedin_core_cursor");
    for (; go && coreDone < CORE.length; coreDone++) go = await search(CORE[(core0 + coreDone) % CORE.length]);
    if (!go) coreDone--; // the query that stopped the run wasn't done
    setCursor("linkedin_core_cursor", (core0 + coreDone) % CORE.length);
    const wide0 = getCursor("linkedin_cursor");
    for (; go && wideDone < WIDE.length; wideDone++) {
      if (!(await search(WIDE[(wide0 + wideDone) % WIDE.length]))) break;
    }
    setCursor("linkedin_cursor", (wide0 + wideDone) % WIDE.length);

    console.log(`[LinkedIn] ${newJobs} new / ${jobsFound} seen · ${coreDone}/${CORE.length} core + ${wideDone}/${WIDE.length} wide queries, ${requests} loads (${errors.length} errors)`);
    logScrape.run({
      source: "linkedin",
      jobs_found: jobsFound,
      new_jobs: newJobs,
      errors: errors.length ? errors.slice(0, 10).join("; ") : null,
      duration_ms: Date.now() - start,
    });

    await checkPostings().catch((e) => console.error(`[LinkedIn] detail pass failed: ${e.message}`));
  } finally {
    await ctx.close().catch(() => {});
    page = null;
    if (limited) fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  }
  return { jobsFound, newJobs, errors };
}

// Pure: description, seniority and closed flag from a guest jobPosting page.
function parsePosting(html) {
  const desc = stripHTML(html.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/)?.[1] || "");
  const level = pick(html, /description__job-criteria-text[^>]*>([\s\S]*?)</);
  const closed = /closed-job|no longer accepting applications|artık başvuru kabul etmiyor/i.test(html);
  return { description: desc.slice(0, 5000), experience_level: level || null, closed };
}

// Search cards carry no description. For the best jobs: fetch the real text and
// rescore (this is what catches "must be a US citizen" and finds the stack),
// and re-check older ones so closed ads drop out of the feed.
async function checkPostings(limit = DETAIL_BUDGET) {
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT * FROM jobs
      WHERE source = 'linkedin' AND status IN ('new', 'saved') AND filter_reason IS NULL AND is_expired = 0
        AND length(coalesce(description, '')) < 500 AND enrich_tries < 3
      ORDER BY score DESC, scraped_at DESC LIMIT @enrich
    )
    UNION ALL
    SELECT * FROM (
      SELECT * FROM jobs
      WHERE source = 'linkedin' AND status IN ('new', 'saved') AND filter_reason IS NULL AND is_expired = 0
        AND length(coalesce(description, '')) >= 500
        AND julianday('now') - julianday(coalesce(verified_at, scraped_at)) > 3
      ORDER BY score DESC LIMIT @verify
    )
  `).all({ enrich: Math.round(limit * 0.75), verify: Math.round(limit * 0.25) });

  const tried = db.prepare("UPDATE jobs SET enrich_tries = enrich_tries + 1, verified_at = datetime('now') WHERE id = ?");
  const expire = db.prepare("UPDATE jobs SET is_expired = 1 WHERE id = ?");
  const update = db.prepare(`
    UPDATE jobs SET description = @description, experience_level = @experience_level,
      score = @score, rating = @rating, score_breakdown = @breakdown,
      is_remote = @is_remote, filter_reason = @filter_reason
    WHERE id = @id
  `);
  let done = 0, filtered = 0, closed = 0;
  for (const job of rows) {
    const id = String(job.external_id).match(/\d+$/)?.[0];
    if (!id) continue;
    const res = await linkedin(`${GUEST}/jobPosting/${id}`);
    if (!res) break;
    if (res.status === 429) continue; // a blocked load isn't the ad's fault
    tried.run(job.id);
    if (res.status === 404) { expire.run(job.id); closed++; continue; }
    if (res.status !== 200) continue;
    const post = parsePosting(res.body);
    if (post.closed) { expire.run(job.id); closed++; continue; }
    if (post.description.length < 100 || (job.description || "").length >= 500) continue;
    const s = scoreJob({ ...job, description: post.description });
    update.run({ id: job.id, description: post.description, experience_level: post.experience_level, ...s });
    done++;
    if (s.hidden) filtered++;
  }
  console.log(`[LinkedIn] details: ${done} descriptions fetched (${filtered} then filtered), ${closed} closed`);
  return { done, filtered, closed };
}

module.exports = { scrapeLinkedIn, parseCards, parsePosting, KEYWORDS_TR, KEYWORDS_WIDE };

// Self-check: node scrapers/linkedin.js --check
if (require.main === module && process.argv.includes("--check")) {
  const assert = require("assert");
  const html = `<ul><li>
    <div class="base-card" data-entity-urn="urn:li:jobPosting:42">
    <a class="base-card__full-link absolute" href="https://tr.linkedin.com/jobs/view/dev-42?position=1&amp;x=2">
    <h3 class="base-search-card__title">
      Junior Yaz&#305;l&#305;m Geli&#351;tirici
    </h3>
    <h4 class="base-search-card__subtitle"><a class="hidden-nested-link" href="x">
      Acme A.&#350;.
    </a></h4>
    <span class="job-search-card__location"> İstanbul, Türkiye </span>
    <time class="job-search-card__listdate" datetime="2026-09-21">5 days ago</time>
  </li><li><div>no id here</div></li></ul>`;
  const [j, ...rest] = parseCards(html);
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(j.external_id, "urn:li:jobPosting:42");
  assert.strictEqual(j.url, "https://tr.linkedin.com/jobs/view/dev-42");
  assert.strictEqual(j.title, "Junior Yazılım Geliştirici");
  assert.strictEqual(j.company, "Acme A.Ş.");
  assert.strictEqual(j.location, "İstanbul, Türkiye");
  assert.strictEqual(j.posted_date, "2026-09-21");
  const post = parsePosting(`<div class="show-more-less-html__markup x"><p>Build APIs in <b>C#</b></p></div>
    <span class="description__job-criteria-text description__job-criteria-text--criteria">
      Entry level </span>`);
  assert.strictEqual(post.description, "Build APIs in C#");
  assert.strictEqual(post.experience_level, "Entry level");
  assert.strictEqual(post.closed, false);
  assert.ok(isBotCheck(`<html><head><meta http-equiv="refresh" content="1;url=https://www.linkedin.com" />`));
  assert.ok(!isBotCheck(post.description));
  assert.ok(parsePosting(`<figcaption class="closed-job__flavor--closed">No longer accepting applications</figcaption>`).closed);
  const all = [...CORE, ...WIDE].map((q) => JSON.stringify(q));
  assert.ok(new Set(all).size === all.length, "duplicate queries");
  console.log(`linkedin self-check ok (${CORE.length} core + ${WIDE.length} wide queries)`);
}
