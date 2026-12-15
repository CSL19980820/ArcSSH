import { SITE_INFO } from "../config/site-meta.mjs";
import { codeBlock } from "../lib/layout.mjs";

export function buildEnCorePages({ version, baseUrl }) {
  const homePositioning =
    "ArcSSH is a lightweight, cross-platform SSH, SFTP, millisecond large-log viewer, agentless server monitor, and governed SSH MCP workbench built for developers and operations engineers. Powered by a pure Go network core, Wails v2 native system WebView, and React 19 with WebGL terminal rendering, its Windows NSIS installers measure just 13.86 MB (x64) and 12.87 MB (ARM64) in v0.11.0 without Electron memory overhead. Alongside 218 ms cold startup, 18–22 ms terminal echo, and 0.27 ms smart open on 50 MB logs, ArcSSH ships a dual-mode arcssh-mcp gateway with 7-layer fail-closed rules, untruncated desktop approval, 16 tools, one-click setup for 8 AI clients, and zero-bundle ACP support across 7 local CLI agents. It runs natively on Windows, macOS, Linux, and Android with 4-backend E2EE cloud sync and offline backups.";

  const homeFaqItems = [
    {
      q: "Does ArcSSH bundle Node.js or upload plaintext credentials?",
      a: "No. ArcSSH bundles zero Node.js runtimes, seals secrets locally with AES-256-GCM and OS keystores, and encrypts before cloud sync."
    },
    {
      q: "Can AI clients use arcssh-mcp when the desktop app is closed?",
      a: "Yes, in read-only fallback mode; high-risk writes fail closed without desktop approval."
    }
  ];

  const home = {
    id: "home",
    category: "Overview & Setup",
    eyebrow: `ArcSSH v${version} · Apache-2.0 Open-Source Workbench`,
    title: "Lightweight Native SSH / SFTP, Millisecond Large Logs & Governed AI Ops",
    navTitle: "Overview",
    lead: "Built for developers and ops engineers: keep a lean ~14 MB native binary footprint with Go + OS WebView while uniting terminal, SFTP, large-log inspection, telemetry, and 7-layer fail-closed SSH MCP in one workspace.",
    description:
      "ArcSSH is an Apache-2.0 Go + Wails v2 + React 19 SSH/SFTP client, millisecond large-log viewer, agentless server monitor, and 7-layer fail-closed SSH MCP workbench for Windows, macOS, Linux, and Android.",
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "ArcSSH",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Windows, macOS, Linux, Android",
        softwareVersion: version,
        license: SITE_INFO.licenseUrl,
        url: `${baseUrl}/en/`,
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
        <h2 id="project-positioning" style="border:none;margin-top:0;padding-top:0;">Project Positioning</h2>
        <p>${homePositioning}</p>
        <div class="hero-actions">
          <a class="btn-primary" href="/en/getting-started/">Install &amp; Quick Start</a>
          <a class="btn-secondary" href="/en/mcp-governance/">7-Layer SSH MCP Safety</a>
          <a class="btn-secondary" href="/en/compare/">Honest Peer Comparison</a>
        </div>
      </section>

      <h2 id="verified-metrics">Measured Footprint &amp; Speed Baselines</h2>
      <div class="card-grid-3">
        <div class="info-card">
          <div class="metric-value">13.86 MB</div>
          <h4>Windows x64 Installer</h4>
          <p>Verified <code>v0.11.0</code> NSIS installer footprint: 13.86 MB (x64) and 12.87 MB (ARM64), bundling both desktop and <code>arcssh-mcp</code>.</p>
        </div>
        <div class="info-card">
          <div class="metric-value">218 ms / 18–22 ms</div>
          <h4>Cold Paint &amp; Terminal Echo</h4>
          <p><code>v0.11.0</code> release measurements: 218 ms first paint, 18–22 ms terminal echo, and 7 ms initial SFTP directory load.</p>
        </div>
        <div class="info-card">
          <div class="metric-value">0.27 ms / 47.85 ms</div>
          <h4>50 MB Log Open &amp; Search</h4>
          <p><code>v0.12.0</code> SFTP <code>net.Pipe</code> benchmarks: 0.27 ms smart open, 47.85 ms streaming search, and 27.04 ms exact line jump.</p>
        </div>
      </div>

      <h2 id="core-pillars">Four Engineering Pillars</h2>
      <div class="card-grid">
        <div class="info-card">
          <h3><a href="/en/mcp-governance/">1. 7-Layer Fail-Closed SSH MCP</a></h3>
          <p>Standalone dual-mode <code>arcssh-mcp</code> with 16 tools, 5-level ACL inheritance, POSIX lexical risk parsing, untruncated desktop approval, pseudonymization, and one-click setup for 8 AI clients.</p>
        </div>
        <div class="info-card">
          <h3><a href="/en/large-logs-sftp/">2. Large-Log Engine &amp; 4-Ch SFTP</a></h3>
          <p>Single-RTT 96 KB smart open + 256 KB prefetch, pooled 1-RTT paging, 4 concurrent SFTP channels, SWR 0 ms directory cache, zero-disk cross-host relay, and local IDE SSH Bridge.</p>
        </div>
        <div class="info-card">
          <h3><a href="/en/sync-security/">3. E2EE Cloud Sync &amp; Key Vault</a></h3>
          <p>OS-native key custody (DPAPI, Keychain, Secret Service, AndroidKeyStore), WebDAV / S3 / GitHub Gist / Gitee Gist v2 sync, and single-file <code>.arcsshbak</code> backups.</p>
        </div>
        <div class="info-card">
          <h3><a href="/en/troubleshooting/">4. Ops Resilience &amp; Diagnostics</a></h3>
          <p>Windows EDR async-preempt deadlock healing, 1 MiB rotating crash logs, one-click redacted diagnostic reports, Ed25519 signed updates, and native Local/WSL shells.</p>
        </div>
      </div>

      <h2 id="faq">Frequently Asked Questions</h2>
      <section class="faq-list" data-geo-section="faq" aria-label="Frequently Asked Questions">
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
    category: "Overview & Setup",
    eyebrow: "Cross-Platform Installation & Migration",
    title: "Quick Start & Installation Guide",
    navTitle: "Quick Start & Install",
    lead: "Installers and portable packages for Windows, macOS Universal, Linux native packages, and Android APK—plus one-click import from 10 SSH tools.",
    description:
      "Install and verify ArcSSH on Windows (NSIS & portable), macOS Universal, Linux (.deb/.rpm/.AppImage), and Android APK, configure data directories, and import existing hosts.",
    bodyHtml: `
      <h2 id="downloads">Platform Packages</h2>
      <p>Official builds are published on <a href="${SITE_INFO.releasesUrl}" target="_blank" rel="noopener noreferrer">GitHub Releases</a> with <code>SHA256SUMS.txt</code> and <code>latest.json</code> update metadata.</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Platform &amp; Arch</th>
              <th>Package Artifact</th>
              <th>Details &amp; Notes</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Windows Installer</strong><br /><code>amd64</code> / <code>arm64</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-windows-&lt;arch&gt;-setup.exe</code></td>
              <td>Bilingual (Simplified Chinese / English) NSIS installer bundling <code>ArcSSH.exe</code> and <code>arcssh-mcp.exe</code> with automatic WebView2 detection. Per-user install by default (no UAC); silent install via <code>/S /D=C:\\Path</code>.</td>
            </tr>
            <tr>
              <td><strong>Windows Portable</strong><br /><code>amd64</code> / <code>arm64</code></td>
              <td>Portable <code>.zip</code> (includes <code>portable.arcssh</code>)</td>
              <td>Extract and run with zero system registry dependency; stores encrypted vault and settings in a sibling <code>data/</code> folder and preserves data across upgrades.</td>
            </tr>
            <tr>
              <td><strong>macOS Universal</strong><br /><code>arm64</code> + <code>amd64</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-macos-universal.dmg</code> / <code>.zip</code></td>
              <td>Universal binary for Apple Silicon and Intel Macs; drag into <code>/Applications</code>. Bundles universal <code>arcssh-mcp</code> inside <code>ArcSSH.app</code>.</td>
            </tr>
            <tr>
              <td><strong>Linux Native</strong><br /><code>amd64</code> / <code>arm64</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-linux-&lt;arch&gt;.deb</code><br /><code>.rpm</code> / <code>.AppImage</code></td>
              <td>Installs <code>/usr/bin/arcssh</code>, <code>/usr/bin/arcssh-mcp</code>, desktop launcher entry, and icon. AppImage runs standalone without root installation.</td>
            </tr>
            <tr>
              <td><strong>Android APK</strong><br /><code>Android 8.0+</code></td>
              <td><code>ArcSSH-&lt;ver&gt;-android-universal.apk</code></td>
              <td>Universal APK (<code>arm64-v8a</code>, <code>armeabi-v7a</code>, <code>x86_64</code>) with Android 15+ 16 KB ELF page alignment, AndroidKeyStore master key protection, foreground service keep-alive, and extra-keys bar.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="verify-checksums">Verify Package Checksums</h2>
      <p>Verify installer integrity against <code>SHA256SUMS.txt</code> before running:</p>
      ${codeBlock(
        "PowerShell (Windows)",
        `Get-FileHash .\\ArcSSH-${version}-windows-amd64-setup.exe -Algorithm SHA256
# Or for Windows ARM64:
Get-FileHash .\\ArcSSH-${version}-windows-arm64-setup.exe -Algorithm SHA256`,
        "Copy"
      )}
      ${codeBlock(
        "Bash (macOS / Linux)",
        `shasum -a 256 -c SHA256SUMS.txt --ignore-missing
# On Linux without shasum:
sha256sum -c SHA256SUMS.txt --ignore-missing`,
        "Copy"
      )}

      <h2 id="data-directories">Data Directories &amp; Portable Mode</h2>
      <p>ArcSSH resolves its data directory in three deterministic tiers, while development builds (<code>-tags dev</code>) isolate their single-instance lock and data directory from release builds:</p>
      <ol>
        <li><strong>Environment Override</strong>: Setting <code>ARCSSH_DATA_DIR</code> overrides the storage root (MCP client configs automatically attach this env var only when running outside standard paths).</li>
        <li><strong>Portable Mode</strong>: Placing an empty <code>portable.arcssh</code> marker beside the executable stores all settings and logs locally and uses <code>&lt;DataDir&gt;/.master.key</code> AES-256-GCM encryption across machines.</li>
        <li><strong>OS Standard Directories</strong>:
          <ul>
            <li>Windows: <code>%APPDATA%\\ArcSSH</code></li>
            <li>macOS: <code>~/Library/Application Support/ArcSSH</code></li>
            <li>Linux: <code>~/.config/arcssh</code> (or <code>$XDG_CONFIG_HOME/arcssh</code>)</li>
            <li>Android: app-private <code>filesDir/arcssh</code></li>
          </ul>
        </li>
      </ol>

      <h2 id="first-session">First Session &amp; Host Migration</h2>
      <h3 id="import-migration">One-Click Migration from 10 Formats</h3>
      <p>Open <strong>Import</strong> to preview, deduplicate, and restore host groups and <code>ProxyJump</code> chains from existing setups:</p>
      <ul>
        <li><strong>Supported Sources</strong>: <code>~/.ssh/config</code> (with <code>ProxyCommand</code>, <code>IdentitiesOnly</code>, multiple <code>IdentityFile</code>, <code>CertificateFile</code>, <code>ForwardAgent</code>, and keepalive options), MobaXterm, FinalShell, Xshell (<code>.xsh</code> / <code>.xts</code>), SecureCRT, PuTTY, Tabby, WindTerm, WinSCP, and CSV.</li>
        <li><strong>Hard Safety Limits</strong>: Bounded at 16 MiB per file, 64 MiB per archive, 5,000 entries, and 32 directory levels with automatic UTF-16 and GB18030 decoding.</li>
      </ul>

      <h3 id="cli-launch">CLI Launch Flags</h3>
      <p>Launch local shells, background tray residence, or deep links directly from scripts or file managers:</p>
      ${codeBlock(
        "CLI Usage",
        `# Open a local shell in a specific directory (reusing the active window)
arcssh --local-shell=powershell --dir "D:\\workspace\\project" --reuse-window

# Start silently in the system tray
arcssh --background

# Deep links & legacy client compatibility flags
arcssh "ssh://ops@10.0.0.12:22"
arcssh -ssh 10.0.0.12 -l ops -P 22`,
        "Copy"
      )}
    `
  };

  const mcpGovernance = {
    id: "mcp-governance",
    category: "Core Architecture",
    eyebrow: "Governed AI Operations Gateway",
    title: "7-Layer Fail-Closed SSH MCP Governance",
    navTitle: "7-Layer SSH MCP Governance",
    lead: "Keep SSH keys off the model context. ArcSSH enforces visibility, 5-level ACLs, lexical shell risk checks, untruncated desktop approval, and redaction inside a standalone Go gateway.",
    description:
      "Deep dive into ArcSSH 7-layer fail-closed SSH MCP security, bounded POSIX lexical command analysis, single-entry online/offline degradation, 16 MCP tools, 8 client templates, and zero-bundle ACP.",
    bodyHtml: `
      <h2 id="seven-layers">7-Layer Defense-in-Depth Pipeline</h2>
      <p>Instead of giving an LLM unrestricted shell access or plaintext keys, ArcSSH isolates credentials locally and routes AI requests through <code>arcssh-mcp</code>:</p>
      <div class="diagram-card">
        <svg viewBox="0 0 780 230" width="780" height="230" role="img" aria-label="ArcSSH 7-layer fail-closed SSH MCP security pipeline" style="display:block;margin:0 auto;font-family:var(--font-sans);">
          <defs>
            <marker id="arr-en" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>
          <rect x="10" y="24" width="136" height="62" rx="8" fill="var(--surface)" stroke="var(--border-strong)" />
          <text x="78" y="49" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">AI Client</text>
          <text x="78" y="69" text-anchor="middle" font-size="11" fill="var(--text-secondary)">Single stdio / HTTP</text>

          <line x1="146" y1="55" x2="178" y2="55" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-en)" />

          <rect x="182" y="14" width="248" height="84" rx="8" fill="var(--accent-soft)" stroke="var(--accent-border)" />
          <text x="306" y="37" text-anchor="middle" font-size="12" font-weight="700" fill="var(--accent)">Layers 1–4: Static Policy &amp; Hard Locks</text>
          <text x="306" y="57" text-anchor="middle" font-size="11" fill="var(--text)">1. Visibility · 2. 5-Level ACL · PathScope</text>
          <text x="306" y="76" text-anchor="middle" font-size="11" fill="var(--text)">3. readOnly / isProduction · 4. Emergency Lock</text>

          <line x1="430" y1="55" x2="462" y2="55" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-en)" />

          <rect x="466" y="14" width="302" height="84" rx="8" fill="var(--warn-soft)" stroke="var(--warn-border)" />
          <text x="617" y="37" text-anchor="middle" font-size="12" font-weight="700" fill="var(--warn)">Layer 5: POSIX Lexical Risk Engine</text>
          <text x="617" y="57" text-anchor="middle" font-size="11" fill="var(--text)">8 KiB cap · 17 recursive wrappers · Pipe tracking</text>
          <text x="617" y="76" text-anchor="middle" font-size="11" fill="var(--text)">Anti-lockout: Critical requires CONFIRM + hint</text>

          <line x1="617" y1="98" x2="617" y2="128" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-en)" />

          <rect x="404" y="132" width="364" height="84" rx="8" fill="var(--danger-soft)" stroke="var(--danger-border)" />
          <text x="586" y="155" text-anchor="middle" font-size="12" font-weight="700" fill="var(--danger)">Layer 6: Desktop Approval &amp; Fallback</text>
          <text x="586" y="175" text-anchor="middle" font-size="11" fill="var(--text)">Full untruncated command · Config hash binding</text>
          <text x="586" y="194" text-anchor="middle" font-size="11" fill="var(--text)">App closed -&gt; Read-only OK / Writes fail closed</text>

          <line x1="404" y1="174" x2="366" y2="174" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-en)" />

          <rect x="10" y="132" width="352" height="84" rx="8" fill="var(--success-soft)" stroke="var(--success-border)" />
          <text x="186" y="155" text-anchor="middle" font-size="12" font-weight="700" fill="var(--success)">Layer 7: Redaction, Pseudonym &amp; Audit</text>
          <text x="186" y="175" text-anchor="middle" font-size="11" fill="var(--text)">256 KiB cap · PEM / Tokens / Host secret wipe</text>
          <text x="186" y="194" text-anchor="middle" font-size="11" fill="var(--text)">Reversible host/IP pseudonyms · UTF-8 safe paging</text>
        </svg>
        <div class="diagram-caption">ArcSSH 7-layer fail-closed SSH MCP enforcement pipeline</div>
      </div>

      <ol>
        <li><strong>Host Visibility Isolation</strong>: Restrict <code>arcssh_list_hosts</code> to <code>all</code> or explicit allowlisted group/host IDs.</li>
        <li><strong>5-Level Inheritance &amp; <code>PathScope</code></strong>: Resolves Global → Group → Host → Path allowlist → <code>McpCustomRule</code>, tightening-only on upgrades.</li>
        <li><strong><code>readOnly</code> &amp; <code>isProduction</code> Hard Guards</strong>: Cannot be bypassed by MCP clients; high-risk or production operations disable timed auto-approvals.</li>
        <li><strong>Emergency Read-Only Kill Switch</strong>: One-click lock immediately stops all writes and increments <code>Policy.Generation</code> to invalidate pending approvals.</li>
        <li><strong>POSIX Lexical Risk Classifier</strong>: Bounded parser (<code>8 KiB</code> input, depth 10, 4,000-step work budget) supporting quoting, substitutions, brace expansions, and <strong>recursive unwrapping of 17 shell wrappers</strong> (<code>sudo</code>, <code>doas</code>, <code>env</code>, <code>nohup</code>, <code>timeout</code>, <code>xargs</code>, <code>sh -c</code>, <code>bash -c</code>, <code>eval</code>, <code>find -exec</code>, <code>docker exec</code>, <code>kubectl exec</code>, etc.) plus <code>echo ... | sh</code> pipe tracking. Critical anti-lockout targets (<code>sshd</code>, <code>/etc/ssh</code>, <code>/etc/shadow</code>, unguarded <code>rm -rf \$DIR/</code>) require typing <code>CONFIRM</code> and display a <code>SaferSuggestion</code>.</li>
        <li><strong>Untruncated Desktop Approval &amp; Anti-Drift</strong>: Displays the exact command bound to the host config hash; aborts on configuration drift.</li>
        <li><strong>Redaction, Pseudonymization &amp; Audit Logs</strong>: Strips PEM blocks, AWS/GitHub/GitLab/Slack/Stripe/JWT tokens, embedded URL secrets, and decrypted host passwords before truncation (256 KiB, UTF-8 rune-aligned paging), with optional reversible host/IP pseudonymization (<code>mcpPseudonymize</code>).</li>
      </ol>

      <h2 id="single-entry-degradation">Single-Entry Dual Mode &amp; Automatic Degradation</h2>
      <p>AI clients only configure a <strong>single stdio binary</strong> (<code>~/.arcssh/bin/arcssh-mcp</code>). At runtime, <code>arcssh-mcp</code> adapts transparently:</p>
      <ul>
        <li><strong>Online Mode (Desktop Running)</strong>: Reads <code>mcp-bridge.json</code> and forwards JSON-RPC requests to the local <code>127.0.0.1</code> Bearer-authenticated desktop bridge, sharing live SSH pools and interactive approval popups (automatically renewing expired sessions on <code>HTTP 404</code>).</li>
        <li><strong>Offline Read-Only Fallback (Desktop Closed)</strong>: Automatically degrades to an embedded read-only engine against the local data directory so read-only diagnostics keep working; any action requiring approval or a desktop terminal returns <code>APPROVAL_DESKTOP_REQUIRED</code> / <code>DESKTOP_REQUIRED</code> and <strong>fails closed</strong>.</li>
        <li><strong>Diagnostic Keepalive &amp; Anti-Zombie Cleanup</strong>: If the store or keystore is locked, the server keeps JSON-RPC alive to deliver actionable diagnostics instead of crashing with EOF, while Windows uses kernel handle monitoring to exit cleanly when the parent client closes.</li>
      </ul>

      <h2 id="mcp-tools">16 Built-In MCP Tools</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th>Tool Names</th>
              <th>Capabilities &amp; Controls</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td rowspan="2"><strong>Read-Only &amp; Discovery (10)</strong></td>
              <td><code>arcssh_list_hosts</code>, <code>arcssh_list_services</code>, <code>arcssh_host_status</code>, <code>arcssh_discover_services</code></td>
              <td>List permitted hosts/services without secrets, collect live CPU/RAM/disk/network/latency, and discover listening ports and log paths.</td>
            </tr>
            <tr>
              <td><code>arcssh_sftp_list</code>, <code>arcssh_sftp_read</code>, <code>arcssh_sftp_tail</code>, <code>arcssh_exec_readonly</code>, <code>arcssh_exec_batch_readonly</code>, <code>arcssh_exec_poll</code></td>
              <td>Browse files, read bounded UTF-8 text, tail large logs, run lexically verified read-only commands, batch-inspect 2–20 hosts concurrently, and poll async output (sensitive credential reads escalate to full approval).</td>
            </tr>
            <tr>
              <td><strong>Governed Execution &amp; Relay (6)</strong></td>
              <td><code>arcssh_exec</code>, <code>arcssh_exec_start</code>, <code>arcssh_exec_stop</code>, <code>arcssh_sftp_write</code>, <code>arcssh_sftp_relay</code>, <code>arcssh_open_terminal</code></td>
              <td>Execute commands, manage async jobs, write files atomically (guarded by PathScope and critical-path locks), relay files directly between hosts, and open desktop terminal tabs.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="client-setup">One-Click Setup for 8 AI Clients</h2>
      <p>Open <strong>Settings → Extensions → MCP</strong> (or click <strong>MCP</strong> in the title bar):</p>
      <ol>
        <li>Click <strong>Install to <code>~/.arcssh/bin</code></strong> so your client configs stay valid across desktop upgrades.</li>
        <li>Choose a client (<strong>Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Codex, Antigravity, OpenCode</strong>) and click <strong>Preview &amp; Write</strong> to merge incrementally with automatic <code>.bak</code> backup (including TOML for Codex and <code>servers</code> schema for VS Code).</li>
      </ol>
      ${codeBlock(
        "Standard stdio Config (JSON)",
        `{
  "mcpServers": {
    "arcssh": {
      "command": "~/.arcssh/bin/arcssh-mcp"
    }
  }
}`,
        "Copy"
      )}

      <h2 id="acp-assistant">Zero-Bundle ACP AI Assistant</h2>
      <p>Without shipping Node.js, ArcSSH auto-detects <strong>7 locally installed CLI agents</strong> over standard <strong>ACP (<code>acp-stdio</code>)</strong>—<strong>OpenAI Codex CLI, Antigravity CLI, Claude Code CLI, Gemini CLI, OpenCode CLI, Kiro CLI, Qwen Code CLI</strong>—with persistent multi-turn history, real elapsed/token reporting, and strict blocking of non-<code>arcssh_*</code> local bypass tools.</p>
    `
  };

  const largeLogsSftp = {
    id: "large-logs-sftp",
    category: "Core Architecture",
    eyebrow: "High-Throughput File & Log Engine",
    title: "Millisecond Large-Log Engine & 4-Channel SFTP",
    navTitle: "Large-Log Engine & 4-Ch SFTP",
    lead: "Inspect hundreds of megabytes of remote logs without downloading the whole file, and move thousands of files over 4 concurrent SFTP channels or zero-disk cross-host relay.",
    description:
      "Architecture of ArcSSH v0.12.0 Large-Log Viewer (SftpOpenFileSmart, 96 KB initial window, 256 KB prefetch, largeReadPool, 64-way streaming search), 4-channel SFTP, SWR 32 MiB cache, CodeMirror 6, and SSH Bridge.",
    bodyHtml: `
      <h2 id="large-log-engine">Millisecond Large-Log Viewer (v0.12.0)</h2>
      <p>Opening multi-hundred-megabyte logs in typical SFTP editors freezes the UI by transferring everything up front. ArcSSH pairs a single-round-trip backend window engine with a virtualized client cache:</p>
      <div class="diagram-card">
        <svg viewBox="0 0 780 170" width="780" height="170" role="img" aria-label="ArcSSH 1-RTT large-log open, pooled paging, and 256 KB prefetch pipeline" style="display:block;margin:0 auto;font-family:var(--font-sans);">
          <defs>
            <marker id="arr-log-en" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>
          <rect x="12" y="28" width="175" height="96" rx="8" fill="var(--accent-soft)" stroke="var(--accent-border)" />
          <text x="99" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--accent)">1. SftpOpenFileSmart</text>
          <text x="99" y="77" text-anchor="middle" font-size="11" fill="var(--text)">1-RTT type &amp; size probe</text>
          <text x="99" y="96" text-anchor="middle" font-size="11" fill="var(--text)">Aligned 96 KB first window</text>

          <line x1="187" y1="76" x2="215" y2="76" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-log-en)" />

          <rect x="219" y="28" width="175" height="96" rx="8" fill="var(--surface)" stroke="var(--border-strong)" />
          <text x="306" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">2. largeReadPool</text>
          <text x="306" y="77" text-anchor="middle" font-size="11" fill="var(--text)">Pooled RO handles + SkipStat</text>
          <text x="306" y="96" text-anchor="middle" font-size="11" fill="var(--text)">1-RTT paging · Self-healing</text>

          <line x1="394" y1="76" x2="422" y2="76" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-log-en)" />

          <rect x="426" y="28" width="166" height="96" rx="8" fill="var(--surface)" stroke="var(--border-strong)" />
          <text x="509" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">3. Prefetch &amp; LRU</text>
          <text x="509" y="77" text-anchor="middle" font-size="11" fill="var(--text)">Silent 256 KB adjacent load</text>
          <text x="509" y="96" text-anchor="middle" font-size="11" fill="var(--text)">16-chunk / 4 MB client LRU</text>

          <line x1="592" y1="76" x2="620" y2="76" stroke="var(--accent)" stroke-width="2" marker-end="url(#arr-log-en)" />

          <rect x="624" y="28" width="144" height="96" rx="8" fill="var(--success-soft)" stroke="var(--success-border)" />
          <text x="696" y="56" text-anchor="middle" font-size="12" font-weight="700" fill="var(--success)">4. Search &amp; Live Tail</text>
          <text x="696" y="77" text-anchor="middle" font-size="11" fill="var(--text)">Single-exec stat + rg/grep</text>
          <text x="696" y="96" text-anchor="middle" font-size="11" fill="var(--text)">64-way SFTP stream fallback</text>
        </svg>
        <div class="diagram-caption">Single-RTT initial open, pooled handle paging, and non-blocking search</div>
      </div>
      <ul>
        <li><strong>Single-RTT Smart Open &amp; Prefetch</strong>: <code>SftpOpenFileSmart</code> checks metadata and returns either full editable text or a boundary-aligned <strong>96 KB</strong> initial window (tail for logs, head for plain files) in one SFTP round trip, then silently prefetches the adjacent <strong>256 KB</strong> chunk after first paint.</li>
        <li><strong>Pooled Read Handles &amp; 1-RTT Paging</strong>: <code>largeReadPool</code> reuses read-only SFTP handles (auto-invalidating on writes/renames/deletes and recovering on truncation) paired with <code>SkipStat</code> paging and a <strong>16-chunk / 4 MB</strong> client <code>LargeChunkCache</code>.</li>
        <li><strong>Dual-Engine Search &amp; Line Jump</strong>: Standard Unix servers run <code>stat</code> + <code>rg</code>/<code>grep</code> in a single <code>exec</code>; GBK encodings, <code>sudo</code> sessions, or minimal hosts seamlessly fall back to <strong>64-way concurrent <code>f.WriteTo</code></strong> SFTP streaming with byte prefiltering.</li>
        <li><strong>Operator Ergonomics</strong>: <code>160 ms</code> throttled scrub slider preview, <code>120 ms</code> scroll throttling, <code>ERROR</code>/<code>WARN</code>/<code>INFO</code> counters, and 1.5s live tailing with log-rotation recovery.</li>
      </ul>

      <h3 id="log-benchmarks">Verified Benchmarks (50 MB <code>net.Pipe</code> &amp; Frontend)</h3>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Benchmark</th>
              <th>Measured</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>50 MB Smart Open (<code>SftpOpenFileSmart</code>)</td>
              <td><code>0.27 ms</code></td>
              <td>Go SFTP <code>net.Pipe</code> benchmark.</td>
            </tr>
            <tr>
              <td>50 MB Streaming Full-File Search</td>
              <td><code>47.85 ms</code></td>
              <td><code>~31.8%</code> faster than <code>70.12 ms</code> baseline (64-way concurrent <code>WriteTo</code>).</td>
            </tr>
            <tr>
              <td>50 MB Exact Line Jump</td>
              <td><code>27.04 ms</code></td>
              <td><code>~30.4%</code> faster than <code>38.84 ms</code> baseline.</td>
            </tr>
            <tr>
              <td>20k-Line Merge / Level Count / ASCII Fold Search</td>
              <td><code>0.41 µs – 1.58 ms</code></td>
              <td>Window merge <code>1.43 ms</code>, O(chunks) counting <code>0.60 µs</code>, ASCII fold search <code>1.58 ms</code>.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="sftp-architecture">4-Channel SFTP, Dual-Pane &amp; Cross-Host Relay</h2>
      <ul>
        <li><strong>4 Concurrent Channels &amp; 32 MiB SWR Cache</strong>: Transfers share a 4-channel SFTP worker pool; directory listings render in <code>0 ms</code> from an SWR cache bounded at <strong>32 MiB</strong>. Directories with &gt;64 symlinks render immediately while link metadata merges incrementally via <code>sftp:entries-updated</code>.</li>
        <li><strong><code>RawPath</code> Byte Addressing &amp; 12 Encodings</strong>: Preserves exact server path bytes via <code>SftpEntry.RawPath</code> and supports 12 terminal/filename encodings including <code>UTF-8</code>, <code>GB18030</code>, and <code>GBK</code>.</li>
        <li><strong>Conflict Safety &amp; Resumable Transfers</strong>: Pre-checks targets with <code>Lstat</code> and shows Skip / Keep Copy / Merge / Replace dialogs, staging transfers with trailing <code>64 KiB</code> SHA-256 verification before atomic rename.</li>
        <li><strong>Zero-Disk Cross-Host Relay &amp; SCP Fallback</strong>: Streams <code>tar+zstd/gzip</code> directly between two SSH hosts in memory without local disk staging, and falls back to built-in <strong>SCP</strong> on SFTP-restricted devices.</li>
      </ul>

      <h2 id="editor-and-bridge">CodeMirror 6 &amp; SSH Bridge</h2>
      <ul>
        <li><strong>Lazy-Loaded CodeMirror 6</strong>: Loads 16 language packs on demand with remote baseline conflict detection, inline LCS diff, automatic <code>.bak</code> backups, and syntax rollback.</li>
        <li><strong>Unified Find &amp; Replace</strong>: Shares JetBrains/VS Code <code>Ctrl+F</code> / <code>Ctrl+R</code> / <code>Ctrl+G</code> (regex, case sensitivity, whole word, preserve case, selection-only replace) across the editor and large-log viewer.</li>
        <li><strong>SSH Bridge</strong>: Opens jump-host or MFA-protected remote folders directly in local <strong>VS Code, Cursor, Windsurf, or JetBrains IDEs</strong> using <code>arcssh-mcp proxy &lt;alias&gt;.arcssh</code> (&lt;8 ms cold start).</li>
      </ul>
    `
  };

  return [home, gettingStarted, mcpGovernance, largeLogsSftp];
}
