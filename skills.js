// ─── Skill demand tracker ─────────────────────────────────────────────────────
// Every pasted job ad is stored once (deduped by text hash). Skill counts are
// derived from the stored text on read, so editing SKILLS below re-counts every
// old ad too.
//   node skills.js add <file>   record an ad from a file (used by the CV workflow)
//   node skills.js --check      self-test
const crypto = require("crypto");
const express = require("express");
const { db } = require("./database");

db.exec(`CREATE TABLE IF NOT EXISTS skill_ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT UNIQUE NOT NULL,
  title TEXT,
  junior INTEGER DEFAULT 0,
  text TEXT NOT NULL,
  added_at TEXT DEFAULT (datetime('now'))
)`);

// name → aliases (lowercase). No aliases = the lowercased name itself.
const SKILLS = {
  // Languages
  "JavaScript": ["javascript", "ecmascript", "es6"], "TypeScript": [], "Python": [], "Java": [], "C#": ["c#", "csharp"],
  "C++": [], "Golang": ["golang"], "Rust": [], "PHP": [], "Ruby": [], "Kotlin": [], "Swift": [], "Scala": [], "Dart": [],
  "SQL": ["sql", "t-sql", "tsql", "pl/sql"], "Bash": ["bash", "shell scripting", "shell script"], "PowerShell": [], "Solidity": [],
  // Frontend
  "React": ["react", "react.js", "reactjs"], "Angular": ["angular", "angularjs"], "Vue": ["vue", "vue.js", "vuejs"],
  "Next.js": ["next.js", "nextjs"], "Svelte": [], "Redux": [], "HTML": ["html", "html5"], "CSS": ["css", "css3"],
  "Sass": ["sass", "scss"], "Tailwind": ["tailwind", "tailwindcss"], "Blazor": [], "jQuery": [],
  // Backend
  "Node.js": ["node.js", "nodejs", "node"], "Express": ["express", "express.js", "expressjs"], "NestJS": ["nestjs", "nest.js"],
  ".NET": [".net", "dotnet", ".net core"], "ASP.NET": ["asp.net", "asp.net core"], "Entity Framework": ["entity framework", "ef core"],
  "Spring": ["spring", "spring boot", "springboot"], "Django": [], "Flask": [], "FastAPI": [], "Laravel": [], "Rails": ["rails", "ruby on rails"],
  "REST APIs": ["rest", "restful", "rest api", "rest apis"], "GraphQL": [], "gRPC": [], "Microservices": ["microservices", "microservice", "mikroservis"],
  // Mobile
  "React Native": [], "Flutter": [], "Android": [], "iOS": [],
  // Data
  "PostgreSQL": ["postgresql", "postgres"], "MySQL": [], "SQL Server": ["sql server", "mssql", "ms sql"], "Oracle": [],
  "MongoDB": ["mongodb", "mongo"], "Redis": [], "Elasticsearch": ["elasticsearch", "elastic search"], "NoSQL": [],
  "Kafka": [], "RabbitMQ": [], "Spark": ["spark", "pyspark"], "Airflow": [], "Snowflake": [], "Databricks": [], "dbt": [],
  "Power BI": ["power bi", "powerbi"], "Tableau": [], "Excel": [], "ETL": [],
  // Cloud & DevOps
  "AWS": ["aws", "amazon web services"], "Azure": [], "GCP": ["gcp", "google cloud"], "Docker": [], "Kubernetes": ["kubernetes", "k8s"],
  "Terraform": [], "Ansible": [], "CI/CD": ["ci/cd", "cicd", "ci / cd", "continuous integration"], "Jenkins": [],
  "GitHub Actions": [], "GitLab": [], "Azure DevOps": [], "Git": ["git", "github"], "Linux": ["linux", "unix"],
  "Serverless": ["serverless", "lambda"], "Monitoring": ["grafana", "prometheus", "datadog"],
  // AI
  "Machine Learning": ["machine learning", "makine öğrenmesi"], "LLMs": ["llm", "llms", "generative ai", "genai", "gen ai", "openai", "langchain", "rag"],
  "AI tools": ["copilot", "cursor", "claude", "ai-assisted", "ai tools", "ai coding"], "PyTorch": [], "TensorFlow": [],
  "Pandas": ["pandas", "numpy"], "NLP": [], "Computer Vision": [],
  // Practice
  "Agile": ["agile", "scrum", "kanban", "çevik"], "Jira": [], "Unit testing": ["unit test", "unit tests", "unit testing", "tdd", "jest", "xunit", "nunit", "junit", "pytest"],
  "Test automation": ["selenium", "cypress", "playwright", "test automation", "automated testing"],
  "OOP": ["oop", "object-oriented", "object oriented", "nesne yönelimli"], "Design patterns": ["design patterns", "solid principles"],
  "Data structures": ["data structures", "algorithms"], "System design": ["system design", "distributed systems"],
  "Security": ["owasp", "oauth", "jwt", "cyber security", "cybersecurity"], "Blockchain": ["blockchain", "web3", "smart contracts"],
  "SAP": ["sap", "abap"], "Salesforce": [], "Figma": [], "WordPress": [], "Unity": [], "English": ["english", "ingilizce"],
};

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Not inside a longer token: "java" must not hit "javascript", ".net" not "asp.net".
const MATCHERS = Object.entries(SKILLS).map(([name, aliases]) => [
  name,
  new RegExp(`(?<![\\p{L}\\p{N}+#.])(${(aliases.length ? aliases : [name.toLowerCase()]).map(esc).join("|")})(?![\\p{L}\\p{N}+#]|\\.[\\p{L}])`, "iu"),
]);
// "Go" is a normal English word, so only the capitalised form inside a tech list counts.
const GO_RE = /(?:[,/(•]\s*Go\b(?!\s+to\b))|(?:\bGo\s*[,/)])|\bGo\s+(?:developer|engineer|programming)/;

function extractSkills(text) {
  const noRN = text.replace(/react[- ]native/gi, ""); // "React Native" is not also "React"
  const found = MATCHERS.filter(([name, re]) => re.test(name === "React" ? noRN : text)).map(([name]) => name);
  if (GO_RE.test(text) && !found.includes("Golang")) found.push("Golang");
  return found;
}

const JUNIOR_RE = /(?<![\p{L}])((?<!(mentor|mentoring|coach|coaching|guide|guiding|train|training|lead|leading|support|supporting|develop|developing|and|or|of|to|our|other|more)\s+)junior(?!\s+(engineers|developers|colleagues|team members|staff|members))|jr\.?|entry[- ]level|new[- ]grad(uate)?s?|recent graduates?|fresh graduates?|graduate (program|programme|scheme|developer|engineer|software|role|position)|early[- ]career|intern(ship)?|trainee|stajyer|staj|yeni mezun|0\s*[-–]\s*[12]\s*(years?|yıl))(?![\p{L}])/iu;
const isJunior = (text) => JUNIOR_RE.test(text);

const insertAd = db.prepare("INSERT OR IGNORE INTO skill_ads (hash, title, junior, text) VALUES (?, ?, ?, ?)");

// Returns what was read from the ad; `duplicate` when the same text was already stored.
function addAd(raw) {
  const text = String(raw || "").trim();
  if (text.length < 40) return { error: "Paste the full job ad text." };
  const hash = crypto.createHash("sha1").update(text.toLowerCase().replace(/\s+/g, " ")).digest("hex");
  const title = text.split("\n").find((l) => l.trim()).trim().slice(0, 90);
  const junior = isJunior(text);
  const duplicate = insertAd.run(hash, title, junior ? 1 : 0, text).changes === 0;
  return { title, junior, skills: extractSkills(text), duplicate };
}

function stats() {
  // shortcut: re-extracts every stored ad per request, fine up to a few thousand ads; cache when it feels slow.
  const ads = db.prepare("SELECT id, title, junior, text, added_at FROM skill_ads ORDER BY id DESC").all();
  const all = {}, junior = {};
  for (const ad of ads) {
    ad.skills = extractSkills(ad.text);
    delete ad.text;
    for (const s of ad.skills) {
      all[s] = (all[s] || 0) + 1;
      if (ad.junior) junior[s] = (junior[s] || 0) + 1;
    }
  }
  const rank = (o) => Object.entries(o).map(([skill, n]) => ({ skill, n })).sort((a, b) => b.n - a.n || a.skill.localeCompare(b.skill));
  return { total: ads.length, juniorTotal: ads.filter((a) => a.junior).length, all: rank(all), junior: rank(junior), ads };
}

// ─── My skills (ticked on the Skills page) ───────────────────────────────────
// The market list on the page is every skill found in the stored ads, so a new
// skill shows up there by itself. Only the ticks are stored; no row = not ticked.
db.exec("CREATE TABLE IF NOT EXISTS my_skills (skill TEXT PRIMARY KEY, have INTEGER NOT NULL DEFAULT 0)");

// Tier + next step per market skill (from the skills checklist .docx).
const NOTES = {
  "JavaScript": ["must", "On CV. Solid."], "TypeScript": ["must", "On CV + ChainShield."], "React": ["must", "ORMS + ChainShield."],
  "Angular": ["must", "Second framework = flexibility."], "HTML": ["must", ""], "CSS": ["must", ""], "SQL": ["must", "CBE production queries."],
  "REST APIs": ["must", "CBE + ORMS + ChainShield."], "Git": ["must", "CBE team workflow."], "Agile": ["must", "CBE, Azure DevOps boards."],
  "C#": ["must", "Strongest paid skill. Put it in the CV skills box."], ".NET": ["must", "Put it in the CV skills box."], "Node.js": ["must", "ChainShield backend."],
  "English": ["must", "Fluent."], "Docker": ["must", "You use it. Add it to the CV."],
  "Python": ["must", "#1 in the ads. Listed on CV but no project proves it: build one API/script project."],
  "Java": ["must", "Listed on CV, no project. Pair with Spring Boot."],
  "CI/CD": ["must", "GAP #1. Build/test/deploy pipeline (GitHub Actions) for JobHunter or the K8s project."],
  "Unit testing": ["must", "GAP #2. xUnit / Jest / pytest on one project."], "Test automation": ["must", "Playwright/Cypress on one project."],
  "PostgreSQL": ["must", "GAP. Use it in a project; learn indexes + query plans."], "MySQL": ["boost", "Know one SQL DB deeply."],
  "Linux": ["must", "Kali VM exists. Live in the terminal: bash, permissions, systemd."],
  "OOP": ["must", "Degree covers it. Revise for interviews."], "Data structures": ["must", "Revise for interviews (LeetCode easy/medium)."],
  "AWS": ["boost", "On CV, no proof. Deploy one project (EC2/S3/RDS or ECS)."], "Azure": ["boost", "Add Azure App Service / SQL to a project."],
  "Kubernetes": ["boost", "In progress on the personal project. Finish + document it."],
  "LLMs": ["boost", "Add 1 project calling an LLM API (RAG/agent)."], "AI tools": ["boost", "You use them daily; show it."],
  "Microservices": ["boost", "Split one project into 2-3 services + a queue."], "Redis": ["boost", "Easy win: add caching to an API."],
  "MongoDB": ["boost", "Know one NoSQL lightly."], "SQL Server": ["boost", "Likely from CBE; confirm and tick."], "Spring": ["boost", "Only if targeting Java roles."],
  "Next.js": ["boost", "Cheap to learn after React."], "C++": ["boost", "32% of junior ads; only if embedded/systems interests you."],
  "GitHub Actions": ["boost", "Part of the CI/CD gap."], "Azure DevOps": ["boost", "Used at CBE."],
  "Security": ["stand", "OWASP Top 10 + JWT: rare among juniors. Push it on the CV."], "Blockchain": ["stand", "ChainShield: unique."], "Solidity": ["stand", "ChainShield."],
  "System design": ["stand", "Read DDIA, design 3 systems on paper."], "Monitoring": ["stand", "Add Grafana/Prometheus to the K8s project."],
  "Terraform": ["stand", "Provision the AWS project with code."], "Design patterns": ["stand", "Show them in code and README."],
  "GraphQL": ["stand", "Low priority."], "Golang": ["stand", "Nice-to-have for cloud/K8s tooling."],
};
const ROADMAP = {
  "Networking (CCNA path)": [
    ["OSI + TCP/IP model", "Reading the CCNA fundamentals now."], ["IP addressing + subnetting", "10 problems a day until instant."],
    ["Switching: VLANs, trunking, STP", "CCNA core."], ["Routing: static, OSPF", "Packet Tracer labs."], ["NAT, DHCP, DNS, ACLs", "Also what firewalls and K8s networking build on."],
    ["Wireshark", "Capture your own HTTP/TLS/DNS traffic and read it."], ["HTTP/2, TLS handshake, DNS internals", "Fullstack + security overlap."],
    ["Cloud networking: VPC, security groups", "Do it on the AWS project."], ["Kubernetes networking: Services, Ingress, NetworkPolicy", "Fits the K8s project."], ["CCNA certificate", "Optional proof."],
  ],
  "Cybersecurity path": [
    ["OWASP Top 10", "Done."], ["Auth: JWT, sessions", "ChainShield."], ["Applied crypto (Ed25519 signing, DIDs)", "ChainShield."],
    ["OAuth2 / OIDC", "Most requested auth knowledge in real jobs."], ["PortSwigger Web Security Academy", "Free, hands-on, best next step."],
    ["Burp Suite", "Use it on PortSwigger labs and your own apps."], ["Nmap + recon basics", "Own lab only."], ["Kali Linux lab", "Set up a vulnerable target (DVWA, Juice Shop)."],
    ["TryHackMe / HackTheBox paths", "Pre-Security, then Jr Penetration Tester."], ["Linux privilege escalation", "After TryHackMe basics."],
    ["Logs, SIEM, incident response basics", "Defensive side."], ["Container + K8s security (RBAC, image scanning, secrets)", "Ties the K8s project to security."], ["Security+ (concepts)", "Optional certificate."],
  ],
};
// Ticked on first sight only (INSERT OR IGNORE), so later un-ticking sticks.
const SEED = ["JavaScript", "TypeScript", "React", "Angular", "HTML", "CSS", "SQL", "REST APIs", "Git", "Agile", "C#", ".NET", "ASP.NET", "Blazor", "Node.js", "Express",
  "English", "Docker", "Vue", "Solidity", "Blockchain", "Security", "Azure DevOps", "OWASP Top 10", "Auth: JWT, sessions", "Applied crypto (Ed25519 signing, DIDs)"];
const seed = db.prepare("INSERT OR IGNORE INTO my_skills (skill, have) VALUES (?, 1)");
SEED.forEach((s) => seed.run(s));

const router = express.Router();
router.get("/mine", (req, res) => res.json({
  have: db.prepare("SELECT skill FROM my_skills WHERE have = 1").all().map((r) => r.skill),
  notes: NOTES, roadmap: ROADMAP,
}));
router.put("/mine", (req, res) => {
  const skill = String(req.body.skill || "").trim();
  if (!skill) return res.status(400).json({ error: "skill required" });
  db.prepare("INSERT INTO my_skills (skill, have) VALUES (?, ?) ON CONFLICT(skill) DO UPDATE SET have = excluded.have").run(skill, req.body.have ? 1 : 0);
  res.json({ success: true });
});
router.get("/", (req, res) => res.json(stats()));
// Fix a wrong junior guess.
router.put("/ads/:id", (req, res) => {
  db.prepare("UPDATE skill_ads SET junior = ? WHERE id = ?").run(req.body.junior ? 1 : 0, req.params.id);
  res.json({ success: true });
});
router.delete("/ads/:id", (req, res) => {
  db.prepare("DELETE FROM skill_ads WHERE id = ?").run(req.params.id);
  res.json({ success: true });
});

module.exports = { router, addAd, extractSkills, isJunior };

if (require.main === module) {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === "add") {
    console.log(JSON.stringify(addAd(require("fs").readFileSync(file || 0, "utf8"))));
  } else {
    const assert = require("assert");
    const has = (t, ...s) => s.forEach((k) => assert(extractSkills(t).includes(k), `${k} missing in "${t}"`));
    const not = (t, ...s) => s.forEach((k) => assert(!extractSkills(t).includes(k), `${k} wrongly found in "${t}"`));
    has("Experience with C#, .NET, ASP.NET Core and SQL Server.", "C#", ".NET", "ASP.NET", "SQL Server");
    has("JavaScript/TypeScript, React.js, Node.js, REST APIs, CI/CD, C++", "JavaScript", "TypeScript", "React", "Node.js", "REST APIs", "CI/CD", "C++");
    not("JavaScript and React Native", "Java", "React");
    not("Visit www.company.net, we go to market fast. Express yourself in ASP.NET", ".NET", "Golang");
    not("Excellent communication", "Excel");
    has("Python, Go, Rust", "Golang", "Python", "Rust");
    has("Yazılım geliştirmede Java ve Spring Boot, çevik metodolojiler", "Java", "Spring", "Agile");
    assert(isJunior("Junior Software Developer") && isJunior("New Grad 2026") && isJunior("Yeni mezun yazılımcı") && isJunior("Graduate Programme"));
    assert(!isJunior("You will mentor junior engineers and support junior developers") && isJunior("Junior developers wanted: junior engineer role"));
    assert(!isJunior("International team, internal tools, a graduate degree in CS, 5+ years"));
    console.log("skills.js OK");
  }
}
