export const DEFAULT_BASE_URL = "https://arcssh.dev";

export function resolveBaseUrl() {
  const raw = process.env.SITE_BASE_URL?.trim() || DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "");
}

export const SITE_INFO = {
  brand: "ArcSSH",
  repoUrl: "https://github.com/CSL19980820/ArcSSH",
  releasesUrl: "https://github.com/CSL19980820/ArcSSH/releases",
  securityEmail: "security@arcssh.dev",
  licenseName: "Apache-2.0",
  licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0"
};

export const CRAWLER_ALLOWLIST = [
  "Googlebot",
  "Bingbot",
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-Web",
  "anthropic-ai",
  "PerplexityBot",
  "Applebot",
  "Applebot-Extended",
  "DuckDuckBot",
  "Bytespider",
  "Baiduspider"
];

export const ROUTES = [
  { slug: "", id: "home", group: "start" },
  { slug: "getting-started", id: "getting-started", group: "start" },
  { slug: "mcp-governance", id: "mcp-governance", group: "core" },
  { slug: "large-logs-sftp", id: "large-logs-sftp", group: "core" },
  { slug: "sync-security", id: "sync-security", group: "core" },
  { slug: "compare", id: "compare", group: "eval" },
  { slug: "changelog", id: "changelog", group: "eval" },
  { slug: "troubleshooting", id: "troubleshooting", group: "ops" }
];

export const NAV_GROUPS = {
  zh: [
    {
      id: "start",
      label: "概览与上手",
      items: [
        { id: "home", label: "首页与项目定位" },
        { id: "getting-started", label: "快速开始与安装" }
      ]
    },
    {
      id: "core",
      label: "核心架构",
      items: [
        { id: "mcp-governance", label: "7 层 SSH MCP 安全治理" },
        { id: "large-logs-sftp", label: "毫秒级大日志与 4 路 SFTP" },
        { id: "sync-security", label: "加密云同步与密钥安全" }
      ]
    },
    {
      id: "eval",
      label: "选型与演进",
      items: [
        { id: "compare", label: "客观竞品对比" },
        { id: "changelog", label: "更新日志 (CHANGELOG)" }
      ]
    },
    {
      id: "ops",
      label: "运维与安全",
      items: [
        { id: "troubleshooting", label: "排障指南与安全更新" }
      ]
    }
  ],
  en: [
    {
      id: "start",
      label: "Overview & Setup",
      items: [
        { id: "home", label: "Overview" },
        { id: "getting-started", label: "Quick Start & Install" }
      ]
    },
    {
      id: "core",
      label: "Core Architecture",
      items: [
        { id: "mcp-governance", label: "7-Layer SSH MCP Governance" },
        { id: "large-logs-sftp", label: "Large-Log Engine & 4-Ch SFTP" },
        { id: "sync-security", label: "E2EE Sync & Key Security" }
      ]
    },
    {
      id: "eval",
      label: "Evaluation & Releases",
      items: [
        { id: "compare", label: "Honest Comparison" },
        { id: "changelog", label: "Changelog" }
      ]
    },
    {
      id: "ops",
      label: "Operations & Safety",
      items: [
        { id: "troubleshooting", label: "Troubleshooting & Updates" }
      ]
    }
  ]
};

export const TOP_NAV = {
  zh: [
    { id: "getting-started", label: "安装指南" },
    { id: "mcp-governance", label: "SSH MCP" },
    { id: "large-logs-sftp", label: "大日志 & SFTP" },
    { id: "compare", label: "竞品对比" },
    { id: "changelog", label: "更新日志" },
    { id: "troubleshooting", label: "排障" }
  ],
  en: [
    { id: "getting-started", label: "Install" },
    { id: "mcp-governance", label: "SSH MCP" },
    { id: "large-logs-sftp", label: "Logs & SFTP" },
    { id: "compare", label: "Compare" },
    { id: "changelog", label: "Changelog" },
    { id: "troubleshooting", label: "Troubleshooting" }
  ]
};

export function routeHref(lang, slug) {
  return slug ? `/${lang}/${slug}/` : `/${lang}/`;
}
