import { SITE_INFO } from "../config/site-meta.mjs";
import { codeBlock } from "../lib/layout.mjs";

export function buildZhCorePages({ version, baseUrl }) {
  const homePositioning =
    "ArcSSH 是一款轻量跨平台 SSH/SFTP 客户端、毫秒级大日志阅读器、免 Agent 实时监控与受控 SSH MCP 工作台。核心基于纯 Go 引擎、Wails v2 原生系统 WebView 与 React 19（WebGL），v0.11.0 的 Windows 安装包仅 13.86 MB（x64）与 12.87 MB（ARM64），免去 Electron 体积与内存膨胀；桌面实测首屏 218 ms、终端回显 18–22 ms，50 MB 日志智能打开仅 0.27 ms。同时内置独立双模 arcssh-mcp 网关，提供 7 层 fail-closed 防护、未截断命令桌面审批、16 项工具、8 客户端一键配置及 7 款本机 CLI 的零捆绑 ACP 接入，原生支持 Windows、macOS、Linux 与 Android，并提供 4 后端端到端加密同步与离线备份。";

  const homeFaqItems = [
    {
      q: "ArcSSH 是否捆绑 Node.js 或上传明文凭据？",
      a: "不会。安装包零捆绑，密码与私钥经 AES-256-GCM 与系统密钥库本地加密保管。"
    },
    {
      q: "桌面端关闭时 AI 还能用 arcssh-mcp 吗？",
      a: "可以执行只读工具；高危写操作依赖桌面审批，桌面关闭则直接拒绝。"
    }
  ];

  const home = {
    id: "home",
    category: "概览与上手",
    eyebrow: `ArcSSH v${version} · Apache-2.0 开源跨平台工作台`,
    title: "轻量原生 SSH / SFTP、毫秒级大日志与受控 AI 运维工作台",
    navTitle: "首页与项目定位",
    lead: "面向现代研发与运维工程师：以 Go + 原生 WebView 守住 14 MB 级轻量体积，让终端、SFTP、大日志阅读、主机监控与 7 层受控 AI 协助在同一窗口内低延迟协作。",
    description:
      "ArcSSH 是一款基于 Go + Wails v2 + React 19 的跨平台 SSH/SFTP 客户端、毫秒级大日志阅读器、免 Agent 监控与 7 层 fail-closed SSH MCP 工作台，原生支持 Windows、macOS、Linux 与 Android。",
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "ArcSSH",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Windows, macOS, Linux, Android",
        softwareVersion: version,
        license: SITE_INFO.licenseUrl,
        url: `${baseUrl}/zh/`,
        downloadUrl: SITE_INFO.releasesUrl,
        codeRepository: SITE_INFO.repoUrl,
        description: homePositioning,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD"
        }
      },
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: homeFaqItems.map((item) => ({
          "@type": "Question",
          name: item.q,
          acceptedAnswer: {
            "@type": "Answer",
            text: item.a
          }
        }))
      }
    ],
    bodyHtml: `
      <section class="hero-box" data-geo-section="positioning" aria-labelledby="project-positioning">
        <h2 id="project-positioning" style="border:none;margin-top:0;padding-top:0;">核心定位</h2>
        <p>${homePositioning}</p>
        <div class="hero-actions">
          <a class="btn-primary" href="/zh/getting-started/">立即安装与上手</a>
          <a class="btn-secondary" href="/zh/mcp-governance/">查看 7 层 SSH MCP 安全架构</a>
          <a class="btn-secondary" href="/zh/compare/">客观对比同类 SSH 工具</a>
        </div>
      </section>

      <h2 id="verified-metrics">实测性能与轻量化基线</h2>
      <div class="card-grid-3">
        <div class="info-card">
          <div class="metric-value">13.86 MB</div>
          <h4>Windows x64 安装包</h4>
          <p><code>v0.11.0</code> NSIS 安装包实测 13.86 MB（ARM64 为 12.87 MB），同时打包桌面端与 <code>arcssh-mcp</code>。</p>
        </div>
        <div class="info-card">
          <div class="metric-value">218 ms / 18–22 ms</div>
          <h4>桌面冷启与终端回显</h4>
          <p><code>v0.11.0</code> 发布版实测首屏 218 ms、终端按键回显 18–22 ms、SFTP 初载 7 ms。</p>
        </div>
        <div class="info-card">
          <div class="metric-value">0.27 ms / 47.85 ms</div>
          <h4>50 MB 大日志打开与全文件检索</h4>
          <p><code>v0.12.0</code> SFTP <code>net.Pipe</code> 基准实测智能打开 0.27 ms、64 路流检索 47.85 ms、精确跳行 27.04 ms。</p>
        </div>
      </div>

      <h2 id="core-pillars">四大工程支柱</h2>
      <div class="card-grid">
        <div class="info-card">
          <h3><a href="/zh/mcp-governance/">1. 7 层 fail-closed SSH MCP 网关</a></h3>
          <p>独立双模 <code>arcssh-mcp</code> 提供 16 个工具，配备 5 级权限继承、POSIX 词法级命令风控、桌面未截断命令逐次审批、假名脱敏与 8 客户端一键增量配置。</p>
        </div>
        <div class="info-card">
          <h3><a href="/zh/large-logs-sftp/">2. 毫秒级大日志阅读器与 4 路 SFTP</a></h3>
          <p>单往返 96 KB 首屏直出 + 256 KB 静默预取、1-RTT 池化翻页、4 通道 SFTP、SWR 0 ms 目录缓存、跨机零落盘流式打包中转及本地 IDE 桥接。</p>
        </div>
        <div class="info-card">
          <h3><a href="/zh/sync-security/">3. 端到端加密云同步与密钥托管</a></h3>
          <p>对接 DPAPI / Keychain / Secret Service / Android Keystore，支持 WebDAV、S3、GitHub/Gitee Gist 信封 v2 加密同步与 <code>.arcsshbak</code> 离线备份。</p>
        </div>
        <div class="info-card">
          <h3><a href="/zh/troubleshooting/">4. 生产韧性与可观测排障</a></h3>
          <p>内置 Windows EDR 异步抢占死锁自愈、1 MiB 轮转与异常崩溃归档、一键脱敏诊断报告导出、Ed25519 签名校验更新及本地/WSL 终端全支持。</p>
        </div>
      </div>

      <h2 id="faq">常见问题速览</h2>
      <section class="faq-list" data-geo-section="faq" aria-label="常见问题">
        ${homeFaqItems
          .map(
            (item) => `
          <div class="faq-item">
            <h3 class="faq-q">${item.q}</h3>
            <p class="faq-a">${item.a}</p>
          </div>
        `
          )
          .join("")}
      </section>
    `
  };

  const gettingStarted = {
    id: "getting-started",
    category: "概览与上手",
    eyebrow: "全平台安装与环境初始化",
    title: "快速开始与安装指南",
    navTitle: "快速开始与安装",
    lead: "全面覆盖 Windows（安装版与便携版）、macOS Universal、Linux 原生包与 Android APK，并支持 10 种常见运维工具一键迁移。",
    description:
      "下载并校验 ArcSSH Windows、macOS、Linux、Android 安装包，了解三态数据目录隔离、命令行启动参数及从 MobaXterm/FinalShell/Xshell/OpenSSH 一键导入。",
    bodyHtml: `
      <h2 id="downloads">各平台安装包矩阵</h2>
      <p>所有正式版本均发布于 <a href="${SITE_INFO.releasesUrl}" target="_blank" rel="noopener noreferrer">GitHub Releases</a>，随包附带 <code>SHA256SUMS.txt</code> 与用于应用内更新校验的 <code>latest.json</code>。</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>平台与架构</th>
              <th>产物文件名</th>
              <th>打包特性与说明</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Windows 安装版</strong><br /><code>amd64</code> / <code>arm64</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-windows-&lt;arch&gt;-setup.exe</code></td>
              <td>简中/英文双语 NSIS 向导，默认当前用户态安装（免 UAC），同装 <code>ArcSSH.exe</code> 与 <code>arcssh-mcp.exe</code> 并自动检测 WebView2 运行时；支持 <code>/S /D=C:\\Path</code> 静默部署。</td>
            </tr>
            <tr>
              <td><strong>Windows 便携版</strong><br /><code>amd64</code> / <code>arm64</code></td>
              <td>便携压缩包 <code>.zip</code>（内含 <code>portable.arcssh</code>）</td>
              <td>解压即用，配置文件与加密库自动落盘至可执行文件旁 <code>data/</code> 目录，升级保留便携数据，不写入系统用户目录。</td>
            </tr>
            <tr>
              <td><strong>macOS 通用版</strong><br /><code>arm64</code> + <code>amd64</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-macos-universal.dmg</code> / <code>.zip</code></td>
              <td>Apple Silicon 与 Intel 通用二进制，拖入 <code>/Applications</code> 即可使用；<code>ArcSSH.app</code> 内部同时附带通用架构 <code>arcssh-mcp</code>。</td>
            </tr>
            <tr>
              <td><strong>Linux 原生包</strong><br /><code>amd64</code> / <code>arm64</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-linux-&lt;arch&gt;.deb</code><br /><code>.rpm</code> / <code>.AppImage</code></td>
              <td>标准安装路径为 <code>/usr/bin/arcssh</code> 与 <code>/usr/bin/arcssh-mcp</code>，自动注册桌面入口与图标；<code>AppImage</code> 支持即下即用。</td>
            </tr>
            <tr>
              <td><strong>Android 移动端</strong><br /><code>Android 8.0+</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-android-universal.apk</code></td>
              <td>内含 <code>arm64-v8a</code>、<code>armeabi-v7a</code>、<code>x86_64</code> 共享库，适配 Android 15+ 16 KB ELF 页对齐；集成 AndroidKeyStore、前台服务保活与移动端扩展功能键栏。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="verify-checksums">校验安装包完整性</h2>
      <p>安装前建议核对发布页提供的 <code>SHA256SUMS.txt</code>，确保传输过程未被篡改：</p>
      ${codeBlock(
        "PowerShell (Windows)",
        `Get-FileHash .\\ArcSSH-${version}-windows-amd64-setup.exe -Algorithm SHA256
# Windows ARM64：
Get-FileHash .\\ArcSSH-${version}-windows-arm64-setup.exe -Algorithm SHA256`,
        "复制"
      )}
      ${codeBlock(
        "Bash (macOS / Linux)",
        `shasum -a 256 -c SHA256SUMS.txt --ignore-missing
# Linux 若无 shasum 可使用 sha256sum：
sha256sum -c SHA256SUMS.txt --ignore-missing`,
        "复制"
      )}

      <h2 id="data-directories">三态数据目录与便携模式</h2>
      <p>ArcSSH 按固定优先级解析配置、日志与密钥保险库存放目录，开发版（<code>-tags dev</code>）与正式版采用独立单实例标识与数据隔离，可同时并行运行：</p>
      <ol>
        <li><strong>环境变量显式覆盖</strong>：设置 <code>ARCSSH_DATA_DIR</code> 时优先使用指定路径（仅当运行在非标准路径模式下，生成 MCP 客户端配置才自动附带该环境变量）。</li>
        <li><strong>便携模式</strong>：在可执行文件同目录放置空标记文件 <code>portable.arcssh</code> 时，数据全部写入旁侧目录，跨电脑拷贝统一走 <code>&lt;DataDir&gt;/.master.key</code> AES-256-GCM 加密。</li>
        <li><strong>系统标准目录</strong>：
          <ul>
            <li>Windows：<code>%APPDATA%\\ArcSSH</code></li>
            <li>macOS：<code>~/Library/Application Support/ArcSSH</code></li>
            <li>Linux：<code>~/.config/arcssh</code>（或 <code>$XDG_CONFIG_HOME/arcssh</code>）</li>
            <li>Android：应用私有目录 <code>filesDir/arcssh</code></li>
          </ul>
        </li>
      </ol>

      <h2 id="first-session">五分钟快速上手与多格式搬家</h2>
      <h3 id="import-migration">一键导入现有主机资产</h3>
      <p>无需逐台重新录入。在主界面选择「导入」即可预览、去重并自动还原分组与跳板链（<code>ProxyJump</code>）：</p>
      <ul>
        <li><strong>配置文件与终端工具</strong>：<code>~/.ssh/config</code>（含 <code>ProxyCommand</code>、<code>IdentitiesOnly</code>、多 <code>IdentityFile</code>、<code>CertificateFile</code>、<code>ForwardAgent</code> 与保活参数）、MobaXterm、FinalShell、Xshell（<code>.xsh</code> / <code>.xts</code>）、SecureCRT、PuTTY、Tabby、WindTerm、WinSCP 与 CSV。</li>
        <li><strong>安全边界防护</strong>：导入器强制执行单文件 16 MiB、归档 64 MiB、条目 5,000 条与目录深度 32 层上限，并自动识别 UTF-16 与 GB18030 编码。</li>
      </ul>

      <h3 id="cli-launch">常用命令行启动参数</h3>
      <p>ArcSSH 主程序兼容外部文件管理器、第三方堡垒机链接与传统客户端参数调用：</p>
      ${codeBlock(
        "CLI Usage",
        `# 在指定目录打开本地终端（可配合 --reuse-window 复用已有窗口）
arcssh --local-shell=powershell --dir "D:\\workspace\\project" --reuse-window

# 静默启动常驻系统托盘（适合开机自启）
arcssh --background

# 兼容协议深链接与传统工具参数
arcssh "ssh://ops@10.0.0.12:22"
arcssh -ssh 10.0.0.12 -l ops -P 22`,
        "复制"
      )}
    `
  };

  const mcpGovernance = {
    id: "mcp-governance",
    category: "核心架构",
    eyebrow: "受控 AI 运维网关",
    title: "7 层 fail-closed SSH MCP 安全治理",
    navTitle: "7 层 SSH MCP 安全治理",
    lead: "把「能不能看」「能不能改」「在哪台机改哪个目录」「高危操作由谁点头」全部收敛进可审计的 Go 网关，桌面未就绪时高危动作严格拒绝执行。",
    description:
      "详解 ArcSSH 的 7 层 fail-closed SSH MCP 安全模型、POSIX 词法命令风控、双模单入口自动降级、16 个工具清单、8 款 AI 客户端一键配置与零捆绑 ACP 接入。",
    bodyHtml: `
      <h2 id="seven-layers">7 层纵深防御架构</h2>
      <p>不同于把明文私钥塞给大模型的直连插件，ArcSSH 将全部 SSH 凭据留在本机，只通过独立双模二进制 <code>arcssh-mcp</code> 向外部 AI 客户端暴露受控能力：</p>
      <div class="diagram-card">
        <svg viewBox="0 0 780 230" width="780" height="230" role="img" aria-label="ArcSSH 7 层 fail-closed SSH MCP 安全管道示意图" style="display:block;margin:0 auto;font-family:var(--font-sans);">
          <defs>
            <marker id="arr-zh" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>
          <rect x="10" y="24" width="136" height="62" rx="8" fill="var(--surface)" stroke="var(--border-strong)" />
          <text x="78" y="49" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">AI 客户端</text>
          <text x="78" y="69" text-anchor="middle" font-size="11" fill="var(--text-secondary)">stdio / HTTP 单入口</text>

          <line x1="146" y1="55" x2="178" y2="55" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-zh)" />

          <rect x="182" y="14" width="248" height="84" rx="8" fill="var(--accent-soft)" stroke="var(--accent-border)" />
          <text x="306" y="37" text-anchor="middle" font-size="12" font-weight="700" fill="var(--accent)">第 1–4 层：静态策略与硬锁</text>
          <text x="306" y="57" text-anchor="middle" font-size="11" fill="var(--text)">1. 主机可见范围 · 2. 5 级继承 · PathScope</text>
          <text x="306" y="76" text-anchor="middle" font-size="11" fill="var(--text)">3. readOnly / isProduction · 4. 一键全局只读</text>

          <line x1="430" y1="55" x2="462" y2="55" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-zh)" />

          <rect x="466" y="14" width="302" height="84" rx="8" fill="var(--warn-soft)" stroke="var(--warn-border)" />
          <text x="617" y="37" text-anchor="middle" font-size="12" font-weight="700" fill="var(--warn)">第 5 层：POSIX 词法级命令风控</text>
          <text x="617" y="57" text-anchor="middle" font-size="11" fill="var(--text)">8 KiB 上限 · 17 类外壳递归解包 · 管道喂入追踪</text>
          <text x="617" y="76" text-anchor="middle" font-size="11" fill="var(--text)">防锁死规则：极高危要求输入 CONFIRM + 安全建议</text>

          <line x1="617" y1="98" x2="617" y2="128" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-zh)" />

          <rect x="404" y="132" width="364" height="84" rx="8" fill="var(--danger-soft)" stroke="var(--danger-border)" />
          <text x="586" y="155" text-anchor="middle" font-size="12" font-weight="700" fill="var(--danger)">第 6 层：桌面审批桥与单入口自动降级</text>
          <text x="586" y="175" text-anchor="middle" font-size="11" fill="var(--text)">展示完整未截断命令逐次确认；防策略代际漂移</text>
          <text x="586" y="194" text-anchor="middle" font-size="11" fill="var(--text)">桌面关闭 -&gt; 只读可用 / 高危写操作 fail-closed 拒绝</text>

          <line x1="404" y1="174" x2="366" y2="174" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-zh)" />

          <rect x="10" y="132" width="352" height="84" rx="8" fill="var(--success-soft)" stroke="var(--success-border)" />
          <text x="186" y="155" text-anchor="middle" font-size="12" font-weight="700" fill="var(--success)">第 7 层：输出脱敏 + 假名化 + 审计留痕</text>
          <text x="186" y="175" text-anchor="middle" font-size="11" fill="var(--text)">256 KiB 截断 · PEM / Token / 密码与已知密钥擦除</text>
          <text x="186" y="194" text-anchor="middle" font-size="11" fill="var(--text)">可选主机名 / IP 可逆假名脱敏 · UTF-8 安全分页</text>
        </svg>
        <div class="diagram-caption">ArcSSH 7 层 fail-closed SSH MCP 控制面执行流</div>
      </div>

      <ol>
        <li><strong>主机可见范围隔离（Visibility）</strong>：策略可设为全部可见或仅显式授权的白名单分组与主机，未授权主机甚至不会出现在 <code>arcssh_list_hosts</code> 中。</li>
        <li><strong>5 级权限继承与目录白名单（PathScope）</strong>：按「全局默认 → 分组规则 → 主机规则 → 远端路径白名单 → 自定义规则」逐级计算，权限默认单向收紧。</li>
        <li><strong>主机只读锁与生产保护锁</strong>：开启 <code>readOnly</code> 或 <code>isProduction</code> 后，外部客户端无法覆盖放行；高危或生产写操作严禁设置“一小时免审”，必须逐次弹窗批准。</li>
        <li><strong>一键紧急全局只读锁（EmergencyReadOnly）</strong>：遇到异常时标题栏一键全局锁死写操作，同时自动作废所有挂起中的审批请求（<code>Policy.Generation</code> 递增使旧审批立即失效）。</li>
        <li><strong>POSIX 词法级风控引擎</strong>：纯词法语法解析（<code>8 KiB</code> 输入上限、10 层嵌套上限、4,000 步预算），支持单双引号、变量替换、大括号展开，并能<strong>递归解包 17 类外壳与包装器</strong>（<code>sudo</code>、<code>doas</code>、<code>env</code>、<code>nohup</code>、<code>timeout</code>、<code>xargs</code>、<code>sh -c</code>、<code>bash -c</code>、<code>eval</code>、<code>find -exec</code>、<code>docker exec</code>、<code>kubectl exec</code> 等）以及追踪 <code>echo ... | sh</code> 管道喂入；对停用 <code>sshd</code>/网络、改写 <code>/etc/ssh</code> 或 <code>/etc/shadow</code>、未带 <code>\${VAR:?}</code> 守卫的递归删除等极高危动作要求输入精确确认词 <code>CONFIRM</code> 并附上安全替代建议。</li>
        <li><strong>未截断桌面审批与防漂移校验</strong>：审批窗口完整显示拟执行命令与主机配置绑定哈希，防止审批期间配置被篡改。</li>
        <li><strong>输出脱敏、假名化与审计</strong>：返回 AI 前通过行级快路径自动抹除 PEM 私钥块、AWS/GitHub/GitLab/Slack/Stripe/JWT 令牌、URL 凭据与已解密主机密钥，限制 256 KiB 输出（按 UTF-8 字符边界切片不产生乱码），并支持开启 <code>mcpPseudonymize</code> 对主机名和 IP 进行会话级可逆假名替换。</li>
      </ol>

      <h2 id="single-entry-degradation">双模单入口与自动降级机制</h2>
      <p>大多数 AI 客户端只需在配置文件里登记<strong>唯一一条命令入口</strong>（<code>~/.arcssh/bin/arcssh-mcp</code>，<code>stdio</code> 模式）。运行时 <code>arcssh-mcp</code> 会自动完成状态感知与平滑降级：</p>
      <ul>
        <li><strong>在线模式（桌面端运行中）</strong>：优先读取数据目录下的 <code>mcp-bridge.json</code> 本地桥接凭据，将请求经 <code>127.0.0.1</code> Bearer Token 通道转发给运行中的桌面端，共享已有 SSH 连接池、服务状态与桌面交互式审批弹窗（遇到 <code>HTTP 404</code> 会话过期会自动静默续期重连）。</li>
        <li><strong>自动降级为离线只读引擎（桌面端已关闭）</strong>：当桌面端未启动或连接失败时，<code>arcssh-mcp</code> 自动以只读模式打开本地数据目录运行全部只读诊断、日志与服务查询工具；一旦遇到必须人工批准的高危写操作或打开桌面终端请求，直接返回 <code>APPROVAL_DESKTOP_REQUIRED</code> / <code>DESKTOP_REQUIRED</code> 错误，<strong>绝不绕过审批降级放行</strong>。</li>
        <li><strong>异常保活与父进程退出零轮询回收</strong>：即使数据目录或系统凭据库尚未解锁，<code>arcssh-mcp</code> 也不会直接崩溃 EOF，而是保持 JSON-RPC 存活并在调用工具时返回清晰排障文本；Windows 下使用内核级父进程时间核对与等待句柄零轮询监测防孤儿僵尸进程。</li>
      </ul>

      <h2 id="mcp-tools">16 个内置 MCP 工具全表</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>分类</th>
              <th>工具名称</th>
              <th>能力说明与安全约束</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td rowspan="2"><strong>只读诊断（10 个）</strong></td>
              <td><code>arcssh_list_hosts</code>、<code>arcssh_list_services</code>、<code>arcssh_host_status</code>、<code>arcssh_discover_services</code></td>
              <td>按可见权限列出主机、已挂载服务、实时 CPU/内存/磁盘/网络/延迟及发现监听端口与日志路径（不含明文密码）。</td>
            </tr>
            <tr>
              <td><code>arcssh_sftp_list</code>、<code>arcssh_sftp_read</code>、<code>arcssh_sftp_tail</code>、<code>arcssh_exec_readonly</code>、<code>arcssh_exec_batch_readonly</code>、<code>arcssh_exec_poll</code></td>
              <td>目录列举、受限文本读取、大日志尾部/分段读取、词法校验放行的只读命令、2–20 台并发只读巡检及异步任务分页拉取（读取敏感凭据路径强制提级审批）。</td>
            </tr>
            <tr>
              <td><strong>受控执行与传输（6 个）</strong></td>
              <td><code>arcssh_exec</code>、<code>arcssh_exec_start</code>、<code>arcssh_exec_stop</code>、<code>arcssh_sftp_write</code>、<code>arcssh_sftp_relay</code>、<code>arcssh_open_terminal</code></td>
              <td>同步命令执行、长任务异步启动与停止、原子写文件（自动受 PathScope 与系统路径高危防线限制）、跨主机零落盘中转与唤起桌面终端标签。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="client-setup">8 款 AI 客户端一键配置与稳定路径</h2>
      <p>在桌面端点击 <strong>设置 → 扩展 → MCP 安全网关</strong>（或标题栏 <strong>MCP</strong> 按钮）：</p>
      <ol>
        <li>点击 <strong>安装到 <code>~/.arcssh/bin</code></strong>，将随包附带的 <code>arcssh-mcp</code> 原子复制到固定路径，跨版本升级无需反复改客户端配置。</li>
        <li>选择目标客户端（<strong>Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Codex、Antigravity、OpenCode</strong>），点击 <strong>预览写入</strong> 即可在生成 <code>.bak</code> 备份后自动增量合并进对应 JSON 或 TOML 配置（如 Codex 的 <code>~/.codex/config.toml</code> 与 VS Code 的 <code>servers</code> 字段）。</li>
      </ol>
      ${codeBlock(
        "通用 stdio 配置示例 (JSON)",
        `{
  "mcpServers": {
    "arcssh": {
      "command": "~/.arcssh/bin/arcssh-mcp"
    }
  }
}`,
        "复制"
      )}

      <h2 id="acp-assistant">零捆绑 ACP AI 助手抽屉</h2>
      <p>ArcSSH 坚持不向安装包捆绑 Node.js 或重型代理运行时，而是通过标准 <strong>ACP (<code>acp-stdio</code>)</strong> 自动探测本机已安装的 <strong>7 款终端 AI 代理</strong>：<strong>OpenAI Codex CLI、Antigravity CLI、Claude Code CLI、Gemini CLI、OpenCode CLI、Kiro CLI、Qwen Code CLI</strong>，支持多轮持久化对话与实时运行状态追踪，并强制拦截外部代理试图通过本地自建工具绕过 7 层 SSH 网关的行为。</p>
    `
  };

  const largeLogsSftp = {
    id: "large-logs-sftp",
    category: "核心架构",
    eyebrow: "高性能文件与阅读引擎",
    title: "毫秒级大日志引擎与 4 路 SFTP 架构",
    navTitle: "毫秒级大日志与 4 路 SFTP",
    lead: "面向动辄数百 MB 的线上服务日志与海量小文件目录：用单往返对齐窗口、池化只读句柄、64 路流式检索与 4 路并发 SFTP 消灭卡顿。",
    description:
      "深入拆解 ArcSSH v0.12.0 大日志极速引擎（SftpOpenFileSmart、96 KB 首屏、256 KB 预取、largeReadPool、64 路流检索）、4 路并发 SFTP、SWR 32 MiB 缓存、跨机零落盘中转、CodeMirror 6 与 SSH Bridge。",
    bodyHtml: `
      <h2 id="large-log-engine">毫秒级大日志阅读器（v0.12.0）</h2>
      <p>传统终端或 SFTP 编辑器遇到 50 MB 以上的日志往往先整包下载再渲染，导致主线程卡死。ArcSSH 通过前后端协同流式窗口彻底绕开全量加载：</p>
      <div class="diagram-card">
        <svg viewBox="0 0 780 170" width="780" height="170" role="img" aria-label="ArcSSH 大日志首屏 1-RTT 打开与 256 KB 静默预取流水线" style="display:block;margin:0 auto;font-family:var(--font-sans);">
          <defs>
            <marker id="arr-log-zh" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>
          <rect x="12" y="28" width="175" height="96" rx="8" fill="var(--accent-soft)" stroke="var(--accent-border)" />
          <text x="99" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--accent)">1. SftpOpenFileSmart</text>
          <text x="99" y="77" text-anchor="middle" font-size="11" fill="var(--text)">单次 SFTP 往返探测类型</text>
          <text x="99" y="96" text-anchor="middle" font-size="11" fill="var(--text)">大文件直出 96 KB 边界首屏</text>

          <line x1="187" y1="76" x2="215" y2="76" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-log-zh)" />

          <rect x="219" y="28" width="175" height="96" rx="8" fill="var(--surface)" stroke="var(--border-strong)" />
          <text x="306" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">2. largeReadPool 池化</text>
          <text x="306" y="77" text-anchor="middle" font-size="11" fill="var(--text)">复用只读句柄 + SkipStat</text>
          <text x="306" y="96" text-anchor="middle" font-size="11" fill="var(--text)">1-RTT 翻页 · 截断自愈</text>

          <line x1="394" y1="76" x2="422" y2="76" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-log-zh)" />

          <rect x="426" y="28" width="166" height="96" rx="8" fill="var(--surface)" stroke="var(--border-strong)" />
          <text x="509" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">3. 前端 LRU + 预取</text>
          <text x="509" y="77" text-anchor="middle" font-size="11" fill="var(--text)">后台静默预取相邻 256 KB</text>
          <text x="509" y="96" text-anchor="middle" font-size="11" fill="var(--text)">16 片 / 4 MB LargeChunkCache</text>

          <line x1="592" y1="76" x2="620" y2="76" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-log-zh)" />

          <rect x="624" y="28" width="144" height="96" rx="8" fill="var(--success-soft)" stroke="var(--success-border)" />
          <text x="696" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--success)">4. 全文查找与追尾</text>
          <text x="696" y="77" text-anchor="middle" font-size="11" fill="var(--text)">rg/grep 单次并行 exec</text>
          <text x="696" y="96" text-anchor="middle" font-size="11" fill="var(--text)">64 路 SFTP 流回退</text>
        </svg>
        <div class="diagram-caption">单往返首屏直出、句柄池化翻页与无阻塞搜索渲染链路</div>
      </div>
      <ul>
        <li><strong>单往返智能打开与邻块预取</strong>：<code>SftpOpenFileSmart</code> 在同一 SFTP 往返序列中完成状态探测并识别文本/日志（日志取末尾 96 KB 边界对齐窗口，普通文件取头部），首屏绘制后立即于后台静默预取相邻 256 KB 缓冲块。</li>
        <li><strong>池化句柄与 1-RTT 翻页</strong>：服务端维护 <code>largeReadPool</code> 只读 SFTP 句柄（外部发生写入、重命名或删除时自动失效，日志文件发生截断时自动重探恢复），翻页阶段启用 <code>SkipStat</code> 省去冗余 Stat 往返，前端同步维护 <strong>16 片 / 4 MB</strong> 的 <code>LargeChunkCache</code> LRU 缓存。</li>
        <li><strong>双路径全文检索与精准跳行</strong>：常规 Unix 服务器使用单次 <code>exec</code> 并行完成 <code>stat</code> 与 <code>rg</code> / <code>grep</code>；遇到 GBK 编码、sudo 提权或缺少远程命令行工具时无缝回退至 <strong>64 路并发 <code>f.WriteTo</code></strong> SFTP 字节流扫描与字节预筛。</li>
        <li><strong>排障友好交互</strong>：支持 160 ms 节流进度滑块实时预览、120 ms 滚动状态节流、O(chunks) 复杂度级别计数（<code>ERROR</code> / <code>WARN</code> / <code>INFO</code> 一键筛选）以及 1.5 秒追尾轮询与日志轮转自愈。</li>
      </ul>

      <h3 id="log-benchmarks">实测基准数据（50 MB <code>net.Pipe</code> &amp; 桌面端）</h3>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>操作场景</th>
              <th>实测结果</th>
              <th>对比与工程条件说明</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>50 MB 大文件智能打开（<code>SftpOpenFileSmart</code>）</td>
              <td><code>0.27 ms</code></td>
              <td>Go <code>net.Pipe</code> 内存管道 SFTP 基准测试。</td>
            </tr>
            <tr>
              <td>50 MB SFTP 流式全文检索</td>
              <td><code>47.85 ms</code></td>
              <td>对比旧基线 <code>70.12 ms</code> 提速约 31.8%（64 路并发流 + 字节预筛）。</td>
            </tr>
            <tr>
              <td>50 MB 精确跳行（Line Jump）</td>
              <td><code>27.04 ms</code></td>
              <td>对比旧基线 <code>38.84 ms</code> 提速约 30.4%。</td>
            </tr>
            <tr>
              <td>前端 20,000 行窗口合并 / 级别统计 / 折叠检索</td>
              <td><code>0.41 µs – 1.58 ms</code></td>
              <td>20,000 行窗口合并 <code>1.43 ms</code>、O(chunks) 计数 <code>0.60 µs</code>、ASCII 大小写折叠搜索 <code>1.58 ms</code>。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="sftp-architecture">4 路并发 SFTP、双栏管理与跨机中转</h2>
      <ul>
        <li><strong>4 通道并发与 SWR 32 MiB 目录缓存</strong>：SFTP 工作池默认开启 4 路并发传输通道；目录列表采用 SWR <code>0 ms</code> 瞬间命中渲染并设 <strong>32 MiB</strong> 全局估算字节 LRU 上限；超过 64 个符号链接时主目录先呈现，符号链接信息通过 <code>sftp:entries-updated</code> 事件异步增量合并，不阻塞列表首屏。</li>
        <li><strong>原始字节寻址（<code>RawPath</code>）与 12 种编码</strong>：全面使用 <code>SftpEntry.RawPath</code> 作为服务端寻址主键，并支持切换终端与文件名编码（包括 <code>UTF-8</code>、<code>GB18030</code>、<code>GBK</code> 等全部 12 种字符集），兼容遗留中文政企服务器。</li>
        <li><strong>生产安全的传输与冲突弹窗</strong>：普通上传/下载在写入前执行 <code>Lstat</code> 预检并弹出覆盖/跳过/保留副本/合并确认框（目录冲突默认安全焦点落于合并），覆盖过程采用暂存文件 + 末尾 <code>64 KiB</code> SHA-256 断点续传校验 + 原子重命名。</li>
        <li><strong>跨机零本地落盘流式打包中转</strong>：两台远端主机互传文件/目录时直接在内存中管道流式打包（<code>tar+zstd/gzip</code>）并转发，不占用本地磁盘；遇到禁 SFTP 子系统的嵌入式或 OpenWrt 设备时自动回退至内置 <strong>SCP</strong> 通道。</li>
      </ul>

      <h2 id="editor-and-bridge">CodeMirror 6 在线编辑与 SSH Bridge</h2>
      <ul>
        <li><strong>按需懒加载编辑器</strong>：仅在打开代码文件时动态加载 CodeMirror 6（拆分 16 种语言包，避免冷启动解析开销）；保存前校验远端基线修订号防并发静默覆盖，提供行级 LCS Diff 预览、自动生成 <code>.bak</code> 备份及一键配置语法校验回滚。</li>
        <li><strong>统一查找替换</strong>：编辑器与大日志阅读器共享 JetBrains / VS Code 风格的 <code>Ctrl+F</code> / <code>Ctrl+R</code> / <code>Ctrl+G</code>（支持正则、区分大小写、全词、保留大小写及选区替换）。</li>
        <li><strong>SSH Bridge（本地 IDE 直连）</strong>：支持一键在本地已安装的 <strong>VS Code、Cursor、Windsurf、JetBrains IDE</strong> 打开受跳板机或 MFA 保护的远端目录；底层的 <code>arcssh-mcp proxy &lt;alias&gt;.arcssh</code> 子命令跳过非必要初始化，实现 <strong>&lt;8 ms</strong> 冷启跳板复用。</li>
      </ul>
    `
  };

  return [home, gettingStarted, mcpGovernance, largeLogsSftp];
}
