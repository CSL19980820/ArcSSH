import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CRAWLER_ALLOWLIST, ROUTES, SITE_INFO, resolveBaseUrl, routeHref } from "../src/config/site-meta.mjs";
import { escapeHtml, parseChangelog, renderChangelogPageBody } from "../src/lib/changelog.mjs";
import { render404Page, renderLandingPage, renderPage } from "../src/lib/layout.mjs";
import { buildZhCorePages } from "../src/content/zh-core.mjs";
import { buildZhEvalOpsPages } from "../src/content/zh-eval-ops.mjs";
import { buildEnCorePages } from "../src/content/en-core.mjs";
import { buildEnEvalOpsPages } from "../src/content/en-eval-ops.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEBSITE_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEBSITE_DIR, "..");
const DIST_DIR = path.join(WEBSITE_DIR, "dist");

function stripTags(html) {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function buildSearchRecords(lang, pages) {
  const records = [];
  for (const page of pages) {
    const route = ROUTES.find((r) => r.id === page.id);
    const pageUrl = routeHref(lang, route?.slug ?? "");
    records.push({
      lang,
      url: pageUrl,
      title: page.navTitle || page.title,
      pageTitle: page.title,
      section: "",
      summary: page.lead,
      keywords: page.description
    });

    const secRegex = /<h2\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2\b|$)/gi;
    let match;
    while ((match = secRegex.exec(page.bodyHtml)) !== null) {
      const secId = match[1];
      const secTitle = stripTags(match[2]).replace(/#$/, "").trim();
      const snippet = stripTags(match[3]).slice(0, 150);
      if (secId && secTitle) {
        records.push({
          lang,
          url: `${pageUrl}#${secId}`,
          title: secTitle,
          pageTitle: page.navTitle || page.title,
          section: page.category,
          summary: snippet || page.description,
          keywords: `${page.title} ${secTitle}`
        });
      }
    }
  }
  return records;
}

function buildLlmsTxt({ version, baseUrl, zhPages, enPages, releases }) {
  const latestRel = releases[0];
  const lines = [
    `# ArcSSH`,
    "",
    `> ArcSSH (v${version}, Apache-2.0) is a lightweight cross-platform SSH / SFTP client, millisecond large-log viewer, agentless server telemetry workbench, and 7-layer fail-closed SSH MCP gateway powered by Go, Wails v2, and React 19.`,
    "",
    "## Verified Engineering Facts",
    `- Version: v${version}`,
    `- License: ${SITE_INFO.licenseName} (${SITE_INFO.licenseUrl})`,
    `- Platforms: Windows (amd64 / arm64 installer & portable ZIP), macOS Universal (.dmg / .zip), Linux (.deb / .rpm / .AppImage), Android Universal (.apk, 16 KB ELF aligned; no iOS client yet)`,
    `- Measured Baselines: v0.11.0 Win x64 installer 13.86 MB (ARM64 12.87 MB), 218 ms cold paint, 18-22 ms terminal echo, 7 ms SFTP initial load; v0.12.0 50 MB SFTP net.Pipe 0.27 ms smart open, 47.85 ms streaming search, 27.04 ms exact line jump`,
    `- AI & MCP Safety: Standalone dual-mode arcssh-mcp with 16 tools (10 read-only, 6 governed exec/relay), 7-layer fail-closed pipeline, bounded POSIX lexical risk classifier, single-entry online/offline fallback, 8-client setup, and zero-bundle ACP for 7 local CLI agents`,
    `- Known Boundaries: No iOS/iPadOS app, no built-in RDP/VNC/Mosh/Serial/Telnet protocols, no third-party plugin marketplace, and single-user multi-device E2EE sync rather than commercial team RBAC`,
    ...(latestRel ? [`- Latest Release: v${latestRel.version} (${latestRel.date || "undated"})`] : []),
    "",
    "## English Documentation",
    ...enPages.map((p) => {
      const r = ROUTES.find((x) => x.id === p.id);
      return `- [${p.title}](${baseUrl}${routeHref("en", r?.slug ?? "")}): ${p.description}`;
    }),
    "",
    "## 简体中文文档 (Simplified Chinese)",
    ...zhPages.map((p) => {
      const r = ROUTES.find((x) => x.id === p.id);
      return `- [${p.title}](${baseUrl}${routeHref("zh", r?.slug ?? "")}): ${p.description}`;
    }),
    "",
    "## Canonical Machine Files",
    `- Sitemap: ${baseUrl}/sitemap.xml`,
    `- Robots: ${baseUrl}/robots.txt`,
    `- Repository: ${SITE_INFO.repoUrl}`,
    `- Releases: ${SITE_INFO.releasesUrl}`,
    `- Security Policy: mailto:${SITE_INFO.securityEmail}`,
    ""
  ];
  return lines.join("\n");
}

function buildRobotsTxt(baseUrl) {
  const lines = [
    "# ArcSSH Documentation Robots Policy",
    "# Explicitly allows search engines and AI answer-engine crawlers.",
    ""
  ];
  for (const ua of CRAWLER_ALLOWLIST) {
    lines.push(`User-agent: ${ua}`);
    lines.push("Allow: /");
    lines.push("");
  }
  lines.push("User-agent: *");
  lines.push("Allow: /");
  lines.push("");
  lines.push(`Sitemap: ${baseUrl}/sitemap.xml`);
  lines.push("");
  return lines.join("\n");
}

function buildSitemapXml({ baseUrl, lastMod }) {
  const urlEntries = ROUTES.flatMap((route) => {
    const zhHref = `${baseUrl}${routeHref("zh", route.slug)}`;
    const enHref = `${baseUrl}${routeHref("en", route.slug)}`;
    const links = [
      `    <xhtml:link rel="alternate" hreflang="zh-CN" href="${escapeHtml(zhHref)}" />`,
      `    <xhtml:link rel="alternate" hreflang="en" href="${escapeHtml(enHref)}" />`,
      `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeHtml(enHref)}" />`
    ].join("\n");

    const priority = route.id === "home" ? "1.0" : route.id === "compare" || route.id === "mcp-governance" ? "0.9" : "0.8";
    return [zhHref, enHref].map(
      (loc) => `  <url>
    <loc>${escapeHtml(loc)}</loc>
    <lastmod>${escapeHtml(lastMod)}</lastmod>
    <priority>${priority}</priority>
${links}
  </url>`
    );
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urlEntries.join("\n")}
</urlset>
`;
}

async function writeFileEnsuringDir(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

async function main() {
  const startNs = process.hrtime.bigint();
  const baseUrl = resolveBaseUrl();

  const [rawVersion, rawChangelog, rawCss, rawJs] = await Promise.all([
    fs.readFile(path.join(REPO_ROOT, "VERSION"), "utf8"),
    fs.readFile(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8"),
    fs.readFile(path.join(WEBSITE_DIR, "src", "styles", "site.css"), "utf8"),
    fs.readFile(path.join(WEBSITE_DIR, "src", "scripts", "site.js"), "utf8")
  ]);

  const version = rawVersion.trim().replace(/^v/, "") || "0.14.0";
  const releases = parseChangelog(rawChangelog);
  const lastMod = releases.find((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date))?.date || new Date().toISOString().slice(0, 10);

  const zhChangelogRendered = renderChangelogPageBody(releases, "zh");
  const enChangelogRendered = renderChangelogPageBody(releases, "en");

  const zhChangelogPage = {
    id: "changelog",
    category: "选型与演进",
    eyebrow: "单源驱动发布历史",
    title: "更新日志 (CHANGELOG)",
    navTitle: "更新日志",
    lead: "直接解析仓库根目录 CHANGELOG.md 自动生成，完整追踪 ArcSSH 每个版本的引擎性能、安全加固与交互迭代。",
    description: `ArcSSH v${version} 及历史版本更新日志，单源同步自仓库 CHANGELOG.md。`,
    bodyHtml: zhChangelogRendered.html,
    toc: zhChangelogRendered.toc
  };

  const enChangelogPage = {
    id: "changelog",
    category: "Evaluation & Releases",
    eyebrow: "Single-Source Release History",
    title: "Changelog",
    navTitle: "Changelog",
    lead: "Generated directly from the repository root CHANGELOG.md, tracking every ArcSSH release milestone.",
    description: `Release notes for ArcSSH v${version} and earlier milestones, synced directly from CHANGELOG.md.`,
    bodyHtml: enChangelogRendered.html,
    toc: enChangelogRendered.toc
  };

  const zhMap = new Map(
    [...buildZhCorePages({ version, baseUrl }), ...buildZhEvalOpsPages({ version, baseUrl }), zhChangelogPage].map((p) => [p.id, p])
  );
  const enMap = new Map(
    [...buildEnCorePages({ version, baseUrl }), ...buildEnEvalOpsPages({ version, baseUrl }), enChangelogPage].map((p) => [p.id, p])
  );

  const zhPages = ROUTES.map((r) => zhMap.get(r.id)).filter(Boolean);
  const enPages = ROUTES.map((r) => enMap.get(r.id)).filter(Boolean);

  await fs.rm(DIST_DIR, { recursive: true, force: true });
  await fs.mkdir(DIST_DIR, { recursive: true });

  const tasks = [
    writeFileEnsuringDir(path.join(DIST_DIR, "assets", "style.css"), rawCss),
    writeFileEnsuringDir(path.join(DIST_DIR, "assets", "site.js"), rawJs),
    writeFileEnsuringDir(
      path.join(DIST_DIR, "assets", "search-index.json"),
      JSON.stringify([...buildSearchRecords("zh", zhPages), ...buildSearchRecords("en", enPages)])
    ),
    writeFileEnsuringDir(path.join(DIST_DIR, "index.html"), renderLandingPage({ version, baseUrl })),
    writeFileEnsuringDir(path.join(DIST_DIR, "404.html"), render404Page({ version })),
    writeFileEnsuringDir(path.join(DIST_DIR, "robots.txt"), buildRobotsTxt(baseUrl)),
    writeFileEnsuringDir(path.join(DIST_DIR, "llms.txt"), buildLlmsTxt({ version, baseUrl, zhPages, enPages, releases })),
    writeFileEnsuringDir(path.join(DIST_DIR, "sitemap.xml"), buildSitemapXml({ baseUrl, lastMod }))
  ];

  const writtenPages = [];
  for (const [lang, pages] of [
    ["zh", zhPages],
    ["en", enPages]
  ]) {
    for (const page of pages) {
      const route = ROUTES.find((r) => r.id === page.id);
      const relPath = route?.slug ? path.join(lang, route.slug, "index.html") : path.join(lang, "index.html");
      const outPath = path.join(DIST_DIR, relPath);
      const html = renderPage({ lang, page, allPages: pages, version, baseUrl });
      tasks.push(writeFileEnsuringDir(outPath, html));
      writtenPages.push(`/${relPath.replace(/\\/g, "/")}`);
    }
  }

  await Promise.all(tasks);

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  console.log(`ArcSSH website built in ${elapsedMs.toFixed(1)} ms (version=${version}, releases=${releases.length}, pages=${writtenPages.length + 2})`);
  for (const p of writtenPages) {
    console.log(`  - ${p}`);
  }
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exitCode = 1;
});
