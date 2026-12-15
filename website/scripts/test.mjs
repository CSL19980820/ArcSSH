import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROUTES } from "../src/config/site-meta.mjs";
import { parseChangelog } from "../src/lib/changelog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEBSITE_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEBSITE_DIR, "..");
const DIST_DIR = path.join(WEBSITE_DIR, "dist");

async function existsNonEmpty(filePath) {
  const st = await fs.stat(filePath);
  assert.ok(st.isFile() && st.size > 0, `Expected non-empty file: ${filePath}`);
}

function collectIds(html) {
  const ids = new Set();
  const re = /\bid="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    ids.add(m[1]);
  }
  return ids;
}

function extractGeoText(html, sectionName) {
  const re = new RegExp(`data-geo-section="${sectionName}"[^>]*>([\\s\\S]*?)<\\/section>`, "i");
  const match = html.match(re);
  assert.ok(match, `Missing data-geo-section="${sectionName}"`);
  return match[1]
    .replace(/<h2\b[^>]*>[\s\S]*?<\/h2>/gi, " ")
    .replace(/<div\b[^>]*class="hero-actions"[\s\S]*?<\/div>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function countWordsEn(text) {
  return text.split(/\s+/).filter((t) => /[A-Za-z0-9]/.test(t)).length;
}

function countWordsZh(text) {
  const seg = new Intl.Segmenter("zh-CN", { granularity: "word" });
  let count = 0;
  for (const part of seg.segment(text)) {
    if (part.isWordLike) count++;
  }
  return count;
}

function resolveDistFile(fromRel, ref) {
  const clean = ref.split("#")[0].split("?")[0];
  if (!clean) return fromRel;
  let targetRel;
  if (clean.startsWith("/")) {
    targetRel = clean.slice(1);
  } else {
    targetRel = path.posix.join(path.posix.dirname(fromRel), clean);
  }
  if (targetRel === "" || targetRel.endsWith("/")) {
    return path.posix.join(targetRel, "index.html");
  }
  if (!path.posix.extname(targetRel)) {
    return path.posix.join(targetRel, "index.html");
  }
  return targetRel;
}

async function main() {
  const version = (await fs.readFile(path.join(REPO_ROOT, "VERSION"), "utf8")).trim().replace(/^v/, "");
  const changelogRaw = await fs.readFile(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
  const releases = parseChangelog(changelogRaw);
  assert.ok(releases.length >= 3, `Expected parsed releases from CHANGELOG.md, got ${releases.length}`);

  const requiredFiles = [
    "index.html",
    "404.html",
    "robots.txt",
    "llms.txt",
    "sitemap.xml",
    "assets/style.css",
    "assets/site.js",
    "assets/search-index.json"
  ];

  const htmlRelFiles = ["index.html", "404.html"];
  for (const lang of ["zh", "en"]) {
    for (const route of ROUTES) {
      const rel = route.slug ? `${lang}/${route.slug}/index.html` : `${lang}/index.html`;
      requiredFiles.push(rel);
      htmlRelFiles.push(rel);
    }
  }

  for (const rel of requiredFiles) {
    await existsNonEmpty(path.join(DIST_DIR, rel));
  }

  const htmlCache = new Map();
  const idCache = new Map();
  for (const rel of htmlRelFiles) {
    const content = await fs.readFile(path.join(DIST_DIR, rel), "utf8");
    assert.ok(!content.includes("\uFFFD"), `Garbled replacement character found in ${rel}`);
    assert.ok(!/\bundefined\b/.test(content), `Unexpected 'undefined' literal found in ${rel}`);
    htmlCache.set(rel, content);
    idCache.set(rel, collectIds(content));
  }

  // 1. Validate bilingual parity, hreflang, links, fragments, and JSON-LD across all pages
  let totalLinksChecked = 0;
  let totalJsonLdChecked = 0;

  for (const rel of htmlRelFiles) {
    const html = htmlCache.get(rel);

    if (rel.startsWith("zh/") || rel.startsWith("en/")) {
      const expectedLang = rel.startsWith("zh/") ? 'lang="zh-CN"' : 'lang="en"';
      assert.ok(html.includes(expectedLang), `${rel} missing ${expectedLang}`);
      assert.ok(html.includes('rel="canonical"'), `${rel} missing canonical link`);
      assert.ok(html.includes('hreflang="zh-CN"'), `${rel} missing zh-CN hreflang`);
      assert.ok(html.includes('hreflang="en"'), `${rel} missing en hreflang`);
      assert.ok(html.includes('hreflang="x-default"'), `${rel} missing x-default hreflang`);
    }

    const jsonLdMatches = [...html.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi)];
    for (const m of jsonLdMatches) {
      const parsed = JSON.parse(m[1]);
      assert.ok(parsed["@context"] === "https://schema.org", `${rel} JSON-LD missing schema.org context`);
      totalJsonLdChecked++;
    }

    const attrMatches = [...html.matchAll(/\b(?:href|src)="([^"]+)"/gi)];
    for (const m of attrMatches) {
      const ref = m[1].trim();
      if (
        !ref ||
        ref.startsWith("http://") ||
        ref.startsWith("https://") ||
        ref.startsWith("mailto:") ||
        ref.startsWith("data:")
      ) {
        continue;
      }
      totalLinksChecked++;
      const targetRel = resolveDistFile(rel, ref);
      const targetAbs = path.join(DIST_DIR, targetRel);
      await existsNonEmpty(targetAbs);

      const hashIdx = ref.indexOf("#");
      if (hashIdx >= 0) {
        const frag = decodeURIComponent(ref.slice(hashIdx + 1));
        if (frag) {
          const targetIds = idCache.get(targetRel);
          assert.ok(targetIds && targetIds.has(frag), `Broken anchor #${frag} referenced from ${rel} -> ${targetRel}`);
        }
      }
    }
  }

  // 2. Validate Home GEO budgets & SoftwareApplication + FAQPage JSON-LD
  const zhHome = htmlCache.get("zh/index.html");
  const enHome = htmlCache.get("en/index.html");
  assert.ok(zhHome.includes('"@type": "SoftwareApplication"') && zhHome.includes(`"softwareVersion": "${version}"`));
  assert.ok(enHome.includes('"@type": "SoftwareApplication"') && enHome.includes(`"softwareVersion": "${version}"`));
  assert.ok(zhHome.includes('"@type": "FAQPage"') && enHome.includes('"@type": "FAQPage"'));

  const enPosWords = countWordsEn(extractGeoText(enHome, "positioning"));
  const enFaqWords = countWordsEn(extractGeoText(enHome, "faq"));
  const zhPosWords = countWordsZh(extractGeoText(zhHome, "positioning"));
  const zhFaqWords = countWordsZh(extractGeoText(zhHome, "faq"));
  assert.ok(enPosWords >= 120 && enPosWords <= 160, `EN positioning word count ${enPosWords} out of [120, 160]`);
  assert.ok(enFaqWords >= 40 && enFaqWords <= 60, `EN FAQ word count ${enFaqWords} out of [40, 60]`);
  assert.ok(zhPosWords >= 120 && zhPosWords <= 160, `ZH positioning word count ${zhPosWords} out of [120, 160]`);
  assert.ok(zhFaqWords >= 40 && zhFaqWords <= 60, `ZH FAQ word count ${zhFaqWords} out of [40, 60]`);

  // 3. Validate Single-Source Changelog parity
  for (const rel of ["zh/changelog/index.html", "en/changelog/index.html"]) {
    const html = htmlCache.get(rel);
    for (const release of releases) {
      assert.ok(html.includes(`v${release.version}`), `${rel} missing release v${release.version} from CHANGELOG.md`);
    }
  }

  // 4. Validate Honest Compare Page & FAQPage JSON-LD
  const zhCompare = htmlCache.get("zh/compare/index.html");
  const enCompare = htmlCache.get("en/compare/index.html");
  for (const peer of ["Motty", "Netcatty", "Termius", "Tabby", "WindTerm"]) {
    assert.ok(zhCompare.includes(peer), `zh/compare missing peer ${peer}`);
    assert.ok(enCompare.includes(peer), `en/compare missing peer ${peer}`);
  }
  assert.ok(zhCompare.includes("ArcSSH 领先之处") && zhCompare.includes("ArcSSH 目前落后之处") && zhCompare.includes("不同场景怎么选"));
  assert.ok(enCompare.includes("Where ArcSSH Leads") && enCompare.includes("Where ArcSSH Currently Lags") && enCompare.includes("How to Choose by Scenario"));
  assert.ok(zhCompare.includes("iOS") && zhCompare.includes("Mosh") && zhCompare.includes("RDP"));
  assert.ok(enCompare.includes("iOS") && enCompare.includes("Mosh") && enCompare.includes("RDP"));
  assert.ok(zhCompare.includes('"@type": "FAQPage"') && enCompare.includes('"@type": "FAQPage"'));

  // 5. Validate llms.txt, robots.txt, sitemap.xml, and search-index.json
  const [robots, llms, sitemap, searchIdxRaw] = await Promise.all([
    fs.readFile(path.join(DIST_DIR, "robots.txt"), "utf8"),
    fs.readFile(path.join(DIST_DIR, "llms.txt"), "utf8"),
    fs.readFile(path.join(DIST_DIR, "sitemap.xml"), "utf8"),
    fs.readFile(path.join(DIST_DIR, "assets", "search-index.json"), "utf8")
  ]);

  for (const bot of ["Googlebot", "GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot"]) {
    assert.ok(robots.includes(`User-agent: ${bot}`), `robots.txt missing explicit allow for ${bot}`);
  }
  assert.ok(robots.includes("Sitemap:"), "robots.txt missing Sitemap directive");

  for (const lang of ["zh", "en"]) {
    for (const route of ROUTES) {
      const slugPart = route.slug ? `/${lang}/${route.slug}/` : `/${lang}/`;
      assert.ok(llms.includes(slugPart), `llms.txt missing ${slugPart}`);
      assert.ok(sitemap.includes(`<loc>`), `sitemap.xml malformed`);
      assert.ok(sitemap.includes(slugPart), `sitemap.xml missing ${slugPart}`);
    }
  }

  const searchIndex = JSON.parse(searchIdxRaw);
  assert.ok(Array.isArray(searchIndex) && searchIndex.length >= 40, "search-index.json appears incomplete");

  console.log(
    `All website tests passed! (pages=${htmlRelFiles.length}, internalLinks=${totalLinksChecked}, jsonLdBlocks=${totalJsonLdChecked}, enPos=${enPosWords}w, enFaq=${enFaqWords}w, zhPos=${zhPosWords}w, zhFaq=${zhFaqWords}w, searchEntries=${searchIndex.length})`
  );
}

main().catch((err) => {
  console.error("Test failed:", err);
  process.exitCode = 1;
});
