let currentPage = 0;
let currentView = "new"; // new | favorites | saved | hidden | filtered
const PAGE_SIZE = 50;
let searchTimeout = null;

const fmtScore = (score) => (score / 10).toFixed(1);
const tierOf = (job) => (["S", "A", "B"].includes(job.rating) ? job.rating : job.score >= 80 ? "S" : job.score >= 60 ? "A" : "B");

// ─── Load Stats ───────────────────────────────────────────────────────────────
async function loadStats() {
  try {
    const res = await fetch("/api/stats");
    const data = await res.json();
    const s = data.stats;
    document.getElementById("statTotal").textContent = `${s.total} total`;
    document.getElementById("statS").textContent = `${s.priority_count} S tier`;
    document.getElementById("statNew").textContent = `${s.new_count} new`;
    document.getElementById("statApplied").textContent = `${s.applied_count} applied`;
    document.getElementById("statInterview").textContent = `${s.interview_count} interview`;
    document.getElementById("countNew").textContent = s.new_count;
    document.getElementById("countSaved").textContent = s.saved_count;
    document.getElementById("countHidden").textContent = s.hidden_count;
    document.getElementById("countFiltered").textContent = s.filtered_count;
    document.getElementById("countFavorites").textContent = s.favorite_count;

    // Source dropdown follows whatever is actually in the DB.
    const sel = document.getElementById("sourceFilter");
    if (sel.options.length === 1) {
      for (const { source } of data.sources) sel.add(new Option(source, source));
    }
  } catch (e) {
    console.error("Failed to load stats:", e);
  }
}

// ─── Left panel: Opportunities / Saved / Hidden ───────────────────────────────
function setView(view) {
  currentView = view;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === view));
  loadJobs(0);
}

// keepPlace: re-read the same page after an action (Applied, Save, ★…) without
// blanking the list or jumping back to the top.
let loadSeq = 0;
async function loadJobs(page = 0, keepPlace = false) {
  currentPage = page;
  const seq = ++loadSeq;
  const params = new URLSearchParams({
    status: currentView,
    source: document.getElementById("sourceFilter").value,
    location: document.getElementById("locationFilter").value,
    priority: document.getElementById("priorityFilter").value,
    // Saved/Hidden are lists you curate — don't let the date filter hide them.
    time: currentView === "new" ? document.getElementById("timeFilter").value : "all",
    sort: document.getElementById("sortFilter").value,
    search: document.getElementById("searchInput").value,
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE,
  });

  const list = document.getElementById("jobsList");
  const place = keepPlace ? list.scrollTop : 0;
  if (!keepPlace) list.innerHTML = '<div class="loading">Loading...</div>';

  try {
    const res = await fetch(`/api/jobs?${params}`);
    const data = await res.json();
    if (seq !== loadSeq) return; // a newer search/filter is already on its way
    document.getElementById("leftCount").textContent = data.total;

    if (data.jobs.length === 0) {
      const empty = {
        new: "No jobs found. Try adjusting filters or scan for new jobs.",
        saved: "Nothing saved yet.",
        favorites: "No favorites yet. Tap the ☆ on a job to star it.",
        hidden: "Nothing hidden. Jobs you hide land here so you can bring them back.",
        filtered: "Nothing filtered out by the rules.",
      }[currentView];
      list.innerHTML = `<div class="loading">${empty}</div>`;
      document.getElementById("pagination").innerHTML = "";
      return;
    }

    list.innerHTML = data.jobs.map((job) => renderJobCard(job, false)).join("");
    list.scrollTop = place;
    renderPagination(data.total, page);
  } catch (e) {
    list.innerHTML = '<div class="loading">Error loading jobs.</div>';
  }
}

// ─── Right panel: Applied / Interview ─────────────────────────────────────────
async function loadApplied() {
  const sort = document.getElementById("appliedSort").value;
  const list = document.getElementById("appliedList");

  try {
    const [applied, interview, rejected] = await Promise.all(
      ["applied", "interview", "rejected"].map((status) =>
        fetch(`/api/jobs?${new URLSearchParams({ status, sort, limit: 200 })}`).then((r) => r.json())
      )
    );
    const all = [...interview.jobs, ...applied.jobs, ...rejected.jobs];
    document.getElementById("rightCount").textContent = applied.total + interview.total;

    list.innerHTML = all.length
      ? all.map((job) => renderJobCard(job, true)).join("")
      : '<div class="loading">No applications yet.</div>';
  } catch (e) {
    list.innerHTML = '<div class="loading">Error loading applied jobs.</div>';
  }
}

// ─── Render Job Card ──────────────────────────────────────────────────────────
function renderTags(job) {
  let tags = "";
  const loc = `${job.title} ${job.location}`.toLowerCase();
  const text = `${job.title} ${job.location} ${job.description} ${job.tags || ""}`.toLowerCase();
  if (job.is_remote) tags += '<span class="tag tag-remote">Remote</span>';
  if (/machine learning|ai engineer|artificial intelligence|deep learning|mlops|data scien/.test(job.title.toLowerCase()))
    tags += '<span class="tag tag-ai">AI/ML</span>';
  if (/secur|soc analyst|pentest/.test(job.title.toLowerCase())) tags += '<span class="tag tag-cyber">Cyber</span>';
  if (/junior|entry.level|graduate|new grad|intern|trainee/.test(text)) tags += '<span class="tag tag-junior">Junior</span>';
  if (/ireland|dublin|cork|galway|limerick|sligo/.test(loc)) tags += '<span class="tag tag-ireland">Ireland</span>';
  if (/istanbul|turkey|türkiye|ankara|izmir/.test(loc)) tags += '<span class="tag tag-turkey">Turkey</span>';
  if (/canada|toronto|vancouver|montreal|singapore|emirates|dubai|abu dhabi|qatar|saudi|australia|new zealand/.test(loc))
    tags += '<span class="tag tag-abroad">Abroad</span>';
  else if (/london|united kingdom|germany|berlin|netherlands|amsterdam|france|paris|spain|portugal|sweden|denmark|norway|poland|switzerland|europe/.test(loc))
    tags += '<span class="tag tag-europe">Europe</span>';
  if (job.is_easy_apply) tags += '<span class="tag tag-easy">Easy Apply</span>';
  tags += `<span class="tag tag-source">${escapeHtml(job.source)}</span>`;
  return tags;
}

// Star toggle — shown on every card, including the Applied panel.
function starButton(job) {
  const on = job.favorite === 1;
  return `<button class="star${on ? " on" : ""}" title="${on ? "Remove from favorites" : "Add to favorites"}"
    onclick="event.stopPropagation();toggleFavorite(${job.id},${on ? 0 : 1})">${on ? "★" : "☆"}</button>`;
}

// Buttons change with where the job currently lives.
function actionButtons(job) {
  const b = (cls, label, onclick, title = "") =>
    `<button class="${cls}" title="${title}" onclick="event.stopPropagation();${onclick}">${label}</button>`;
  const info = b("btn-info", "i", `showDetail(${job.id})`, "Details");
  const show = b("btn-show", "Show", `openPosting(${job.id})`, "Open the original posting");
  const applied = b("btn-apply", "Applied", `updateStatus(${job.id},'applied')`, "Mark as applied");
  if (job.filter_reason && job.status === "new")
    return info + show + b("btn-save", "Rescue", `updateStatus(${job.id},'saved')`, "Move to Saved — rules won't touch it again");
  if (job.status === "hidden") return info + show + b("btn-save", "Unhide", `updateStatus(${job.id},'new')`);
  if (["applied", "interview", "rejected"].includes(job.status)) // seen in Favorites
    return `<span class="applied-status status-${job.status}">${job.status}</span>` + info + show;
  if (job.status === "saved")
    return info + show + applied + b("btn-hide", "Unsave", `updateStatus(${job.id},'new')`) + b("btn-hide", "Hide", `updateStatus(${job.id},'hidden')`);
  return info + show + applied + b("btn-save", "Save", `updateStatus(${job.id},'saved')`) + b("btn-hide", "Hide", `updateStatus(${job.id},'hidden')`);
}

function renderJobCard(job, isAppliedPanel) {
  const tier = tierOf(job);
  const tags = renderTags(job);

  if (isAppliedPanel) {
    const statusLabel = { interview: "Interview", rejected: "Rejected" }[job.status] || "Applied";
    const appliedDate = job.applied_at ? sqliteDate(job.applied_at).toLocaleDateString() : "";
    return `
      <div class="job-card tier-${tier}">
        <div class="job-info">
          <div class="job-title">${starButton(job)}${escapeHtml(job.title)}</div>
          <div class="job-meta">
            <span>${escapeHtml(job.company || "")}</span>
            <span>${escapeHtml(job.location || "")}</span>
          </div>
          ${appliedDate ? `<div class="applied-date">APPLIED ${appliedDate}</div>` : ""}
        </div>
        <span class="applied-status status-${job.status}">${statusLabel}</span>
        <div class="job-actions"><button class="btn-info" title="Details" onclick="showDetail(${job.id})">i</button></div>
      </div>
    `;
  }

  const ruled = job.filter_reason && job.status === "new";
  const badge = ruled
    ? `<div class="job-rating rating-X"><span class="num">✕</span><span class="tier">RULE</span></div>`
    : `<div class="job-rating rating-${tier}"><span class="num">${fmtScore(job.score)}</span><span class="tier">TIER ${tier}</span></div>`;
  return `
    <div class="job-card tier-${ruled ? "X" : tier}">
      ${badge}
      <div class="job-info">
        <div class="job-title">${starButton(job)}${escapeHtml(job.title)}</div>
        <div class="job-meta">
          <span>${escapeHtml(job.company || "Unknown")}</span>
          <span>${escapeHtml(job.location || "Unknown")}</span>
          <span class="when">${postedLabel(job)}</span>
        </div>
        ${ruled ? `<div class="filter-reason">✕ ${escapeHtml(job.filter_reason)}</div>` : ""}
        <div class="job-tags">${tags}</div>
      </div>
      <div class="job-actions">${actionButtons(job)}</div>
    </div>
  `;
}

function renderPagination(total, current) {
  const totalPages = Math.ceil(total / PAGE_SIZE);
  if (totalPages <= 1) { document.getElementById("pagination").innerHTML = ""; return; }
  // First, last and a window around the current page — every page stays reachable.
  let html = "", prev = -1;
  for (let i = 0; i < totalPages; i++) {
    if (i !== 0 && i !== totalPages - 1 && Math.abs(i - current) > 4) continue;
    if (i - prev > 1) html += '<span class="gap">…</span>';
    html += `<button class="${i === current ? "active" : ""}" onclick="loadJobs(${i})">${i + 1}</button>`;
    prev = i;
  }
  document.getElementById("pagination").innerHTML = html;
}

// ─── Actions ──────────────────────────────────────────────────────────────────
async function openPosting(id) {
  const win = window.open("", "_blank"); // open synchronously so popup blockers allow it
  try {
    const job = await fetch(`/api/jobs/${id}`).then((r) => r.json());
    // LinkedIn's login cookie only covers www.linkedin.com. The scraped tr./ie./… links
    // open logged-out, and LinkedIn answers those with an empty page once the scraper
    // has used up this IP's guest allowance.
    const li = job.source === "linkedin" && String(job.external_id).match(/\d+$/);
    const url = li ? `https://www.linkedin.com/jobs/view/${li[0]}` : job.url;
    if (!url) throw new Error("no url");
    if (win) win.location = url;
  } catch (e) {
    if (win) win.close(); // never leave an empty tab behind
    alert("Couldn't open this posting — is the app still running?");
  }
}

async function updateStatus(id, status, { undoable = true } = {}) {
  let previous = null;
  try {
    if (undoable) previous = (await fetch(`/api/jobs/${id}`).then((r) => r.json())).status;
    await fetch(`/api/jobs/${id}/status`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    closeModal();
    refreshAll();
    if (previous && previous !== status) {
      const label = { applied: "Marked applied", saved: previous === "new" && currentView === "filtered" ? "Rescued to Saved" : "Saved", hidden: "Hidden", new: "Moved back to opportunities", interview: "Marked interview", rejected: "Marked rejected" }[status];
      showToast(label, () => updateStatus(id, previous, { undoable: false }));
    }
  } catch (e) {
    console.error("Failed to update:", e);
  }
}

async function toggleFavorite(id, favorite) {
  await fetch(`/api/jobs/${id}/favorite`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorite }),
  });
  refreshAll();
  if (document.getElementById("jobModal").classList.contains("active")) showDetail(id);
}

let toastTimer = null;
function showToast(text, onUndo) {
  const toast = document.getElementById("toast");
  document.getElementById("toastText").textContent = text;
  document.getElementById("toastUndo").onclick = () => { toast.classList.remove("show"); onUndo(); };
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 6000);
}

function refreshAll() {
  loadJobs(currentPage, true);
  loadApplied();
  loadStats();
}

// ─── Job Detail Modal ─────────────────────────────────────────────────────────
async function showDetail(id) {
  try {
    const job = await fetch(`/api/jobs/${id}`).then((r) => r.json());
    const tier = tierOf(job);
    const btn = (cls, label, status) => `<button class="${cls}" onclick="updateStatus(${job.id},'${status}')">${label}</button>`;
    const statusButtons = job.filter_reason && job.status === "new"
      ? btn("btn-save", "Rescue to Saved", "saved")
      : {
      new: btn("btn-apply", "Applied", "applied") + btn("btn-save", "Save", "saved") + btn("btn-hide", "Hide", "hidden"),
      saved: btn("btn-apply", "Applied", "applied") + btn("btn-hide", "Unsave", "new") + btn("btn-hide", "Hide", "hidden"),
      hidden: btn("btn-save", "Unhide", "new"),
      applied: btn("btn-interview", "Interview", "interview") + btn("btn-reject", "Rejected", "rejected") + btn("btn-hide", "Undo applied", "new"),
      interview: btn("btn-reject", "Rejected", "rejected") + btn("btn-apply", "Back to applied", "applied"),
      rejected: btn("btn-apply", "Back to applied", "applied"),
    }[job.status] || "";

    document.getElementById("modalBody").innerHTML = `
      <h2>${starButton(job)}${escapeHtml(job.title)}</h2>
      <div class="detail-company">${escapeHtml(job.company || "Unknown")}</div>
      <div class="detail-head">
        <div class="job-rating rating-${tier}"><span class="num">${fmtScore(job.score)}</span><span class="tier">TIER ${tier}</span></div>
        <div class="detail-meta">
          <b>LOCATION</b>${escapeHtml(job.location || "N/A")}<br>
          ${job.experience_level ? `<b>LEVEL</b>${escapeHtml(job.experience_level)}<br>` : ""}
          ${job.salary ? `<b>SALARY</b>${escapeHtml(job.salary)}<br>` : ""}
          <b>POSTED</b>${job.posted_date ? new Date(job.posted_date).toLocaleDateString() : "unknown"} · ${postedLabel(job)}<br>
          <b>SOURCE</b>${escapeHtml(job.source)} · <b>STATUS</b>${escapeHtml(job.status)}
        </div>
      </div>
      <div class="section-label">Why this score</div>
      <div class="detail-breakdown">${escapeHtml(job.score_breakdown || "No details")}</div>
      ${job.description && !job.description.startsWith(job.title + " at ")
        ? `<div class="section-label">Description</div><div class="detail-desc">${escapeHtml(job.description)}</div>`
        : `<div class="section-label">Description</div><div class="detail-desc">Not fetched yet — hit Show to read it on the original posting.</div>`}
      <div class="detail-actions">
        <button class="btn-show" onclick="openPosting(${job.id})">Show posting</button>
        ${statusButtons}
      </div>
    `;
    document.getElementById("jobModal").classList.add("active");
  } catch (e) {
    console.error("Failed to load detail:", e);
  }
}

function closeModal() { document.getElementById("jobModal").classList.remove("active"); }

// ─── Scrape ───────────────────────────────────────────────────────────────────
async function triggerScrape() {
  const btn = document.getElementById("scrapeBtn");
  btn.textContent = "Scanning...";
  btn.classList.add("busy");
  try {
    // 409 = a background scan is already running; either way, wait for it to finish.
    await fetch("/api/scrape", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
    watchScan();
  } catch (e) {
    btn.textContent = "Scan Failed";
    btn.classList.remove("busy");
  }
}

// Only after YOU press Scan Now: wait quietly until the run is over, then update
// the counters. The job list is reloaded only if you're sitting at the top of
// page 1 with an empty search — never under your hands. Background scans don't
// show on the page at all.
async function watchScan() {
  const btn = document.getElementById("scrapeBtn");
  const st = await fetch("/api/scrape/status").then((r) => r.json()).catch(() => null);
  if (!st) { btn.textContent = "Scanning… (server not answering)"; return setTimeout(watchScan, 5000); }
  if (st.running) {
    btn.textContent = `Scanning… ${st.percent}%`;
    btn.title = `Still running: ${st.current.join(", ")}`;
    return setTimeout(watchScan, 5000);
  }
  btn.textContent = "Scan Now";
  btn.title = "";
  btn.classList.remove("busy");
  loadStats();
  loadMarket();
  const idle = currentPage === 0 && !document.getElementById("searchInput").value &&
    document.getElementById("jobsList").scrollTop === 0 && !document.getElementById("jobModal").classList.contains("active");
  if (idle) loadJobs(0);
}

// ─── Market pulse ─────────────────────────────────────────────────────────────
// This week's ad count against last week's; the small arrow switches to months.
let market = null;
let marketMode = "week";

function renderMarket() {
  if (!market) return;
  const unit = marketMode;
  const series = market[unit];
  const now = series[series.length - 1], before = series[series.length - 2];
  const pct = before ? ((now - before) / before) * 100 : 0;
  const verdict = !before ? `<b>0.0%</b> · last ${unit} not recorded yet`
    : `<span class="${pct >= 0 ? "up" : "down"}">${pct >= 0 ? "▲" : "▼"}</span> <b>${Math.abs(pct).toFixed(1)}%</b> ${pct >= 0 ? "higher" : "less"} than last ${unit}`;
  const max = Math.max(1, ...series);
  const ago = (i) => { const k = series.length - 1 - i; return k === 0 ? `This ${unit}` : k === 1 ? `Last ${unit}` : `${k} ${unit}s ago`; };
  document.getElementById("market").innerHTML = `
    <div class="market-title">Market pulse · ${unit === "week" ? "weekly" : "monthly"}
      <button class="market-switch" onclick="marketMode='${unit === "week" ? "month" : "week"}';renderMarket()" title="Switch to ${unit === "week" ? "monthly" : "weekly"}">${unit === "week" ? "›" : "‹"}</button></div>
    <div class="market-row"><span class="v">${now.toLocaleString()}</span>job ads this ${unit}</div>
    <div class="market-row"><span class="v prev">${before.toLocaleString()}</span>last ${unit}</div>
    <div class="market-verdict">${verdict}</div>
    <div class="market-bars">${series.map((n, i) => `<div class="mb${i === series.length - 1 ? " now" : ""}" onmouseenter="marketCap('${ago(i)}: ${n.toLocaleString()} ads')" onmouseleave="marketCap()"><i style="height:${(n / max) * 100}%"></i></div>`).join("")}</div>
    <div class="market-cap" id="marketCap"></div>`;
  marketCap();
}

async function loadMarket() {
  try {
    market = await fetch("/api/market").then((r) => r.json());
    renderMarket();
  } catch (e) {
    console.error("Failed to load market stats:", e);
  }
}
function marketCap(text) {
  const el = document.getElementById("marketCap");
  if (el) el.innerHTML = text ? `<span>${text}</span>` : `<span>${marketMode === "week" ? "8 weeks" : "12 months"} ago</span><span>now</span>`;
}

function debounceSearch() {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(() => loadJobs(0), 300);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function escapeHtml(text) {
  if (!text) return "";
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// "posted 3d ago" from the real posting date; "found …" when the source has none.
function postedLabel(job) {
  if (job.posted_date) return `posted ${timeAgo(job.posted_date)}`;
  return `found ${timeAgo(sqliteDate(job.scraped_at))}`;
}

// SQLite datetime('now') is "YYYY-MM-DD HH:MM:SS" in UTC with no zone marker.
const sqliteDate = (s) => new Date(s.replace(" ", "T") + "Z");

function timeAgo(dateStr) {
  const diff = Date.now() - new Date(dateStr).getTime();
  const hours = Math.floor(diff / 3600000);
  if (!Number.isFinite(hours)) return "";
  if (hours < 1) return "just now";
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

// ─── Init ─────────────────────────────────────────────────────────────────────
loadStats();
loadJobs(0);
loadApplied();
loadMarket();
// A scan you started keeps running on the server through a page reload: pick it back up.
fetch("/api/scrape/status").then((r) => r.json()).then((st) => {
  if (!st.manual) return;
  document.getElementById("scrapeBtn").classList.add("busy");
  watchScan();
}).catch(() => {});
// Last scan (automatic or manual) in the header corner: start → end · duration.
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (iso) => new Date(iso).toDateString() === new Date().toDateString() ? "" : `${new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" })} `;
const mins = (ms) => `${Math.max(1, Math.round(ms / 60000))} min`;
async function loadScanInfo() {
  const st = await fetch("/api/scrape/status").then((r) => r.json()).catch(() => null);
  const el = document.getElementById("scanInfo");
  if (!st || !el) return;
  if (st.running && st.startedAt) el.textContent = `Scanning since ${clock(st.startedAt)} · ${mins(Date.now() - new Date(st.startedAt))} so far`;
  else if (st.last) el.textContent = `Last scan ${day(st.last.started)}${clock(st.last.started)} → ${clock(st.last.finished)} · took ${mins(new Date(st.last.finished) - new Date(st.last.started))}`;
  else el.textContent = "";
}
loadScanInfo();
setInterval(loadScanInfo, 30000);
setInterval(loadStats, 120000);
setInterval(loadMarket, 30 * 60000);
