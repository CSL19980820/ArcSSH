import { SITE_INFO } from "../config/site-meta.mjs";
import { codeBlock } from "../lib/layout.mjs";

export function buildZhEvalOpsPages({ version }) {
  const syncSecurity = {
    id: "sync-security",
    category: "核心架构",
    eyebrow: "零明文保险库与多端同步",
    title: "端到端加密云同步、离线备份与密钥安全架构",
    navTitle: "加密云同步与密钥安全",
    lead: "主密钥由四大操作系统硬件/系统级凭据库直接托管，同步数据在离开本机前先用 Argon2id + AES-256-GCM 信封 v2 加密，绝不把明文秘密交给任何云端或备份文件。",
    description:
      "详解 ArcSSH AES-256-GCM 凭据保险库、四端密钥托管不误覆盖保障、4 后端端到端加密云同步（WebDAV/S3/GitHub Gist/Gitee Gist）、HLC 合并与 .arcsshbak 离线加密备份。",
    bodyHtml: `
      <h2 id="vault-and-keystore">零明文密钥保险库与防误覆盖机制</h2>
      <p>所有主机密码、私钥口令、<code>TOTPSecret</code>、终端自动填充秘钥引用与环境变量秘钥在落盘前统一以 <strong>AES-256-GCM</strong>（格式标识 <code>gcm:v1:</code>）加密，且完全兼容旧版 Windows <code>dpapi:v1:</code> 密文迁移。</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>平台 / 运行模式</th>
              <th>主密钥托管机制</th>
              <th>异常防护细节</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Windows</strong></td>
              <td>Windows DPAPI</td>
              <td>与当前系统用户凭据绑定保护主密钥。</td>
            </tr>
            <tr>
              <td><strong>macOS</strong></td>
              <td>macOS Keychain</td>
              <td>严格解析 <code>security</code> 退出码 <code>44</code>（<code>errSecItemNotFound</code>）才判不存在；遇锁定、取消或超时返回 <code>ErrKeystoreDenied</code>，<strong>绝不静默覆盖旧密钥</strong>。</td>
            </tr>
            <tr>
              <td><strong>Linux</strong></td>
              <td>Secret Service（<code>libsecret</code>）</td>
              <td>严格区分拒访与密钥库不可用；检测到已有密文但密钥缺失时返回明确 <code>ErrKeyLost</code>，须用户显式受控重置。</td>
            </tr>
            <tr>
              <td><strong>Android</strong></td>
              <td>AndroidKeyStore</td>
              <td>结合硬件级安全模块保护本地主密钥，并支持系统生物识别锁屏拦截。</td>
            </tr>
            <tr>
              <td><strong>便携模式（全平台）</strong></td>
              <td><code>&lt;DataDir&gt;/.master.key</code></td>
              <td>跨机拷贝数据目录时（含 Windows）统一通过数据目录下密钥文件走 AES-256-GCM 解密，脱离特定机器绑死。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3 id="auth-hardening">FIDO2 硬件密钥、证书、TOTP 与防误触填充</h3>
      <ul>
        <li><strong>零 CTAP 驱动 FIDO2（<code>sk-*</code>）</strong>：仅在服务端接受对应安全密钥公钥时才拉起连接专属的短命 <code>ssh-agent</code>，通过 <code>0700</code> 私有目录 + 当前用户独占 ACL 与 <code>SSH_ASKPASS</code> 回调引导用户触碰/输 PIN，握手结束立即销毁。</li>
        <li><strong>延迟解锁与证书支持</strong>：支持 OpenSSH 用户证书（自动探测 <code>&lt;key&gt;-cert.pub</code>）、PuTTY <code>.ppk</code> v2/v3（含 Argon2id）与加密 PKCS#8；<code>IdentitiesOnly=true</code> 时先筛公钥再提交 Agent，且仅当服务端真正要求签名时才弹窗索要私钥口令。</li>
        <li><strong>内置 TOTP / HOTP 与安全自动填充</strong>：在 150 ms 远端输出静默后仅检查当前光标行，<strong>严禁在备用屏（如 vim / top）触发</strong>，通过输入染色标记排除用户手敲回显，并实施单次触发上锁防止弱网死循环锁死账号。</li>
        <li><strong>主密码应用锁与 <code>known_hosts</code> 管理</strong>：提供独立 AppLock 与失败指数退避；可视化 <code>known_hosts</code> 管理界面支持搜索及基于文件摘要的 CAS 乐观锁安全删除（保留原有注释、<code>@cert-authority</code> 与 <code>@revoked</code> 条目）。</li>
      </ul>

      <h2 id="e2ee-cloud-sync">4 后端端到端加密云同步</h2>
      <p>ArcSSH 支持 <strong>WebDAV、S3 兼容对象存储、GitHub Gist、Gitee Gist</strong> 四大同步后端，并在协议层与并发控制上做了全面工程加固：</p>
      <ul>
        <li><strong>信封 v2 与 AAD 全参数绑定</strong>：使用用户独立同步口令经 <code>Argon2id</code> 派生密钥后执行 AES-256-GCM 加密，信封 v2 将版本、KDF 参数、盐值与压缩标记全部绑定进 GCM 认证附加数据（AAD）防篡改；解密强验 KDF 参数安全上限（<code>Time ∈ [1,16]</code>、<code>Memory ≤ 1 GiB</code>、<code>Threads ∈ [1,16]</code>）防恶意构造包 DoS，同时向下兼容读取 v1 信封。</li>
        <li><strong>HLC 混合逻辑时钟 + 90 天墓碑 + 缩水熔断</strong>：每条同步记录携带抗时钟回拨的混合逻辑时钟（<code>HLC</code>，拒绝超前 7 天以上的恶意未来时间戳）及 90 天自动清理删除墓碑；执行“先拉后推”合并锁与 <code>CheckShrinkGuard</code> 异常缩水保护，多台设备并发改不同主机时互不覆盖。</li>
        <li><strong>12 项细粒度同步范围（<code>SyncScopes</code>）</strong>：可自由勾选主机、分组、密钥、身份、代理、代码片段、服务与隧道等同步粒度；关闭某个分类时只停止本地修改上传，<strong>保留云端已有分类数据不被误删</strong>。</li>
        <li><strong>后端协议适配与安全默认</strong>：
          <ul>
            <li>默认强制校验 <code>HTTPS</code>（仅放行本机回环地址，或由用户仅在本机显式开启局域网 HTTP 开关 <code>AllowInsecureHTTP</code>）；Gist 严格禁用明文 HTTP。</li>
            <li><strong>WebDAV</strong>：兼容 AList / OpenList 下载 302 跳转（跨源剥离认证头与 Cookie、禁止 HTTPS→HTTP 降级、缺 ETag 时执行 <code>PROPFIND Depth:0</code> 前后双检）。</li>
            <li><strong>S3 兼容存储</strong>：支持 PathStyle 与 VirtualHost 切换，遇不支持条件请求的存储自动降级为 <code>HEAD</code> 核对 ETag 后上传。</li>
            <li><strong>GitHub Gist</strong>：留空 Token 时可在支持环境自动通过本机 <code>gh auth token</code> 动态取票不落盘，大文件截断时自动回拉 Raw URL 并校长度。</li>
          </ul>
        </li>
      </ul>

      <h2 id="offline-backup">单文件离线加密备份（<code>.arcsshbak</code>）</h2>
      <p>面向无公网或严苛内网环境跨电脑迁移，ArcSSH 提供独立口令单文件离线备份格式 <code>.arcsshbak</code>：</p>
      <ul>
        <li><strong>高强度独立封装</strong>：强制口令不少于 8 个字符，走 Argon2id + gzip + AES-256-GCM 封装，文件与解压载荷上限均严格限制在 <strong>64 MiB</strong>。</li>
        <li><strong>干净的跨机边界</strong>：完整导出主机、分组、钥匙串、身份、代理档案、代码片段、服务、隧道与 <code>known_hosts</code>（支持可选剔除本地私钥）；<strong>故意排除本机硬件绑定主密钥与云同步 Token/Secret</strong>，避免敏感凭据随备份包意外扩散。</li>
        <li><strong>恢复前安全快照</strong>：导入 <code>.arcsshbak</code> 覆盖前自动在本地留存 <code>before-restore</code> 快照，误导入时可随时一键回退。</li>
      </ul>
    `
  };

  const compareFaq = [
    {
      q: "ArcSSH 与 Motty、Netcatty 最大的架构区别是什么？",
      a: "ArcSSH 采用 Go 网络内核搭配 Wails v2 原生系统 WebView 与 React 19，包体仅约 13–14 MB 且支持原生 Android；Motty 使用 Go + 自研 Viva 纯 GPU 渲染桌面引擎；Netcatty 基于 Electron 45，UI 主题与插件丰富但常态体积和内存明显更大。"
    },
    {
      q: "什么情况下不建议优先选择 ArcSSH？",
      a: "如果你强依赖 iOS / iPadOS 客户端，建议选择 Termius；如果你需要内嵌 VNC / RDP 图形桌面或 Mosh 移动弱网会话，Motty 或 Netcatty 更合适；如果你重度依赖串口 Serial 或社区插件市场，Tabby、Netcatty 或 WindTerm 会更匹配。"
    },
    {
      q: "ArcSSH 的 SSH MCP 和其他工具内置 AI 助手有什么不同？",
      a: "ArcSSH 不把大模型私钥直接绑在客户端里，而是通过独立的双模 arcssh-mcp 进程和 7 层 fail-closed 权限网关（含词法命令风控、桌面未截断命令逐次确认及假名脱敏）去安全服务外部 AI 客户端，并可零捆绑挂载 7 款本机 CLI 代理。"
    }
  ];

  const compare = {
    id: "compare",
    category: "选型与演进",
    eyebrow: "公开源码与工程实证横向对比",
    title: "客观透明的竞品对比：ArcSSH vs 同类 SSH 工具",
    navTitle: "客观竞品对比",
    lead: "不夸大优势、不回避短板、不做虚假跑分。对照源码与公开版本能力，如实列出 ArcSSH 与 Motty、Netcatty、Termius、Tabby、WindTerm 的真实边界与选型建议。",
    description:
      "客观对比 ArcSSH v0.12.0 与 Motty、Netcatty、Termius、Tabby、WindTerm：详细列出 ArcSSH 领先之处、ArcSSH 目前落后之处（如缺 iOS、Mosh、RDP/VNC）及不同场景选型指南。",
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: compareFaq.map((item) => ({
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
      <h2 id="matrix">六款工具核心维度对照表</h2>
      <p>以下基于 <strong>ArcSSH v${version}</strong> 当前源码及各工具公开文档与发行包形态整理，只列出可核实的架构与功能事实：</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>对比维度</th>
              <th>ArcSSH (v${version})</th>
              <th>Motty</th>
              <th>Netcatty</th>
              <th>Termius</th>
              <th>Tabby</th>
              <th>WindTerm</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>开源协议与授权</strong></td>
              <td>Apache-2.0 开源免费</td>
              <td>Apache-2.0 开源免费（名称与徽标保留）</td>
              <td>GPL-3.0 开源免费</td>
              <td>闭源；基础免费，高阶特性订阅制</td>
              <td>MIT 开源免费</td>
              <td>部分开源免费</td>
            </tr>
            <tr>
              <td><strong>UI 与底层架构</strong></td>
              <td>Go + Wails v2（系统原生 WebView）+ React 19 / WebGL；Win x64 安装包 13.86 MB</td>
              <td>Go + Viva（Metal / Direct3D / Vulkan 原生 GPU 渲染，无 WebView / JS）</td>
              <td>Electron 45 + React 19 + Monaco；安装包通常 60–180 MB+</td>
              <td>Electron 框架，跨端桌面包体偏重</td>
              <td>Electron 框架，安装包通常 100 MB+</td>
              <td>C / C++ 原生构建，极轻快低占用</td>
            </tr>
            <tr>
              <td><strong>平台覆盖</strong></td>
              <td>Win (x64+ARM64) / macOS / Linux / <strong>Android</strong>（<strong>缺 iOS</strong>）</td>
              <td>macOS / Win (x64+ARM64) / Linux（<strong>缺 Android / iOS</strong>）</td>
              <td>Win x64 / macOS / Linux（<strong>缺 Android / iOS / Win ARM64</strong>）</td>
              <td><strong>Win / macOS / Linux / iOS / Android 全端</strong></td>
              <td>Win / macOS / Linux 桌面为主</td>
              <td>Win / macOS / Linux 桌面为主</td>
            </tr>
            <tr>
              <td><strong>协议支持范围</strong></td>
              <td>SSH / SFTP（SCP 回退）/ Local PTY / <code>-L/-R/-D/HTTP</code> 隧道 / X11（<strong>无 Mosh/RDP/VNC/串口</strong>）</td>
              <td>SSH / SFTP / SCP / Local PTY / 隧道 / X11 + <strong>内置 Mosh、VNC 与 RDP</strong></td>
              <td>SSH / SFTP / Local PTY / 隧道 + <strong>Serial、Mosh、RDP、VNC</strong></td>
              <td>SSH / SFTP / Mosh / 端口转发（高级功能付费）</td>
              <td>SSH / SFTP / Local / <strong>Serial 串口 / Telnet</strong> / 隧道</td>
              <td>SSH / SFTP / Local / <strong>Serial 串口 / Telnet</strong> / 隧道</td>
            </tr>
            <tr>
              <td><strong>大日志与文件编辑</strong></td>
              <td>单往返 <code>SftpOpenFileSmart</code>、64 路流检索、16 语言 CodeMirror 6（LCS Diff / <code>.bak</code>）、4 路 SFTP + 跨机零落盘中转</td>
              <td>1 MiB 内置编辑器 + <code>sudo</code> SFTP / SCP 回退 + 跨机同步（无专门 50 MB 窗口分段器）</td>
              <td>Monaco 编辑器（强制 <code>CRLF→LF</code>）+ 双栏 SFTP + SSH Bridge</td>
              <td>基础 SFTP 与编辑（完整能力需付费）</td>
              <td>基础 SFTP 或通过社区插件补充</td>
              <td>高速编辑、日志高亮与快速传输同步</td>
            </tr>
            <tr>
              <td><strong>AI 助手与 MCP 安全</strong></td>
              <td>独立双模 <code>arcssh-mcp</code>（16 工具、7 层 fail-closed、词法防锁死、<code>CONFIRM</code> 确认、假名脱敏）+ 7 款零捆绑 ACP CLI</td>
              <td>内置直连 Ask/Agent（含凭据脱敏与审批）+ 独立 <code>mcp-serve</code> / HTTP MCP（Observe/Ask）</td>
              <td>内置直连 15 家 LLM 客户端 + 悬浮 MCP 审批（缺独立离线只读守护与防漂移校验）</td>
              <td>内置闭源付费 AI 助手</td>
              <td>依赖第三方社区 AI 插件</td>
              <td>无内置 AI 与 MCP 网关</td>
            </tr>
            <tr>
              <td><strong>免 Agent 监控与同步</strong></td>
              <td>CPU/内存/网速/磁盘 I/O/GPU + 服务发现；4 后端 E2EE（WebDAV/S3/GitHub &amp; Gitee Gist）+ <code>.arcsshbak</code></td>
              <td>分屏资源监控与多机大盘；WebDAV/S3/Gist 同步（HLC+墓碑）+ <code>.mottybak</code></td>
              <td>基础主机探针；零知识多云同步（无 libsecret 时存在明文回退风险）</td>
              <td>无内置监控；成熟的商业云同步与团队协作</td>
              <td>无内置监控；云同步依赖第三方插件</td>
              <td>基础状态指标；配置仅本地存放</td>
            </tr>
            <tr>
              <td><strong>插件扩展生态</strong></td>
              <td>无第三方插件市场（能力内置于核心，保障安全边界与体积）</td>
              <td>无第三方插件市场</td>
              <td>含庞大社区插件平台体系</td>
              <td>闭源集成（无开放插件市场）</td>
              <td>成熟丰富的社区插件生态</td>
              <td>支持自定义会话/脚本配置</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="where-arcssh-leads">ArcSSH 领先之处</h2>
      <div class="compare-panel lead">
        <h3>当前工程实现中优势明显的领域</h3>
        <ul>
          <li><strong>企业级 7 层 fail-closed SSH MCP 与假名脱敏</strong>：把词法级 Shell 风险解析（17 类外壳递归解包、<code>CONFIRM</code> 强确认防锁死、<code>PathScope</code> 白名单、会话级主机/IP 假名替换、8 客户端一键增量配置）与双模单入口自动降级做进了独立开源组件，且零捆绑 Node.js 支持 7 款主流 CLI 代理。</li>
          <li><strong>面向大日志与多文件传输的专门优化</strong>：针对百兆远端日志的 1-RTT 96 KB 窗口打开、256 KB 静默预取、池化句柄与 64 路并发 SFTP 流检索，配合 4 路并发 SFTP、SWR 32 MiB 目录缓存与零本地落盘跨机中转，远超普通在线文本编辑器体验。</li>
          <li><strong>原生桌面体量兼顾真正的 Android 同核移动端</strong>：13.86 MB 级别的桌面原生壳体之外，同时交付复用 >92% Go 核心的原生 Android APK（适配 16 KB 页与 AndroidKeyStore）及 Windows ARM64 原生安装包，PC 与手机可通过同一套 4 后端加密同步或 <code>.arcsshbak</code> 协同。</li>
          <li><strong>免 Agent 服务发现与中文日常友好度</strong>：自动探测远端监听端口、进程与日志路径一键挂载探针，加上主机中文全拼/首字母秒搜、12 种字符编码支持（含 GB18030）、中文输入法全角误触防护与 Windows EDR 死锁自愈，非常贴合一线高强度运维场景。</li>
        </ul>
      </div>

      <h2 id="where-arcssh-lags">ArcSSH 目前落后之处</h2>
      <div class="compare-panel gap">
        <h3>如实坦陈的现存能力差距</h3>
        <ul>
          <li><strong>尚无 iOS / iPadOS 客户端</strong>：目前已经覆盖 Windows、macOS、Linux 与 Android，苹果移动端尚处空白（不如 Termius 桌面 + 移动全覆盖）。</li>
          <li><strong>暂未内置 RDP / VNC 远程桌面与 Mosh / 串口 / Telnet 内核</strong>：ArcSSH 聚焦 SSH / SFTP / Local PTY 与隧道转发，不像 Motty 直接内置了 VNC/RDP 图形远程桌面和 Mosh 协议，也不支持 Netcatty、Tabby、WindTerm 具备的 Serial 串口与 Telnet。</li>
          <li><strong>尚未开放第三方插件市场</strong>：为了把体积控制在 ~14 MB 并守住安全与稳定底线，所有功能都编译在原生核心中，喜欢靠社区插件无限扩展的极客用户会觉得不如 Tabby 或 Netcatty 自由。</li>
          <li><strong>桌面 UI 依赖系统原生 WebView，且缺多人团队 RBAC 协作</strong>：相比 Motty 基于 Viva 的零浏览器纯 GPU 渲染与 WindTerm 的 C++ 原生渲染，ArcSSH 仍需依赖系统 WebView2 / WebKit；同时当前加密同步定位于单人多设备同步，暂不具备 Termius 式的企业多人共享权限（RBAC）协同平台。</li>
        </ul>
      </div>

      <h2 id="how-to-choose">不同场景怎么选</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>你的核心使用场景</th>
              <th>推荐选择</th>
              <th>客观理由</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>日常大量排查线上大日志、用 AI（Claude Code / Cursor / Codex）安全协助运维、需要轻量化桌面 + Android 手机端协同</td>
              <td><strong>优先选 ArcSSH</strong></td>
              <td>大日志引擎、7 层 fail-closed MCP 网关、~14 MB 桌面体积与 Android 同核同步精准命中这些需求。</td>
            </tr>
            <tr>
              <td>需要零 WebView 的纯原生 GPU 界面，且经常在同一个工具里连 VNC / RDP 远程桌面或依赖 Mosh 弱网保活</td>
              <td><strong>优先选 Motty</strong></td>
              <td>Motty 原生内置了 VNC/RDP 与 Mosh 且同样开源轻量（需注意它暂无 Android 客户端）。</td>
            </tr>
            <tr>
              <td>看重极高界面颜值与上百套配色、多协议（串口/RDP/VNC/Mosh）一把梭且不介意 Electron 内存占用</td>
              <td><strong>优先选 Netcatty</strong></td>
              <td>Netcatty 的视觉主题打磨、内置直连 AI 与多协议支持非常全面。</td>
            </tr>
            <tr>
              <td>团队多人共享服务器库、需要 iPhone / iPad 随时应急运维且愿意购买商业订阅</td>
              <td><strong>优先选 Termius</strong></td>
              <td>Termius 在 iOS / iPadOS 与商业团队权限协同上的成熟度目前仍领先开源阵营。</td>
            </tr>
            <tr>
              <td>重度使用串口调试嵌入式硬件、Telnet 或大量特定社区插件</td>
              <td><strong>优先选 Tabby 或 WindTerm</strong></td>
              <td>两款工具在串口与传统终端协议上沉淀深厚；追求 C++ 极低内存可选 WindTerm，追求插件生态可选 Tabby。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="compare-faq">选型常见问题</h2>
      <div class="faq-list">
        ${compareFaq
          .map(
            (item) => `
          <div class="faq-item">
            <h3 class="faq-q">${item.q}</h3>
            <p class="faq-a">${item.a}</p>
          </div>
        `
          )
          .join("")}
      </div>
    `
  };

  const troubleshooting = {
    id: "troubleshooting",
    category: "运维与安全",
    eyebrow: "故障自愈、诊断脱敏与更新安全",
    title: "排障指南与安全更新说明",
    navTitle: "排障指南与安全更新",
    lead: "遇到异常闪退、安全软件卡死、密钥库拒绝访问或需要上报问题时，用这套内置工具链在本地留证、自动自愈并脱敏导出。",
    description:
      "ArcSSH 排障指南：崩溃日志与 1 MiB 轮转机制、一键导出两阶段脱敏诊断报告、Windows EDR 死锁自愈、Ed25519 签名自更新说明及安全漏洞私密汇报。",
    bodyHtml: `
      <h2 id="crash-logs">崩溃日志与运行日志持久化</h2>
      <p>ArcSSH 在启动最早期初始化独立 <code>crashlog</code> 模块，所有日志存放在 <code>&lt;DataDir&gt;/logs/</code> 下（如 Windows 为 <code>%APPDATA%\\ArcSSH\\logs\\</code>）：</p>
      <ul>
        <li><strong>运行日志 1 MiB 自动轮转</strong>：<code>arcssh.log</code> 写入满 <code>1 MiB</code> 自动滚动为 <code>arcssh.log.1</code>，防止长期驻留后台写爆磁盘。</li>
        <li><strong>异常崩溃捕获与 5 份归档</strong>：通过 <code>debug.SetCrashOutput</code> 将 Go 运行时底层崩溃栈写入 <code>crash.log</code>。正常关闭程序会自动清理 0 字节的空 <code>crash.log</code>；若上次非正常退出留下非空崩溃记录，下次启动会自动归档为 <code>crash-&lt;timestamp&gt;.log</code>（保留最近 5 份），并在界面顶部展示温和提示横幅供查看或忽略。</li>
        <li><strong>Windows 无声闪退拦截</strong>：启动初始化失败时不再静默退出，而是直接调用原生 <code>MessageBoxW</code> 对话框展示详细错误与日志目录路径。</li>
      </ul>

      <h2 id="diagnostic-report">一键导出脱敏诊断报告</h2>
      <p>在 <strong>设置 → 诊断与日志</strong> 中点击 <strong>导出诊断报告</strong>（调用 <code>ExportDiagnosticReport</code>），程序会在本地生成一份结构化纯文本 <code>diag-YYYYMMDD-HHMMSS.txt</code>：</p>
      <ul>
        <li><strong>内置内容</strong>：构建版本与提交号、操作系统与架构、数据目录模式、最近 400 行（上限 256 KiB）环形日志缓冲以及最近一份崩溃摘要（最多 64 KiB）。</li>
        <li><strong>两阶段最长优先强制脱敏</strong>：
          <ol>
            <li>第一阶段：按字符长度降序替换已注册的所有真实主机名、IP、登录用户名、代理地址与已知密钥材料，彻底杜绝子串泄露。</li>
            <li>第二阶段：将本机用户主目录规范化为 <code>~</code>，并用正则擦除 PEM 私钥块、URL 内嵌账密、<code>Authorization / Bearer</code> 头、环境变量秘钥、常见平台 Token（<code>sk-</code> / <code>ghp_</code> / <code>AKIA</code> / <code>xox*</code>）、邮箱与 IPv4/IPv6 地址。</li>
          </ol>
        </li>
      </ul>

      <h2 id="edr-deadlock-healing">Windows EDR / DLP 死锁自愈机制</h2>
      <p>部分企业终端安全防护软件（EDR / DLP）会在 Windows 用户态向 <code>ntdll.dll</code>、<code>kernel32.dll</code> 或 <code>kernelbase.dll</code> 的线程控制函数（<code>NtSuspendThread</code>、<code>NtGetContextThread</code>、<code>NtSetContextThread</code>、<code>NtResumeThread</code>）注入挂钩跳转，导致 Go 运行时异步抢占触发偶发假死或死锁。</p>
      <div class="callout">
        <div class="callout-title">零感知启动自检与单次自愈</div>
        <p>ArcSSH 在 Windows 下执行 <code>main()</code> 最早期会只读检查上述底层函数的入口机器码及包装跳转目标是否落出系统受信任 DLL。干净机器零开销；一旦识别出第三方钩子且环境变量未预先设置 <code>GODEBUG=asyncpreemptoff</code>，程序会自动附带 <code>GODEBUG=asyncpreemptoff=1</code> 重新拉起自身一次并退出旧进程，从而彻底规避安全软件钩子导致的死锁。</p>
      </div>
      <p>如果你在排障时需要手动验证或强制覆盖该行为，可在终端中预设环境变量后启动：</p>
      ${codeBlock(
        "PowerShell",
        `$env:GODEBUG = "asyncpreemptoff=1"
.\\ArcSSH.exe`,
        "复制"
      )}

      <h2 id="signed-updates">安全更新机制与 Ed25519 签名验证</h2>
      <ul>
        <li><strong>密码学防降级与防换包校验</strong>：应用内升级（<code>DownloadAndApplyUpdate</code>）拉取官方 <code>latest.json</code> 后，会使用内置于二进制中的 Ed25519 公钥校验签名载荷（同时绑定 <code>version</code>、目标文件名与 <code>SHA-256</code> 摘要），拒绝任何未签名、降级版本或被替换的包。</li>
        <li><strong>自更新与外部包管理器区分</strong>：Windows 安装版/便携版等具备写权限的自更新布局可通过 <code>--apply-update</code> 离体助手完成安全替换，便携模式完整保留旁侧数据目录；通过 Linux <code>apt</code>/<code>dnf</code> 或 Homebrew / Scoop 等托管的只读安装会自动引导使用对应包管理器升级，绝不破坏系统包状态。</li>
      </ul>

      <h2 id="common-issues">常见运行故障排查</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>故障现象</th>
              <th>常见原因</th>
              <th>处理建议</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>启动提示密钥库访问被拒或 <code>ErrKeyLost</code></td>
              <td>macOS Keychain 未解锁 / 拒绝授权，或 Linux 桌面环境缺少运行的 <code>libsecret</code> 服务；或者存在历史密文但密钥已被手动删除。</td>
              <td>在钥匙串中确认放行 ArcSSH 并重启；切勿盲目重置。只有在确认无法找回原密钥时，才在界面显式执行受控重置（或切换便携模式独立密钥）。</td>
            </tr>
            <tr>
              <td>Windows 提示缺少 WebView2 运行时</td>
              <td>精简版系统或受限内网移除了 Microsoft Edge WebView2 Evergreen 运行时。</td>
              <td>使用官方 NSIS 安装包自带的在线/离线检测引导安装 WebView2，或前往微软官方下载安装 Evergreen Standalone Installer。</td>
            </tr>
            <tr>
              <td><code>arcssh-mcp</code> 提示需要桌面端批准</td>
              <td>请求触发了高危命令或生产写操作，而此时 ArcSSH 桌面应用处于关闭或应用锁屏状态。</td>
              <td>按设计此为安全防护而非故障（fail-closed）：启动并解锁 ArcSSH 桌面端后，让 AI 客户端重试该操作并在桌面弹出框完成核对批准。</td>
            </tr>
            <tr>
              <td>开发版首次打开为何提示导入正式版配置？</td>
              <td>使用 <code>-tags dev</code> 编译的开发版采用独立单实例标识与隔离数据目录；首次在空库检测到本机正式版存在数据时，提供一次性的只读重加密复制。</td>
              <td>可按需确认导入主机与设置；该过程自动排除云同步凭据与活跃会话，且不会修改正式版原始数据。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="security-reporting">安全漏洞私密汇报</h2>
      <p>由于 ArcSSH 管理 SSH 私钥、登录口令与本地 MCP 桥接通道，<strong>请勿在公开 GitHub Issues 提交安全漏洞细节</strong>。请通过以下私密渠道提交复现步骤、版本与环境信息：</p>
      <ul>
        <li><strong>GitHub Security Advisories（首选）</strong>：在仓库 <a href="${SITE_INFO.repoUrl}/security/advisories" target="_blank" rel="noopener noreferrer">Security → Advisories</a> 提交私密漏洞报告。</li>
        <li><strong>安全邮箱</strong>：发送详情至 <a href="mailto:${SITE_INFO.securityEmail}">${SITE_INFO.securityEmail}</a>（我们目标在 48 小时内确认受理，5 个工作日内给出评估与修复时间表）。</li>
      </ul>
    `
  };

  return [syncSecurity, compare, troubleshooting];
}
