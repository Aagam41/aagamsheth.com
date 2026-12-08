#!/usr/bin/env node
/**
 * generate-cv.js
 * ---------------------------------------------------------------------------
 * Generates assets/files/aagamsheth-cv.pdf from the site's YAML content using
 * a LaTeX template (templates/cv.tex.hbs) compiled with pdflatex.
 *
 * Section order follows content/site.yaml so the CV always matches the site.
 *
 * Run with: node scripts/generate-cv.js
 * ---------------------------------------------------------------------------
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const yaml = require("js-yaml");
const Handlebars = require("handlebars");

const ROOT = path.resolve(__dirname, "..");
const CONTENT_DIR = path.join(ROOT, "content");
const TEMPLATES_DIR = path.join(ROOT, "templates");
const OUTPUT_PDF = path.join(ROOT, "assets", "files", "aagamsheth-cv.pdf");
const TMP_DIR = path.join("/tmp", "opencode", "cv-build");

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function readYaml(relPath) {
  const fullPath = path.join(ROOT, relPath);
  if (!fs.existsSync(fullPath)) throw new Error(`Content file not found: ${relPath}`);
  return yaml.load(fs.readFileSync(fullPath, "utf8"));
}

// Recursively remove elements where cv === false from a data tree.
// Handles arrays (filters out elements) and objects (removes cv key, recurses).
function filterCvFalse(obj) {
  if (Array.isArray(obj)) {
    return obj
      .filter((item) => !(item && typeof item === "object" && item.cv === false))
      .map((item) => filterCvFalse(item));
  }
  if (obj && typeof obj === "object") {
    const result = {};
    for (const [key, value] of Object.entries(obj)) {
      if (key === "cv") continue; // skip the cv flag itself
      result[key] = filterCvFalse(value);
    }
    return result;
  }
  return obj;
}

function latexEscape(str) {
  if (str == null) return "";
  return String(str)
    .replace(/·/g, " - ")
    .replace(/—/g, "---")
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/&/g, "\\&")
    .replace(/%/g, "\\%")
    .replace(/\$/g, "\\$")
    .replace(/#/g, "\\#")
    .replace(/_/g, "\\_")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}");
}

function texBold(str) {
  if (str == null) return "";
  if (Array.isArray(str)) {
    return str.map((s) => texBold(s)).join(" ");
  }
  // Handle ==highlight== before escaping (it's our custom syntax)
  let working = String(str);
  // Escape LaTeX first, but preserve == markers
  const escaped = latexEscape(working);
  // Convert ==text== to accent-colored bold
  let out = escaped.replace(/==(.+?)==/g, "\\textcolor{accent}{\\textbf{$1}}");
  // Convert **text** to bold
  out = out.replace(/\*\*(.+?)\*\*/g, "\\textbf{$1}");
  // Convert *text* to italic (single asterisks remaining)
  out = out.replace(/\*(.+?)\*/g, "\\textit{$1}");
  return out;
}

function formatDateLabel(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  if (isNaN(d.getTime())) return dateStr;
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${months[d.getMonth()]} ${d.getFullYear()}`;
}

function prepEntry(entry) {
  const prepped = { ...entry };
  if (entry.date) prepped.dateLabel = formatDateLabel(entry.date);
  if (entry.description) {
    if (Array.isArray(entry.description)) {
      prepped.descriptionIsArray = true;
      prepped.descriptionItems = entry.description.map((d) => texBold(d));
    } else {
      prepped.descriptionTex = texBold(entry.description);
    }
  }
  if (entry.authors) prepped.authorsTex = entry.authors.map((a) => texBold(a)).join(", ");
  if (entry.items && Array.isArray(entry.items)) prepped.itemsTex = entry.items.map((i) => latexEscape(i)).join(", ");
  if (entry.context) prepped.contextTex = latexEscape(entry.context);
  if (entry.degree) prepped.degreeTex = texBold(entry.degree);
  if (entry.detail) prepped.detailTex = latexEscape(entry.detail);
  if (entry.title) prepped.titleTex = texBold(entry.title);
  if (entry.institution) prepped.institutionTex = latexEscape(entry.institution);
  if (entry.org) prepped.orgTex = latexEscape(entry.org);
  if (entry.role) prepped.roleTex = latexEscape(entry.role);
  if (entry.issuer) prepped.issuerTex = latexEscape(entry.issuer);
  if (entry.venue) prepped.venueTex = latexEscape(entry.venue);
  if (entry.category) prepped.categoryTex = latexEscape(entry.category);
  if (entry.dates) prepped.datesTex = latexEscape(entry.dates);
  if (entry.dates_label) prepped.datesLabelTex = latexEscape(entry.dates_label);
  if (entry.tagline) prepped.taglineTex = texBold(entry.tagline);
  return prepped;
}

// Register helpers
Handlebars.registerHelper("tex", (s) => new Handlebars.SafeString(latexEscape(s)));
Handlebars.registerHelper("texBold", (s) => new Handlebars.SafeString(texBold(s)));
Handlebars.registerHelper("eq", (a, b) => a === b);
Handlebars.registerHelper("cleanURL", function (url) {
  const cleaned = String(url)
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "");

  return new Handlebars.SafeString(cleaned);
});
Handlebars.registerHelper("or", function (...args) {
  args.pop(); // Remove Handlebars options argument
  return args.some(Boolean);
});

// Map site section id -> CV block type
const CV_SECTION_MAP = {
  education: "education",
  publications: "publications",
  research: "research",
  projects: "research",
  "engineering-oss": "engineering",
  experience: "experience",
  skills: "skills",
  certificates: "certifications",
};

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------

function generate() {
  console.log("Generating CV PDF...");

  const rawSiteConfig = readYaml("content/site.yaml");
  const siteConfig = filterCvFalse(rawSiteConfig);
  const { site, header, sections } = siteConfig;

  if (!sections || !Array.isArray(sections)) {
    throw new Error("content/site.yaml must define a 'sections' list.");
  }

  // Load + prep each CV-relevant section's entries in site order
  const sectionData = {};
  function loadSection(id) {
    const sec = sections.find((s) => s.id === id);
    if (!sec || sec.enabled === false) return null;
    let entries = readYaml(sec.content_file);
    entries = filterCvFalse(entries);
    if (!Array.isArray(entries)) return null;
    // Flatten org-rooted experience entries (org -> roles[]) into flat role entries
    if (entries.length > 0 && entries[0].roles) {
      const flat = [];
      for (const org of entries) {
        for (const role of (org.roles || [])) {
          flat.push({ ...role, org: org.org, org_url: org.org_url, logo: org.logo, location: org.location });
        }
      }
      entries = flat;
    }
    entries = entries.filter((e) => e.cv !== false);
    // Group consecutive entries sharing an org (companyHeader flag)
    let prevOrg = null;
    entries = entries.map((entry) => {
      const prepped = prepEntry(entry);
      prepped.companyHeader = !!prepped.org && prepped.org !== prevOrg;
      prevOrg = prepped.org || prevOrg;
      return prepped;
    });
    return { id: sec.id, title: sec.title, entries };
  }

  // Cache loaded data by id
  const cache = {};
  for (const id of Object.keys(CV_SECTION_MAP)) {
    cache[id] = loadSection(id);
  }

  // Build cvBlocks in site.yaml order
  const cvBlocks = [];
  for (const sec of sections) {
    if (sec.enabled === false) continue;
    const type = CV_SECTION_MAP[sec.id];
    if (!type) continue;
    const data = cache[sec.id];
    if (!data || !data.entries || data.entries.length === 0) continue;
    cvBlocks.push({ id: sec.id, title: sec.title, type, entries: data.entries });
  }

  // Tagline
  const taglineParts = Array.isArray(header.tagline)
    ? header.tagline
    : [header.tagline].filter(Boolean);
  const taglineTex = taglineParts.map((t) => texBold(t)).join(" ");

  // Email link
  const emailLinkTex = `\\href{mailto:${header.email}}{\\underline{${header.email}}}`;

  const templateSrc = fs.readFileSync(path.join(TEMPLATES_DIR, "cv.tex.hbs"), "utf8");
  const template = Handlebars.compile(templateSrc);

  const tex = template({
    site,
    header: { ...header, taglineTex, emailLinkTex },
    cvBlocks,
  });

  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
  const texFile = path.join(TMP_DIR, "aagamsheth-cv.tex");
  fs.writeFileSync(texFile, tex, "utf8");

  // Compile with pdflatex (run twice for proper layout)
  for (let i = 0; i < 2; i++) {
    try {
      execFileSync("pdflatex", ["-interaction=nonstopmode", "-output-directory", path.dirname(OUTPUT_PDF), texFile], {
        stdio: "pipe",
        cwd: TMP_DIR,
      });
    } catch (e) {
      if (!fs.existsSync(OUTPUT_PDF)) {
        console.error("pdflatex failed:", e.stderr ? e.stderr.toString().slice(-500) : e.message);
        throw e;
      }
    }
  }

  if (!fs.existsSync(OUTPUT_PDF)) {
    throw new Error("CV PDF was not generated.");
  }

  // Clean up intermediate files
  const base = path.basename(OUTPUT_PDF, ".pdf");
  const outDir = path.dirname(OUTPUT_PDF);
  for (const ext of [".aux", ".log", ".out", ".toc", ".fls", ".fdb_latexmk"]) {
    const f = path.join(outDir, base + ext);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  console.log(`Generated CV PDF: ${path.relative(ROOT, OUTPUT_PDF)}`);
}

try {
  generate();
} catch (err) {
  console.error("CV GENERATION FAILED:", err.message);
  process.exit(1);
}
