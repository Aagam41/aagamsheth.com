#!/usr/bin/env node
/**
 * build.js
 * ---------------------------------------------------------------------------
 * Reads content/site.yaml + each section's content yaml file, renders each
 * entry through its Handlebars template, and assembles the final index.html.
 *
 * Run with: node scripts/build.js
 * (this runs automatically in GitHub Actions on every push — see
 *  .github/workflows/deploy.yml)
 * ---------------------------------------------------------------------------
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const yaml = require("js-yaml");
const Handlebars = require("handlebars");

// Cache of low-quality image placeholders (LQIP) keyed by source path.
const lqipCache = new Map();
function generateLqip(relPath) {
  if (lqipCache.has(relPath)) return lqipCache.get(relPath);
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) {
    console.warn("LQIP: missing file", relPath);
    const fallback = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>";
    lqipCache.set(relPath, fallback);
    return fallback;
  }
  const tmp = path.join("/tmp/opencode", "lqip_" + Buffer.from(relPath).toString("base64").replace(/[^a-z0-9]/gi, "") + ".jpg");
  try {
    // Keep original dimensions; very low quality -> real (but soft) image, not a smear.
    execFileSync("convert", [full, "-quality", "12", "-strip", "-blur", "0x1", tmp], { stdio: "ignore" });
    const buf = fs.readFileSync(tmp);
    if (!buf || buf.length < 100) throw new Error("empty lqip output");
    const uri = "data:image/jpeg;base64," + buf.toString("base64");
    lqipCache.set(relPath, uri);
    return uri;
  } catch (e) {
    console.warn("LQIP generation failed for", relPath, ":", e.message);
    const fallback = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>";
    lqipCache.set(relPath, fallback);
    return fallback;
  }
}

const ROOT = path.resolve(__dirname, "..");
const CONTENT_DIR = path.join(ROOT, "content");
const TEMPLATES_DIR = path.join(ROOT, "templates");
const OUTPUT_FILE = path.join(ROOT, "index.html");

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function readYaml(relPath) {
  const fullPath = path.join(ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Content file not found: ${relPath}`);
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  return yaml.load(raw);
}

// Email obfuscation: emits an inert anchor carrying the address split across
// data attributes, displayed in classic [at]/[dot] form. A few lines of JS in
// page.hbs assemble the real mailto: at runtime (the visible label keeps its
// [at]/[dot] form), so the plaintext address never appears in the static HTML.
// The yaml field accepts either the raw address or an already-obfuscated
// display string ("me [at] host [dot] com") — both normalize to the same output.
Handlebars.registerPartial(
  "navLinks",
  '{{#if linkClass}}<a class="{{linkClass}}" href="#top">Home</a>{{#each sections}}<a class="{{../linkClass}}" href="#{{this.id}}">{{this.title}}</a>{{/each}}{{else}}<a href="#top">Home</a>{{#each sections}}<a href="#{{this.id}}">{{this.title}}</a>{{/each}}{{/if}}'
);
Handlebars.registerHelper("webp", function (p) {
  return String(p || "").replace(/\\.[^.]+$/, ".webp");
});
Handlebars.registerHelper("fullRes", function (p) {
  return String(p || "").replace(/(\.[^.]+)$/, "-full$1");
});
Handlebars.registerHelper("lqip", function (p) {
  return generateLqip(String(p || ""));
});
Handlebars.registerHelper("emailParts", function (email) {
  const addr = String(email)
    .replace(/\s*\[\s*at\s*\]\s*/gi, "@")
    .replace(/\s*\[\s*dot\s*\]\s*/gi, ".");
  const [user, domain] = addr.split("@");
  if (!user || !domain || domain.includes(" ")) return new Handlebars.SafeString("");
  const display = `${user.replace(/\./g, " [dot] ")} [at] ${domain.replace(/\./g, " [dot] ")}`;
  return new Handlebars.SafeString(
    `<a class="js-email" href="#" data-user="${user}" data-domain="${domain}">${display}</a>`
  );
});

function readTemplate(templateDir, name) {
  const fullPath = path.join(ROOT, templateDir, `${name}.hbs`);
  if (!fs.existsSync(fullPath)) {
    throw new Error(
      `Template not found: ${templateDir}/${name}.hbs — check the "template:" field in your yaml file, or default_template in site.yaml`
    );
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  return Handlebars.compile(raw);
}

// Very small markdown-ish helper: turns **bold** and [text](url) into HTML.
// Kept intentionally minimal — this is not a full markdown parser, just
// enough to make yaml content files easy to write by hand.
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function mdToHtml(str) {
  if (!str) return "";
  // Support array descriptions (YAML lists) — each element becomes a bullet.
  if (Array.isArray(str)) {
    const items = str.map((s) => `<li>${inlineMd(String(s).replace(/^[-*]\s+/, ""))}</li>`).join("");
    return `<ul class="exp-bullets">${items}</ul>`;
  }
  const lines = String(str).split(/\n/);
  const blocks = [];
  let listItems = [];
  function flushList() {
    if (listItems.length) {
      blocks.push("<ul class=\"exp-bullets\">" + listItems.join("") + "</ul>");
      listItems = [];
    }
  }
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) { flushList(); continue; }
    const m = line.match(/^[-*]\s+(.+)$/);
    if (m) {
      listItems.push(`<li>${inlineMd(m[1])}</li>`);
    } else {
      flushList();
      blocks.push(`<p class="exp-para">${inlineMd(line)}</p>`);
    }
  }
  flushList();
  return blocks.join("");
}

function inlineMd(str) {
  const linkStash = [];
  let working = String(str).replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, label, url) => {
    const token = `\u0000LINK${linkStash.length}\u0000`;
    linkStash.push(
      `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`
    );
    return token;
  });
  let out = escapeHtml(working);
  out = out.replace(/\u0000LINK(\d+)\u0000/g, (m, idx) => linkStash[Number(idx)]);
  out = out.replace(/==([^=]+)==/g, "<strong class=\"highlight\">$1</strong>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_]+)__/g, "<u>$1</u>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return out;
}

function formatDateLabel(dateStr) {
  if (!dateStr) return "";
  const d = new Date(dateStr + "T00:00:00");
  if (isNaN(d.getTime())) return dateStr;
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  return `${months[d.getMonth()]} ${d.getFullYear()}`;
}

function sortEntries(entries, sortMode) {
  if (sortMode !== "date") return entries; // manual = yaml order, untouched
  return [...entries].sort((a, b) => {
    const da = a.date ? new Date(a.date) : new Date(0);
    const db = b.date ? new Date(b.date) : new Date(0);
    return db - da; // newest first
  });
}

// -----------------------------------------------------------------------------
// Per-entry field prep: adds computed fields (dateLabel, textHtml, authorsHtml)
// that templates rely on, without requiring the yaml author to write HTML.
// -----------------------------------------------------------------------------

function prepEntry(entry) {
  const prepped = { ...entry };
  if (entry.date) {
    prepped.dateLabel = formatDateLabel(entry.date);
    const d = new Date(entry.date + "T00:00:00");
    if (!isNaN(d.getTime())) {
      prepped.dateLabelShort = `${d.getMonth() + 1}/${String(d.getFullYear()).slice(-2)}.`;
    }
  }
  if (entry.text) prepped.textHtml = mdToHtml(entry.text);
  if (entry.description) prepped.descriptionHtml = mdToHtml(entry.description);
  if (entry.authors) {
    prepped.authorsHtml = entry.authors.map((a) => inlineMd(a)).join(", ");
  }
  if (entry.items && Array.isArray(entry.items)) {
    prepped.itemsJoined = entry.items.join(", ");
  }
  // Resolve a video URL from the entry's links (if any) for the mini player.
  if (Array.isArray(entry.links)) {
    const videoLink = entry.links.find((l) => {
      const url = String(l.url || "");
      return /youtube|youtu\.be|vimeo|\.mp4(\?|$)/i.test(url);
    });
    if (videoLink) {
      const url = String(videoLink.url);
      let embed = url;
      const yt = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
      if (yt) embed = "https://www.youtube.com/embed/" + yt[1] + "?autoplay=1";
      const vm = url.match(/vimeo\.com\/(\d+)/);
      if (vm) embed = "https://player.vimeo.com/video/" + vm[1] + "?autoplay=1";
      prepped.videoUrl = embed;
    }
  }
  return prepped;
}

// -----------------------------------------------------------------------------
// Main build
// -----------------------------------------------------------------------------

function build() {
  console.log("Building site...");

  const siteConfig = readYaml("content/site.yaml");
  const { site, header, sections } = siteConfig;

  if (!sections || !Array.isArray(sections)) {
    throw new Error("content/site.yaml must define a 'sections' list.");
  }

  const renderedSections = [];

  for (const section of sections) {
    if (section.enabled === false) continue;

    if (!section.content_file || !section.template_dir) {
      throw new Error(
        `Section "${section.id}" is missing content_file or template_dir in site.yaml`
      );
    }

    let entries = readYaml(section.content_file);
    if (!Array.isArray(entries)) {
      throw new Error(`${section.content_file} must contain a YAML list ("- ..." entries).`);
    }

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

    entries = sortEntries(entries, section.sort);

    // Group consecutive entries sharing an org under one company header
    // (LinkedIn company-page style). The first entry of each run renders
    // the org name + logo; subsequent ones render as plain roles.
    let prevOrg = null;
    const htmlParts = entries.map((entry) => {
      const templateName = entry.template || section.default_template;
      const renderFn = readTemplate(section.template_dir, templateName);
      const prepped = prepEntry(entry);
      prepped.companyHeader = !!prepped.org && prepped.org !== prevOrg;
      prevOrg = prepped.org || prevOrg;
      return renderFn(prepped);
    });

    const isListSection = ["news"].includes(section.id);
    const bodyHtml = isListSection
      ? `<ul class="entry-list">\n${htmlParts.join("\n")}\n</ul>`
      : htmlParts.join("\n");

    renderedSections.push({
      id: section.id,
      title: section.title,
      html: bodyHtml,
    });
  }

  // Prep header links / bio text through the same mini-markdown helper.
  // tagline may be a single string or a list — each list item becomes its own
  // <p> paragraph inside the hero-intro block.
  const taglineParts = Array.isArray(header.tagline)
    ? header.tagline
    : [header.tagline].filter(Boolean);
  const preppedHeader = {
    ...header,
    tagline: Array.isArray(header.tagline)
      ? taglineParts.map((t) => `<p>${mdToHtml(t)}</p>`).join("")
      : mdToHtml(header.tagline || ""),
  };
  preppedHeader.taglineHtml = preppedHeader.tagline;

  const pageTemplateSrc = fs.readFileSync(
    path.join(TEMPLATES_DIR, "page.hbs"),
    "utf8"
  );
  const pageTemplate = Handlebars.compile(pageTemplateSrc);

  // Inline the compiled (minified) stylesheet so the page renders without a
  // render-blocking CSS request on slow networks.
  const cssPath = path.join(ROOT, "assets", "css", "style.css");
  const inlinedCss = fs.existsSync(cssPath)
    ? fs.readFileSync(cssPath, "utf8")
    : "";

  const html = pageTemplate({
    site,
    header: {
      ...header,
      tagline: preppedHeader.taglineHtml,
    },
    sections: renderedSections,
    currentYear: new Date().getFullYear(),
    css: inlinedCss,
  });

  // Minify the final HTML to reduce transfer size on slow networks.
  const minified = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/>\s+</g, "><")
    .trim();
  fs.writeFileSync(OUTPUT_FILE, minified, "utf8");
  console.log(`Built index.html (${renderedSections.length} sections).`);
}

try {
  build();
} catch (err) {
  console.error("BUILD FAILED:", err.message);
  process.exit(1);
}
