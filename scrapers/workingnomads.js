const { ingestJob, logScrape } = require("../database");
const { fetchJSON, stripHTML } = require("./_http");

// Working Nomads — remote board, one small JSON feed of current ads.
async function scrapeWorkingNomads() {
  const start = Date.now();
  let jobsFound = 0, newJobs = 0, errors = null;
  try {
    const jobs = await fetchJSON("https://www.workingnomads.com/api/exposed_jobs/");
    for (const j of Array.isArray(jobs) ? jobs : []) {
      if (!j.url || !j.title) continue;
      jobsFound++;
      if (ingestJob({
        external_id: j.url,
        source: "workingnomads",
        title: j.title,
        company: j.company_name || "Unknown",
        location: j.location || "Remote",
        salary: null,
        description: stripHTML(j.description || "").slice(0, 2000),
        url: j.url,
        posted_date: j.pub_date || null,
        tags: j.tags || "",
        job_type: "full-time",
        experience_level: null,
        is_remote: 1,
        is_easy_apply: 0,
        score: 0,
        rating: "+",
        score_breakdown: "",
      })) newJobs++;
    }
    console.log(`[WorkingNomads] ${newJobs} new / ${jobsFound} seen`);
  } catch (err) {
    errors = err.message;
    console.error(`[WorkingNomads] ${err.message}`);
  }
  logScrape.run({ source: "workingnomads", jobs_found: jobsFound, new_jobs: newJobs, errors, duration_ms: Date.now() - start });
  return { jobsFound, newJobs, errors };
}

module.exports = { scrapeWorkingNomads };
