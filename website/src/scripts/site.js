(() => {
  const root = document.documentElement;
  const themeBtn = document.querySelector("[data-theme-toggle]");
  const menuBtn = document.querySelector("[data-menu-toggle]");
  const sidebar = document.querySelector("[data-sidebar]");

  function currentTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function applyTheme(next) {
    root.setAttribute("data-theme", next);
    try {
      localStorage.setItem("arcssh-docs-theme", next);
    } catch {}
    if (themeBtn) {
      const zh = root.lang.startsWith("zh");
      themeBtn.textContent = next === "dark" ? (zh ? "浅色" : "Light") : (zh ? "深色" : "Dark");
      themeBtn.setAttribute("aria-pressed", String(next === "dark"));
    }
  }

  applyTheme(currentTheme());

  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      applyTheme(currentTheme() === "dark" ? "light" : "dark");
    });
  }

  if (menuBtn && sidebar) {
    menuBtn.addEventListener("click", () => {
      const open = sidebar.classList.toggle("is-open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
    sidebar.addEventListener("click", (ev) => {
      if (ev.target instanceof HTMLAnchorElement && window.innerWidth <= 900) {
        sidebar.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  document.querySelectorAll("[data-copy-code]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const wrap = btn.closest(".code-block");
      const code = wrap?.querySelector("pre code")?.textContent ?? "";
      if (!code) return;
      const zh = root.lang.startsWith("zh");
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = zh ? "已复制" : "Copied";
        setTimeout(() => {
          btn.textContent = zh ? "复制" : "Copy";
        }, 1600);
      } catch {
        btn.textContent = zh ? "请手动复制" : "Select manually";
      }
    });
  });

  // Search Modal
  const backdrop = document.querySelector("[data-search-modal]");
  const input = document.querySelector("[data-search-input]");
  const resultsBox = document.querySelector("[data-search-results]");
  const openBtns = document.querySelectorAll("[data-search-open]");
  const closeBtns = document.querySelectorAll("[data-search-close]");
  let indexPromise = null;

  async function loadSearchIndex() {
    if (!indexPromise) {
      const url = root.getAttribute("data-search-index") || "/assets/search-index.json";
      indexPromise = fetch(url)
        .then((res) => (res.ok ? res.json() : []))
        .catch(() => []);
    }
    return indexPromise;
  }

  function escapeText(str) {
    return String(str).replace(/[&<>"']/g, (ch) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]
    ));
  }

  async function renderResults(rawQuery) {
    if (!resultsBox) return;
    const docs = await loadSearchIndex();
    const q = rawQuery.trim().toLowerCase();
    const lang = root.lang.startsWith("zh") ? "zh" : "en";
    const scoped = docs.filter((item) => item.lang === lang);
    const pool = scoped.length > 0 ? scoped : docs;

    const matches = !q
      ? pool.slice(0, 8)
      : pool
          .map((doc) => {
            const hay = `${doc.title} ${doc.section || ""} ${doc.summary} ${doc.keywords || ""}`.toLowerCase();
            if (!hay.includes(q)) return null;
            const titleHit = doc.title.toLowerCase().includes(q) ? 3 : 0;
            const secHit = (doc.section || "").toLowerCase().includes(q) ? 2 : 0;
            return { doc, score: titleHit + secHit + 1 };
          })
          .filter(Boolean)
          .sort((a, b) => b.score - a.score)
          .slice(0, 10)
          .map((x) => x.doc);

    if (matches.length === 0) {
      resultsBox.innerHTML = `<div class="search-empty">${lang === "zh" ? "未找到匹配的文档章节" : "No matching documentation found"}</div>`;
      return;
    }

    resultsBox.innerHTML = matches
      .map(
        (m) => `
          <a class="search-result-item" href="${escapeText(m.url)}">
            <div class="search-result-title">${escapeText(m.title)}</div>
            <div class="search-result-meta">${escapeText(m.pageTitle || "")}${m.section ? " · " + escapeText(m.section) : ""}</div>
            <div class="search-result-snippet">${escapeText(m.summary)}</div>
          </a>
        `
      )
      .join("");
  }

  function openSearch() {
    if (!backdrop) return;
    backdrop.classList.add("is-open");
    renderResults(input?.value || "");
    setTimeout(() => input?.focus(), 20);
  }

  function closeSearch() {
    if (!backdrop) return;
    backdrop.classList.remove("is-open");
  }

  openBtns.forEach((btn) => btn.addEventListener("click", openSearch));
  closeBtns.forEach((btn) => btn.addEventListener("click", closeSearch));
  if (backdrop) {
    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) closeSearch();
    });
  }
  if (input) {
    input.addEventListener("input", () => renderResults(input.value));
  }

  document.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (backdrop?.classList.contains("is-open")) closeSearch();
      else openSearch();
    } else if (ev.key === "Escape") {
      closeSearch();
      if (sidebar?.classList.contains("is-open")) {
        sidebar.classList.remove("is-open");
        menuBtn?.setAttribute("aria-expanded", "false");
      }
    }
  });

  // Scroll spy for right-hand TOC
  const tocLinks = Array.from(document.querySelectorAll(".toc-list a"));
  if (tocLinks.length > 0 && "IntersectionObserver" in window) {
    const map = new Map();
    tocLinks.forEach((link) => {
      const id = decodeURIComponent(link.getAttribute("href")?.slice(1) || "");
      const el = id ? document.getElementById(id) : null;
      if (el) map.set(el, link);
    });
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            tocLinks.forEach((l) => l.classList.remove("is-active"));
            map.get(entry.target)?.classList.add("is-active");
            break;
          }
        }
      },
      { rootMargin: "-76px 0px -70% 0px", threshold: 0 }
    );
    map.forEach((_, el) => observer.observe(el));
  }
})();
