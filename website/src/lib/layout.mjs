import { NAV_GROUPS, ROUTES, SITE_INFO, TOP_NAV, routeHref } from "../config/site-meta.mjs";
import { escapeHtml } from "./changelog.mjs";

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1d4ed8"/><path d="M8 22L16 8l8 14h-3.4l-4.6-8.2L11.4 22H8zm5.3-3.2h5.4l1.3 2.4h-8l1.3-2.4z" fill="#fff"/></svg>`;
const BRAND_SVG = `<svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#1d4ed8"/><path d="M8 22L16 8l8 14h-3.4l-4.6-8.2L11.4 22H8zm5.3-3.2h5.4l1.3 2.4h-8l1.3-2.4z" fill="#fff"/></svg>`;

const THEME_INIT_SCRIPT = `<script>(function(){try{var s=localStorage.getItem("arcssh-docs-theme");var m=window.matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.setAttribute("data-theme",s||(m?"dark":"light"));}catch(e){}})();</script>`;

export function extractHeadings(html) {
  const headings = [];
  const regex = /<h([23])\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const level = Number(match[1]);
    const id = match[2];
    const text = match[3]
      .replace(/<a\b[^>]*class="heading-anchor"[^>]*>[\s\S]*?<\/a>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (id && text) {
      headings.push({ id, title: text, level });
    }
  }
  return headings;
}

export function codeBlock(langLabel, code, copyLabel = "Copy") {
  return `<div class="code-block">
    <div class="code-header">
      <span>${escapeHtml(langLabel)}</span>
      <button type="button" class="copy-btn" data-copy-code>${escapeHtml(copyLabel)}</button>
    </div>
    <pre><code>${escapeHtml(code.trim())}</code></pre>
  </div>`;
}

function serializeJsonLd(obj) {
  return JSON.stringify(obj, null, 2).replace(/<\//g, "<\\/");
}

function renderSidebar(lang, currentId) {
  const groups = NAV_GROUPS[lang] || [];
  return groups
    .map((group) => {
      const items = group.items
        .map((item) => {
          const route = ROUTES.find((r) => r.id === item.id);
          const href = routeHref(lang, route?.slug ?? "");
          const cls = item.id === currentId ? ` class="is-active" aria-current="page"` : "";
          return `<li class="nav-item"><a href="${escapeHtml(href)}"${cls}>${escapeHtml(item.label)}</a></li>`;
        })
        .join("\n");
      return `
        <section class="nav-group" aria-label="${escapeHtml(group.label)}">
          <h2 class="nav-group-title">${escapeHtml(group.label)}</h2>
          <ul class="nav-list">
            ${items}
          </ul>
        </section>
      `;
    })
    .join("\n");
}

function renderPager(lang, currentId, allPages) {
  const idx = ROUTES.findIndex((r) => r.id === currentId);
  if (idx < 0) return "";
  const prevRoute = idx > 0 ? ROUTES[idx - 1] : null;
  const nextRoute = idx < ROUTES.length - 1 ? ROUTES[idx + 1] : null;
  const prevPage = prevRoute ? allPages.find((p) => p.id === prevRoute.id) : null;
  const nextPage = nextRoute ? allPages.find((p) => p.id === nextRoute.id) : null;
  const isZh = lang === "zh";

  const prevHtml = prevPage
    ? `<a class="pager-link prev" href="${escapeHtml(routeHref(lang, prevRoute.slug))}">
        <span class="pager-dir">${isZh ? "← 上一篇" : "← Previous"}</span>
        <span class="pager-title">${escapeHtml(prevPage.navTitle || prevPage.title)}</span>
      </a>`
    : "";

  const nextHtml = nextPage
    ? `<a class="pager-link next" href="${escapeHtml(routeHref(lang, nextRoute.slug))}">
        <span class="pager-dir">${isZh ? "下一篇 →" : "Next →"}</span>
        <span class="pager-title">${escapeHtml(nextPage.navTitle || nextPage.title)}</span>
      </a>`
    : "";

  if (!prevHtml && !nextHtml) return "";
  return `<nav class="pager" aria-label="${isZh ? "上下页导航" : "Pagination"}">${prevHtml}${nextHtml}</nav>`;
}

export function renderPage({
  lang,
  page,
  allPages,
  version,
  baseUrl
}) {
  const isZh = lang === "zh";
  const route = ROUTES.find((r) => r.id === page.id);
  const slug = route?.slug ?? "";
  const canonicalPath = routeHref(lang, slug);
  const canonicalUrl = `${baseUrl}${canonicalPath}`;
  const zhUrl = `${baseUrl}${routeHref("zh", slug)}`;
  const enUrl = `${baseUrl}${routeHref("en", slug)}`;
  const altHref = routeHref(isZh ? "en" : "zh", slug);
  const toc = page.toc && page.toc.length > 0 ? page.toc : extractHeadings(page.bodyHtml);
  const fullTitle = page.id === "home"
    ? `${page.title} | ArcSSH v${version}`
    : `${page.title} — ArcSSH Docs`;

  const jsonLdScripts = (page.jsonLd || [])
    .map((schema) => `<script type="application/ld+json">\n${serializeJsonLd(schema)}\n</script>`)
    .join("\n  ");

  const topNavHtml = (TOP_NAV[lang] || [])
    .map((item) => {
      const r = ROUTES.find((x) => x.id === item.id);
      const href = routeHref(lang, r?.slug ?? "");
      const active = item.id === page.id ? " is-active" : "";
      return `<a class="header-link${active}" href="${escapeHtml(href)}">${escapeHtml(item.label)}</a>`;
    })
    .join("\n        ");

  const tocHtml = toc.length > 0
    ? `<aside class="toc" aria-label="${isZh ? "本页目录" : "On this page"}">
        <h2 class="toc-title">${isZh ? "本页目录" : "On this page"}</h2>
        <ul class="toc-list">
          ${toc
            .map(
              (item) =>
                `<li${item.level === 3 ? ` class="is-sub"` : ""}><a href="#${escapeHtml(item.id)}">${escapeHtml(item.title)}</a></li>`
            )
            .join("\n          ")}
        </ul>
      </aside>`
    : `<aside class="toc" aria-hidden="true"></aside>`;

  const faviconDataUri = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;

  return `<!DOCTYPE html>
<html lang="${isZh ? "zh-CN" : "en"}" data-search-index="/assets/search-index.json">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(fullTitle)}</title>
  <meta name="description" content="${escapeHtml(page.description)}" />
  <meta name="robots" content="index, follow" />
  <link rel="icon" type="image/svg+xml" href="${escapeHtml(faviconDataUri)}" />
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />
  <link rel="alternate" hreflang="zh-CN" href="${escapeHtml(zhUrl)}" />
  <link rel="alternate" hreflang="en" href="${escapeHtml(enUrl)}" />
  <link rel="alternate" hreflang="x-default" href="${escapeHtml(enUrl)}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="ArcSSH" />
  <meta property="og:title" content="${escapeHtml(fullTitle)}" />
  <meta property="og:description" content="${escapeHtml(page.description)}" />
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
  <meta property="og:locale" content="${isZh ? "zh_CN" : "en_US"}" />
  <meta name="twitter:card" content="summary" />
  <meta name="twitter:title" content="${escapeHtml(fullTitle)}" />
  <meta name="twitter:description" content="${escapeHtml(page.description)}" />
  ${THEME_INIT_SCRIPT}
  <link rel="stylesheet" href="/assets/style.css" />
  ${jsonLdScripts}
</head>
<body>
  <a class="skip-link" href="#main-content">${isZh ? "跳到正文" : "Skip to content"}</a>
  <header class="site-header">
    <div class="header-inner">
      <div class="header-left">
        <button type="button" class="btn-icon menu-toggle" data-menu-toggle aria-expanded="false" aria-label="${isZh ? "切换菜单" : "Toggle navigation"}">☰</button>
        <a class="brand-link" href="${escapeHtml(routeHref(lang, ""))}">
          ${BRAND_SVG}
          <span>ArcSSH</span>
        </a>
        <span class="brand-badge">v${escapeHtml(version)}</span>
      </div>
      <nav class="header-nav" aria-label="${isZh ? "主导航" : "Primary navigation"}">
        ${topNavHtml}
      </nav>
      <div class="header-actions">
        <button type="button" class="btn-search" data-search-open aria-label="${isZh ? "搜索文档" : "Search docs"}">
          <span>${isZh ? "搜索" : "Search"}</span>
          <kbd>Ctrl+K</kbd>
        </button>
        <a class="lang-switch" href="${escapeHtml(altHref)}" hreflang="${isZh ? "en" : "zh-CN"}">${isZh ? "English" : "简体中文"}</a>
        <button type="button" class="btn-icon" data-theme-toggle aria-pressed="false">${isZh ? "深色" : "Dark"}</button>
        <a class="btn-icon" href="${escapeHtml(SITE_INFO.repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub</a>
      </div>
    </div>
  </header>

  <div class="site-shell">
    <aside class="sidebar" data-sidebar aria-label="${isZh ? "文档目录" : "Documentation sidebar"}">
      ${renderSidebar(lang, page.id)}
    </aside>

    <main id="main-content" class="doc-main">
      <nav class="breadcrumbs" aria-label="${isZh ? "面包屑" : "Breadcrumb"}">
        <a href="${escapeHtml(routeHref(lang, ""))}">ArcSSH</a>
        <span>/</span>
        <span>${escapeHtml(page.category)}</span>
        ${page.id === "home" ? "" : `<span>/</span><span>${escapeHtml(page.navTitle || page.title)}</span>`}
      </nav>
      <header class="doc-header">
        <div class="doc-eyebrow">${escapeHtml(page.eyebrow || page.category)}</div>
        <h1 class="doc-title">${escapeHtml(page.title)}</h1>
        <p class="doc-lead">${escapeHtml(page.lead)}</p>
      </header>
      <article class="doc-body">
        ${page.bodyHtml}
      </article>
      ${renderPager(lang, page.id, allPages)}
    </main>

    ${tocHtml}
  </div>

  <footer class="site-footer">
    <div class="footer-inner">
      <div>ArcSSH v${escapeHtml(version)} · ${isZh ? "基于 Apache-2.0 协议开源" : "Open source under Apache-2.0"} · Go + Wails v2 + React</div>
      <div class="footer-links">
        <a href="${escapeHtml(SITE_INFO.releasesUrl)}" target="_blank" rel="noopener noreferrer">${isZh ? "下载安装包" : "Releases"}</a>
        <a href="/llms.txt">llms.txt</a>
        <a href="/sitemap.xml">sitemap.xml</a>
        <a href="${escapeHtml(routeHref(lang, "troubleshooting"))}#security-reporting">${isZh ? "安全报告" : "Security"}</a>
      </div>
    </div>
  </footer>

  <div class="search-backdrop" data-search-modal role="dialog" aria-modal="true" aria-label="${isZh ? "全站文档搜索" : "Search documentation"}">
    <div class="search-dialog">
      <div class="search-input-wrap">
        <input class="search-input" type="search" data-search-input placeholder="${isZh ? "搜索命令、MCP 工具、配置或错误排障..." : "Search commands, MCP tools, sync, or errors..."}" autocomplete="off" />
        <button type="button" class="btn-icon" data-search-close>ESC</button>
      </div>
      <div class="search-results" data-search-results></div>
    </div>
  </div>

  <script src="/assets/site.js" defer></script>
</body>
</html>
`;
}

export function renderLandingPage({ version, baseUrl }) {
  const faviconDataUri = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ArcSSH v${escapeHtml(version)} — 文档与下载 | Documentation</title>
  <meta name="description" content="ArcSSH is a lightweight, cross-platform SSH/SFTP, millisecond large-log viewer, server telemetry, and 7-layer governed SSH MCP workbench." />
  <meta name="robots" content="index, follow" />
  <meta http-equiv="refresh" content="0; url=/zh/" />
  <link rel="icon" type="image/svg+xml" href="${escapeHtml(faviconDataUri)}" />
  <link rel="canonical" href="${escapeHtml(baseUrl)}/zh/" />
  <link rel="alternate" hreflang="zh-CN" href="${escapeHtml(baseUrl)}/zh/" />
  <link rel="alternate" hreflang="en" href="${escapeHtml(baseUrl)}/en/" />
  <link rel="alternate" hreflang="x-default" href="${escapeHtml(baseUrl)}/en/" />
  ${THEME_INIT_SCRIPT}
  <link rel="stylesheet" href="/assets/style.css" />
  <script>
    (function () {
      try {
        var lang = (navigator.language || "").toLowerCase();
        if (lang && !lang.startsWith("zh")) {
          window.location.replace("/en/");
        }
      } catch (e) {}
    })();
  </script>
</head>
<body>
  <main class="landing-wrap">
    <div style="display:inline-flex;align-items:center;gap:10px;margin-bottom:12px;">
      ${BRAND_SVG}
      <strong style="font-size:1.35rem;">ArcSSH</strong>
      <span class="brand-badge">v${escapeHtml(version)}</span>
    </div>
    <h1 style="margin:8px 0 12px;font-size:1.6rem;">选择文档语言 · Choose Documentation Language</h1>
    <p style="color:var(--text-secondary);margin:0;">
      轻量跨平台 SSH / SFTP、毫秒级大日志阅读器、免 Agent 监控与 7 层受控 SSH MCP 工作台。<br />
      Lightweight SSH/SFTP, millisecond large-log viewer, agentless monitor &amp; 7-layer governed SSH MCP workbench.
    </p>
    <div class="landing-actions">
      <a class="btn-primary" href="/zh/">进入简体中文文档</a>
      <a class="btn-secondary" href="/en/">Open English Documentation</a>
    </div>
    <p style="margin-top:20px;font-size:0.86rem;color:var(--text-muted);">
      <a href="/llms.txt">llms.txt</a> · <a href="/robots.txt">robots.txt</a> · <a href="/sitemap.xml">sitemap.xml</a>
    </p>
  </main>
</body>
</html>
`;
}

export function render404Page({ version }) {
  const faviconDataUri = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>404 — Page Not Found | ArcSSH</title>
  <meta name="robots" content="noindex" />
  <link rel="icon" type="image/svg+xml" href="${escapeHtml(faviconDataUri)}" />
  ${THEME_INIT_SCRIPT}
  <link rel="stylesheet" href="/assets/style.css" />
</head>
<body>
  <main class="landing-wrap">
    <span class="brand-badge">ArcSSH v${escapeHtml(version)}</span>
    <h1 style="margin:14px 0 10px;">404 · 页面未找到 / Page Not Found</h1>
    <p style="color:var(--text-secondary);">您访问的文档路径不存在或已移动。请返回中文或英文首页继续浏览。</p>
    <div class="landing-actions">
      <a class="btn-primary" href="/zh/">返回中文首页</a>
      <a class="btn-secondary" href="/en/">Go to English Home</a>
    </div>
  </main>
</body>
</html>
`;
}
