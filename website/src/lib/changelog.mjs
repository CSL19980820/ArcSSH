import { SITE_INFO } from "../config/site-meta.mjs";

const ZH_SECTION_TITLES = {
  "Large-Log Engine & Editor Ergonomics": "大日志极速引擎与编辑器体验",
  "Workbench, Terminal, SFTP & Security Upgrades": "工作台、终端、SFTP 与安全升级",
  "Governed SSH MCP (16 Tools) & Zero-Bundle ACP AI Drawer": "受控 SSH MCP（16 工具）与零捆绑 ACP AI 助手",
  "Documentation": "文档与双语说明",
  "Performance & Resilience": "性能与弱网韧性",
  "Size & Memory Optimization": "包体与内存优化",
  "UI Polish & New Capabilities": "界面打磨与新增能力",
  "Added": "新增功能",
  "Changed": "变更调整",
  "Fixed": "问题修复",
  "Security": "安全加固"
};

const ZH_ITEM_TRANSLATIONS = {
  "Single-Round-Trip Smart Open & Prefetch": {
    title: "单往返智能打开与邻块预取",
    body: "新增 <code>SftpOpenFileSmart</code>，在一次 SFTP 往返内完成元数据探测与小文件全文加载或大文件 <code>96 KiB</code> 边界对齐首屏窗口读取（日志取尾部、普通文本取头部），并在首屏渲染后于后台静默预取相邻 <code>256 KiB</code> 缓冲块。"
  },
  "Pooled SFTP Handles & 1-RTT Paging": {
    title: "池化只读句柄与 1-RTT 翻页",
    body: "新增 <code>largeReadPool</code> 池化只读 SFTP 句柄（外部写入、重命名或删除时自动失效，文件截断时自动重探自愈），结合 <code>SkipStat</code> 偏移/百分比翻页与前端 16 片 / 4 MiB <code>LargeChunkCache</code> 实现单往返翻页。"
  },
  "Faster Search & Jump Benchmarks": {
    title: "流式搜索与精确跳行基准提速",
    body: "将 SFTP 流式搜索与精确跳行升级为 64 路并发 <code>f.WriteTo</code> + 字节预筛（<code>50 MiB</code> <code>net.Pipe</code> 基准：智能打开 <code>0.27 ms</code>、流式全文搜索 <code>47.85 ms</code> 对比基线 <code>70.12 ms</code>、精确跳行 <code>27.04 ms</code> 对比基线 <code>38.84 ms</code>）；合并远端 <code>stat</code> + <code>rg</code>/<code>grep</code> 为单次 <code>exec</code>，前端 20,000 行窗口合并 <code>1.43 ms</code>、O(chunks) 分级计数 <code>0.60 µs</code>、ASCII 大小写折叠搜索 <code>1.58 ms</code>。"
  },
  "JetBrains / VS Code Find & Replace": {
    title: "JetBrains / VS Code 风格查找替换",
    body: "在懒加载 CodeMirror 6（支持 <code>view.state.doc</code> 文本缓存）与虚拟化大日志阅读器中统一提供 <code>Ctrl+F</code> / <code>Ctrl+R</code> / <code>Ctrl+G</code>，支持正则、区分大小写、全词匹配、保留大小写及仅选区替换；大日志支持 <code>160 ms</code> 滑块实时预览、<code>120 ms</code> 滚动状态节流、追尾模式与日志轮转自愈。"
  },
  "Visual Clarity & Multi-View Host Vault": {
    title: "清爽界面与多视图主机资产库",
    body: "新增网格 / 列表 / 分组树 / 实时监控 4 视图、<strong>25 种彩色系统与网设矢量头像</strong>、中文拼音搜索、完整<strong>简体中文 / English</strong>切换、<strong>15 套界面主题</strong>（8 深色、5 浅色、2 护眼）、<strong>34 套终端配色</strong>与 21 色槽编辑器，内嵌 <code>Symbols Nerd Font Mono</code> 与 <code>Noto Color Emoji Flags</code> 并去除装饰性 AI 侧边竖条与顶底线。"
  },
  "Complete Ops & Tunnel Workflows": {
    title: "完整本机终端、隧道与多格式导入",
    body: "新增 Local PTY 本机终端标签页、可视化 <code>-L / -R / -D</code> 端口转发与 SOCKS5 隧道、原生 SSH Agent 与转发、按容量轮转的会话日志持久化与检索、独立钥匙串 / 身份 / 代理档案，以及 <strong>MobaXterm、FinalShell、PuTTY、SecureCRT、CSV 与 <code>~/.ssh/config</code></strong> 预览去重导入。"
  },
  "Dual-Pane SFTP & SSH Bridge": {
    title: "双栏文件管理与本地 IDE 桥接",
    body: "新增独立<strong>本地 ↔ 远端双栏 SFTP</strong>（含冲突 Diff 弹窗、断点续传、SCP 自动回退），以及一键通过本地 VS Code、Cursor、Windsurf、JetBrains 打开远端文件编辑的 <strong>SSH Bridge</strong>。"
  },
  "4-Backend E2EE Sync & App Lock": {
    title: "4 后端端到端加密云同步与应用锁",
    body: "支持 <strong>WebDAV、S3 兼容存储、GitHub Gist 与 Gitee Gist</strong> 四后端端到端加密同步，内置冲突合并、历史快照回滚与主密码应用锁。"
  },
  "Expanded MCP Toolset & Privacy": {
    title: "16 工具 MCP 扩展与假名脱敏",
    body: "将 <code>arcssh-mcp</code> 扩展至 <strong>16 个工具</strong>，新增异步长任务编排（<code>arcssh_exec_start</code>、<code>arcssh_exec_poll</code>、<code>arcssh_exec_stop</code>）与 2–20 台并发只读巡检（<code>arcssh_exec_batch_readonly</code>），并在 7 层 fail-closed 防线之上增加可选主机名/IP 假名脱敏（<code>mcpPseudonymize</code>）。"
  },
  "Zero-Bundle ACP AI Drawer": {
    title: "零捆绑 ACP AI 助手抽屉",
    body: "移除内置沉重运行时假设，改为自动扫描并基于标准 <strong>ACP (<code>acp-stdio</code>)</strong> 接入本机已安装的 <strong>7 款终端 AI 代理</strong>（OpenAI Codex CLI、Antigravity CLI、Claude Code CLI、Gemini CLI、OpenCode CLI、Kiro CLI、Qwen Code CLI），支持多轮持久化排障对话。"
  },
  "Fast Connection & Stutter-Free Reconnect": {
    title: "极速建连与无卡顿断线重连",
    body: "将首次 SFTP 工作目录等待由 <code>120 ms</code> 降至 <code>25 ms</code>，后台异步清理重连残余会话，并将 SSH 保活探针重构为无竞态单定时器状态机（默认 <code>10s × 5</code> 次宽限），弱网恢复更稳。"
  },
  "Pooled Host Probes & Self-Healing Transport": {
    title: "连接池探针复用与传输自愈",
    body: "复用活跃会话与暖连接池执行后台主机指标探针，增加瞬时断网防抖、共享连接超时隔离、SFTP 断管自动重开及指数退避重连与前台唤醒重连。"
  },
  "Zero-Jitter Terminal Streaming": {
    title: "零抖动终端流式刷新",
    body: "低频小字节终端输入输出直刷（<code>0 ms</code> 延迟），突发高吞吐自动合并为 <code>3 ms</code> 批处理窗口。"
  },
  "4-Channel SFTP & Instant Navigation": {
    title: "4 路并发 SFTP 与秒开目录浏览",
    body: "启用 4 通道并发 SFTP 传输、SWR <code>0 ms</code> 目录缓存与悬停预取，并支持带基线修订校验的单往返 <code>SftpSaveEditableFile</code>。"
  },
  "Verified Latency Benchmarks": {
    title: "发布版全链路延迟实测基准",
    body: "发布版实测首屏 <strong>218 ms</strong>、终端回显 <strong>18–22 ms</strong>、SFTP 初载 <strong>7 ms</strong>、悬停预取 <strong>29–32 ms</strong>、单往返内联保存 <strong>53 ms</strong>、双帧切页 <strong>23–26 ms</strong>。"
  },
  "Lean Go Runtime & Buffers": {
    title: "精简 Go 运行时与弹性终端缓冲",
    body: "引入弹性终端环形缓冲（初始 <code>16 KiB</code>，按需倍增并在空闲后自动回缩），并将目录传输编排 <code>sftp_folder.go</code> 由 <code>348</code> 行精简至 <code>31</code> 行。"
  },
  "Frontend Bundle & Memory Slimming": {
    title: "前端体积与内存瘦身",
    body: ""
  },
  "Cross-Platform Core & Native Installers": {
    title: "四端同核原生架构与安装器",
    body: ""
  },
  "Windows": {
    title: "Windows 桌面安装版",
    body: "简中/英文双语 NSIS 向导（<code>ArcSSH-0.10.0-windows-&lt;arch&gt;-setup.exe</code>），同装 <code>ArcSSH.exe</code> 与 <code>arcssh-mcp.exe</code>，支持 WebView2 自动检测、免 UAC 当前用户态安装、路径记忆、进程检查与 <code>/S</code> 静默部署。"
  },
  "macOS": {
    title: "macOS 通用版镜像",
    body: "通用二进制（<code>arm64</code> + <code>amd64</code>）<code>.dmg</code>（<code>ArcSSH-0.10.0-macos-universal.dmg</code>），配原生顶栏风格、<code>⌘</code>/<code>⌥</code> 快捷键、高分图标、随附通用 <code>arcssh-mcp</code> 及签名公证钩子。"
  },
  "Linux": {
    title: "Linux 原生安装包",
    body: "提供原生 <code>.deb</code>、<code>.rpm</code> 与 <code>.AppImage</code>，同时安装 <code>/usr/bin/arcssh</code> 与 <code>/usr/bin/arcssh-mcp</code>。"
  },
  "Android": {
    title: "Android 通用安装包",
    body: "原生 <code>.apk</code>（<code>ArcSSH-0.10.0-android-universal.apk</code>），共享同一套 Go 核心（<code>libarcsshcore.so</code> 适配 Android 15+ 16 KB 页对齐），支持 AndroidKeyStore 硬件保护、前台保活与终端扩展键栏。"
  },
  "Unified Standard User Data Directory & Zero-CGO Cross-Platform Encryption": {
    title: "统一三态数据目录与零 CGO 跨平台加密",
    body: ""
  },
  "Convenient & Governed SSH MCP (Aligned with DBX)": {
    title: "双模受控 SSH MCP 网关",
    body: ""
  },
  "Release Engineering & Open-Source Infrastructure": {
    title: "发布工程与开源基础设施",
    body: ""
  }
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolveDocHref(rawHref, lang) {
  const href = rawHref.trim();
  if (/^https?:\/\//i.test(href)) return href;
  if (href === "README.md") return lang === "zh" ? "/zh/" : "/en/";
  if (href === "README.en.md") return "/en/";
  if (href === "CHANGELOG.md") return `/${lang}/changelog/`;
  if (href === "SECURITY.md") return `/${lang}/troubleshooting/#security-reporting`;
  return `${SITE_INFO.repoUrl}/blob/master/${href.replace(/^\.?\//, "")}`;
}

export function renderInlineMarkdown(text, lang = "en") {
  let out = escapeHtml(text);
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const resolved = resolveDocHref(href, lang);
    const isExternal = /^https?:\/\//i.test(resolved);
    const attrs = isExternal ? ` target="_blank" rel="noopener noreferrer"` : "";
    return `<a href="${escapeHtml(resolved)}"${attrs}>${label}</a>`;
  });
  out = out.replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`);
  out = out.replace(/\*\*([^*]+)\*\*/g, (_, strong) => `<strong>${strong}</strong>`);
  return out;
}

export function parseChangelog(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  const releases = [];
  let currentRelease = null;
  let currentSection = null;
  let currentItem = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const versionMatch = line.match(/^##\s+\[([^\]]+)\](?:\s*-\s*(.+))?$/);
    if (versionMatch) {
      currentRelease = {
        version: versionMatch[1].trim(),
        date: (versionMatch[2] || "").trim(),
        sections: []
      };
      releases.push(currentRelease);
      currentSection = null;
      currentItem = null;
      continue;
    }

    if (!currentRelease) continue;

    const sectionMatch = line.match(/^###\s+(.+)$/);
    if (sectionMatch) {
      currentSection = {
        title: sectionMatch[1].trim(),
        items: []
      };
      currentRelease.sections.push(currentSection);
      currentItem = null;
      continue;
    }

    const bulletMatch = line.match(/^(\s*)-\s+(.*)$/);
    if (bulletMatch) {
      if (!currentSection) {
        currentSection = { title: "Changes", items: [] };
        currentRelease.sections.push(currentSection);
      }
      const indent = bulletMatch[1].length;
      const content = bulletMatch[2].trim();
      const boldLead = content.match(/^\*\*([^*]+)\*\*\s*[:：](?:\s*(.*))?$/);
      const parsed = {
        lead: boldLead ? boldLead[1].trim() : "",
        text: boldLead ? (boldLead[2] || "").trim() : content,
        subItems: []
      };
      if (indent >= 2 && currentItem) {
        currentItem.subItems.push(parsed);
      } else {
        currentSection.items.push(parsed);
        currentItem = parsed;
      }
    }
  }

  return releases.filter((rel) => {
    const total = rel.sections.reduce((acc, s) => acc + s.items.length, 0);
    return total > 0;
  });
}

function renderChangelogItem(item, lang) {
  if (lang === "zh" && item.lead && ZH_ITEM_TRANSLATIONS[item.lead]) {
    const tr = ZH_ITEM_TRANSLATIONS[item.lead];
    const subHtml = item.subItems.length > 0
      ? `<ul>${item.subItems.map((sub) => renderChangelogItem(sub, lang)).join("")}</ul>`
      : "";
    const bodyPart = tr.body ? `：${tr.body}` : "";
    return `<li><strong>${escapeHtml(tr.title)}</strong>${bodyPart}${subHtml}</li>`;
  }

  const headHtml = item.lead
    ? `<strong>${escapeHtml(item.lead)}</strong>${item.text ? (lang === "zh" ? "：" : ": ") : ""}`
    : "";
  const bodyHtml = item.text ? renderInlineMarkdown(item.text, lang) : "";
  const subHtml = item.subItems.length > 0
    ? `<ul>${item.subItems.map((sub) => renderChangelogItem(sub, lang)).join("")}</ul>`
    : "";
  return `<li>${headHtml}${bodyHtml}${subHtml}</li>`;
}

export function renderChangelogPageBody(releases, lang) {
  const isZh = lang === "zh";
  const intro = isZh
    ? `<div class="callout">
        <div class="callout-title">单源自动同步自仓库根目录 <code>CHANGELOG.md</code></div>
        <p>本页面由构建脚本 <code>website/scripts/build.mjs</code> 直接解析上级目录 <code>../CHANGELOG.md</code> 生成。所有核心版本均保留完整结构化条目与日期索引；对于上游新增且尚未配置中文摘要的版本条目，系统会自动以结构化原文优雅展示，确保版本记录零滞后、零遗漏。</p>
      </div>`
    : `<div class="callout">
        <div class="callout-title">Single-Source Synced from <code>CHANGELOG.md</code></div>
        <p>This page is generated directly from <code>../CHANGELOG.md</code> by <code>website/scripts/build.mjs</code> following Keep a Changelog and Semantic Versioning conventions.</p>
      </div>`;

  const cards = releases
    .map((rel) => {
      const anchorId = `v${rel.version.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      const sectionPills = rel.sections
        .map((s) => `<span class="pill">${escapeHtml(isZh ? (ZH_SECTION_TITLES[s.title] || s.title) : s.title)} (${s.items.length})</span>`)
        .join("");

      const sectionsHtml = rel.sections
        .map((sec) => {
          const title = isZh ? (ZH_SECTION_TITLES[sec.title] || sec.title) : sec.title;
          const secId = `${anchorId}-${sec.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
          return `
            <h3 id="${escapeHtml(secId)}">${escapeHtml(title)} <a class="heading-anchor" href="#${escapeHtml(secId)}" aria-label="${escapeHtml(title)}">#</a></h3>
            <ul>
              ${sec.items.map((item) => renderChangelogItem(item, lang)).join("\n")}
            </ul>
          `;
        })
        .join("\n");

      const dateLabel = rel.date || (isZh ? "日期未标注" : "Undated");
      return `
        <section class="release-card" aria-labelledby="${escapeHtml(anchorId)}">
          <div class="release-head">
            <h2 id="${escapeHtml(anchorId)}" class="release-version" style="border:none;margin:0;padding:0;">v${escapeHtml(rel.version)} <a class="heading-anchor" href="#${escapeHtml(anchorId)}" aria-label="v${escapeHtml(rel.version)}">#</a></h2>
            <span class="release-date">${escapeHtml(dateLabel)}</span>
          </div>
          <div class="pill-list">${sectionPills}</div>
          ${sectionsHtml}
        </section>
      `;
    })
    .join("\n");

  const toc = releases.map((rel) => ({
    id: `v${rel.version.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    title: `v${rel.version}${rel.date ? ` (${rel.date})` : ""}`,
    level: 2
  }));

  return {
    html: `${intro}\n${cards}`,
    toc
  };
}
