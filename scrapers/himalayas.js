const { ingestJob, logScrape } = require("../database");
const { fetchJSON, stripHTML, sleep } = require("./_http");

// Himalayas — remote-only board with a free search API (20 results a page).
// locationRestrictions says who may apply; the scorer drops US-only ones.
const API = "https://himalayas.app/jobs/api/search";
const QUERIES = [
  "software engineer", "software developer", "junior developer", "full stack developer",
  "backend developer", "frontend developer", ".net developer", "python developer",
  "react developer", "ai engineer", "security engineer",
];
const MAX_PAGES = 3;

// Some ads list 100+ countries. Keep it readable: Türkiye / Ireland first, then
// a few more, then a count.
function locationOf(countries = []) {
  if (countries.length === 0) return "Worldwide";
  const home = (c) => (/t[uü]rk|ireland/i.test(c) ? 0 : 1);
  const sorted = [...countries].sort((a, b) => home(a) - home(b));
  return sorted.slice(0, 5).join(", ") + (sorted.length > 5 ? ` +${sorted.length - 5} more` : "");
}

// Pure: one API item → our job row.
function toJob(j) {
  return {
    external_id: j.guid,
    source: "himalayas",
    title: j.title || "Unknown",
    company: j.companyName || "Unknown",
    location: locationOf(j.locationRestrictions),
    salary: j.maxSalary ? `${j.minSalary || ""}-${j.maxSalary} ${j.currency || ""}` : null,
    description: stripHTML(j.description || j.excerpt || "").slice(0, 2000),
    url: j.applicationLink || j.guid,
    posted_date: j.pubDate ? new Date(j.pubDate * 1000).toISOString() : null,
    tags: (j.categories || []).join(", ").replace(/-/g, " "),
    job_type: j.employmentType || "full-time",
    experience_level: (j.seniority || []).join(", ") || null,
    is_remote: 1,
    is_easy_apply: 0,
    score: 0,
    rating: "+",
    score_breakdown: "",
  };
}

async function scrapeHimalayas() {
  const start = Date.now();
  let jobsFound = 0, newJobs = 0;
  const errors = [];
  const seen = new Set();

  for (const q of QUERIES) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      try {
        const data = await fetchJSON(`${API}?${new URLSearchParams({ q, page })}`);
        const jobs = (data.jobs || []).filter((j) => j.guid && !seen.has(j.guid));
        if (jobs.length === 0) break;
        for (const j of jobs) {
          seen.add(j.guid);
          jobsFound++;
          if (ingestJob(toJob(j))) newJobs++;
        }
      } catch (e) {
        errors.push(`${q}: ${e.message}`);
        break;
      }
      await sleep(500);
    }
  }

  console.log(`[Himalayas] ${newJobs} new / ${jobsFound} seen (${errors.length} errors)`);
  logScrape.run({ source: "himalayas", jobs_found: jobsFound, new_jobs: newJobs,
    errors: errors.length ? errors.slice(0, 10).join("; ") : null, duration_ms: Date.now() - start });
  return { jobsFound, newJobs, errors };
}

module.exports = { scrapeHimalayas, toJob };

// Self-check: node scrapers/himalayas.js --check
if (require.main === module && process.argv.includes("--check")) {
  const assert = require("assert");
  const j = toJob({ guid: "https://himalayas.app/companies/a/jobs/dev", title: "Junior Developer", companyName: "A",
    locationRestrictions: ["Ireland", "Germany"], pubDate: 1794476723, seniority: ["Entry-level"], categories: ["Full-Stack-Developer"] });
  assert.strictEqual(j.location, "Ireland, Germany");
  assert.strictEqual(j.tags, "Full Stack Developer");
  assert.ok(j.posted_date.startsWith("2026-11-12"));
  assert.strictEqual(toJob({ guid: "x" }).location, "Worldwide");
  assert.strictEqual(locationOf(["A", "B", "C", "D", "E", "F", "Turkey"]), "Turkey, A, B, C, D +2 more");
  console.log("himalayas self-check ok");
}
