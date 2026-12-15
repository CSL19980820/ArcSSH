import { SITE_INFO } from "../config/site-meta.mjs";
import { codeBlock } from "../lib/layout.mjs";

export function buildEnEvalOpsPages({ version }) {
  const syncSecurity = {
    id: "sync-security",
    category: "Core Architecture",
    eyebrow: "Zero-Plaintext Vault & Multi-Device Sync",
    title: "E2EE Cloud Sync, Offline .arcsshbak & Key Security",
    navTitle: "E2EE Sync & Key Security",
    lead: "Master keys stay inside OS-native keystores. Sync payloads are sealed locally with Argon2id + AES-256-GCM envelope v2 before leaving your machine.",
    description:
      "ArcSSH security architecture: AES-256-GCM credential vault, non-destructive OS keystore integration, 4-backend E2EE cloud sync (WebDAV, S3, GitHub/Gitee Gist), HLC merge, and .arcsshbak offline backups.",
    bodyHtml: `
      <h2 id="vault-and-keystore">Zero-Plaintext Vault &amp; Keystore Custody</h2>
      <p>Passwords, passphrases, <code>TOTPSecret</code> values, autofill secrets, and private env vars are sealed with <strong>AES-256-GCM</strong> (<code>gcm:v1:</code>), preserving full backward compatibility with legacy Windows <code>dpapi:v1:</code> records.</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Platform / Mode</th>
              <th>Master Key Storage</th>
              <th>Anti-Overwrite Safeguards</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Windows</strong></td>
              <td>Windows DPAPI</td>
              <td>Bound to the current Windows user context.</td>
            </tr>
            <tr>
              <td><strong>macOS</strong></td>
              <td>macOS Keychain</td>
              <td>Only treats exit code <code>44</code> (<code>errSecItemNotFound</code>) as missing; locked, cancelled, or timed-out prompts return <code>ErrKeystoreDenied</code> and <strong>never overwrite existing keys</strong>.</td>
            </tr>
            <tr>
              <td><strong>Linux</strong></td>
              <td>Secret Service (<code>libsecret</code>)</td>
              <td>Distinguishes permission denial from missing keyrings; returns explicit <code>ErrKeyLost</code> if encrypted records exist without a stored key.</td>
            </tr>
            <tr>
              <td><strong>Android</strong></td>
              <td>AndroidKeyStore</td>
              <td>Hardware-backed master key protection paired with <code>BiometricPrompt</code> app lock support.</td>
            </tr>
            <tr>
              <td><strong>Portable Mode (All OS)</strong></td>
              <td><code>&lt;DataDir&gt;/.master.key</code></td>
              <td>Enables cross-machine portability (including Windows) via AES-256-GCM without machine-locked keys.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3 id="auth-hardening">FIDO2 Hardware Keys, Certificates, TOTP &amp; Safe Autofill</h3>
      <ul>
        <li><strong>Driverless FIDO2 (<code>sk-*</code>)</strong>: Probes with the public key first and spawns a scoped, short-lived <code>ssh-agent</code> with <code>0700</code> / single-user ACLs and an <code>SSH_ASKPASS</code> bridge only when the server accepts the hardware key.</li>
        <li><strong>Deferred Key Unlock &amp; Certificates</strong>: Supports OpenSSH user certificates (<code>&lt;key&gt;-cert.pub</code>), PuTTY <code>.ppk</code> v2/v3 (Argon2id), and encrypted PKCS#8; <code>IdentitiesOnly=true</code> filters agent keys up front and delays passphrase prompts until server acceptance.</li>
        <li><strong>Built-in TOTP/HOTP &amp; Guarded Autofill</strong>: Evaluates only the current cursor line after 150 ms of remote output silence, <strong>never triggers on alternate screens (vim/top)</strong>, ignores typed user echoes via input taint tracking, and locks after firing once until the cursor advances.</li>
        <li><strong>App Lock &amp; Visual <code>known_hosts</code> CAS</strong>: Includes exponential-backoff Master Password App Lock and a <code>known_hosts</code> manager with SHA-256 CAS checks that preserves comments, <code>@cert-authority</code>, and <code>@revoked</code> lines.</li>
      </ul>

      <h2 id="e2ee-cloud-sync">4-Backend End-to-End Encrypted Cloud Sync</h2>
      <p>Sync encrypted snapshots across <strong>WebDAV, S3-compatible storage, GitHub Gist, and Gitee Gist</strong>:</p>
      <ul>
        <li><strong>Envelope v2 with Full AAD Binding</strong>: Derives keys from your sync passphrase via <code>Argon2id</code> and binds version, KDF parameters, salt, and compression flag into AES-256-GCM Additional Authenticated Data (AAD), enforcing strict KDF bounds (<code>Time ∈ [1,16]</code>, <code>Memory ≤ 1 GiB</code>, <code>Threads ∈ [1,16]</code>) against DoS envelopes while remaining v1-compatible.</li>
        <li><strong>HLC, 90-Day Tombstones &amp; Shrink Guard</strong>: Hybrid Logical Clocks (<code>HLC</code>, rejecting clocks &gt;7 days in the future) and 90-day deletion tombstones merge concurrent edits cleanly alongside pull-before-push locking and <code>CheckShrinkGuard</code> mass-deletion protection.</li>
        <li><strong>12 Granular <code>SyncScopes</code></strong>: Toggle hosts, groups, keys, identities, proxies, snippets, services, and tunnels individually—disabled scopes keep existing cloud data untouched.</li>
        <li><strong>Hardened Backend Transports</strong>:
          <ul>
            <li>Enforces <code>HTTPS</code> by default (loopback allowed; remote HTTP requires explicit per-device <code>AllowInsecureHTTP</code> on WebDAV/S3 and is always banned on Gist).</li>
            <li><strong>WebDAV</strong>: Supports AList / OpenList 302 redirects (stripping auth/cookies cross-origin, blocking HTTPS→HTTP downgrades, and double-checking <code>PROPFIND Depth:0</code> when ETag is omitted).</li>
            <li><strong>S3</strong>: Supports PathStyle and VirtualHost addressing, automatically falling back to <code>HEAD</code> ETag checks when conditional PUTs return 501 / NotImplemented.</li>
            <li><strong>GitHub Gist</strong>: Automatically resolves <code>gh auth token</code> when the token field is left empty and fetches full raw URLs when Gist payloads truncate.</li>
          </ul>
        </li>
      </ul>

      <h2 id="offline-backup">Single-File Offline Backup (<code>.arcsshbak</code>)</h2>
      <p>Transfer configurations across air-gapped or offline machines using <code>.arcsshbak</code>:</p>
      <ul>
        <li><strong>Passphrase-Protected Envelope</strong>: Requires at least an 8-character passphrase, encrypting compressed data with Argon2id + AES-256-GCM up to a 64 MiB safety limit.</li>
        <li><strong>Clean Portability Boundary</strong>: Bundles hosts, groups, keys, identities, proxy profiles, snippets, mounted services, tunnels, and <code>known_hosts</code> while intentionally excluding machine-bound master keys and cloud sync tokens/secrets.</li>
        <li><strong>Pre-Restore Safety Snapshot</strong>: Automatically writes a local <code>before-restore</code> snapshot before applying an imported <code>.arcsshbak</code> file.</li>
      </ul>
    `
  };

  const compareFaq = [
    {
      q: "What is the main architectural difference between ArcSSH, Motty, and Netcatty?",
      a: "ArcSSH pairs a Go core with Wails v2 native system WebView and React 19 (~13–14 MB installers plus native Android). Motty uses Go with its custom Viva GPU renderer (no WebView). Netcatty runs on Electron 45 with extensive themes and plugins but larger size and memory use."
    },
    {
      q: "When should I choose a tool other than ArcSSH?",
      a: "Choose Termius if you need native iOS / iPadOS apps or commercial team RBAC. Choose Motty or Netcatty if you need built-in VNC / RDP remote desktops or Mosh. Choose Tabby, Netcatty, or WindTerm if you rely heavily on Serial ports or third-party plugin ecosystems."
    },
    {
      q: "How does ArcSSH SSH MCP differ from built-in AI chat panels?",
      a: "ArcSSH keeps SSH keys outside model context and secures external AI clients behind a standalone dual-mode arcssh-mcp gateway with 7-layer fail-closed rules, POSIX lexical inspection, untruncated desktop approvals, and reversible host/IP pseudonymization."
    }
  ];

  const compare = {
    id: "compare",
    category: "Evaluation & Releases",
    eyebrow: "Source-Verified Engineering Comparison",
    title: "Honest Comparison: ArcSSH vs Peer SSH Clients",
    navTitle: "Honest Comparison",
    lead: "No inflated benchmarks and no hand-waving. Here is how ArcSSH compares objectively against Motty, Netcatty, Termius, Tabby, and WindTerm—including where ArcSSH still lags.",
    description:
      "Transparent comparison of ArcSSH v0.12.0 against Motty, Netcatty, Termius, Tabby, and WindTerm: where ArcSSH leads, where ArcSSH currently lags (missing iOS, Mosh, RDP/VNC), and how to choose.",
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
      <h2 id="matrix">Feature &amp; Architecture Matrix</h2>
      <p>Compiled from <strong>ArcSSH v${version}</strong> source code and public documentation/packaging of peer tools:</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Dimension</th>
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
              <td><strong>License &amp; Cost</strong></td>
              <td>Apache-2.0 open source</td>
              <td>Apache-2.0 open source (name/logo reserved)</td>
              <td>GPL-3.0 open source</td>
              <td>Proprietary; paid tiers for pro features</td>
              <td>MIT open source</td>
              <td>Partially open, free</td>
            </tr>
            <tr>
              <td><strong>UI &amp; Runtime</strong></td>
              <td>Go + Wails v2 (OS WebView) + React 19 / WebGL; 13.86 MB Win x64 installer</td>
              <td>Go + Viva (Metal / Direct3D / Vulkan GPU UI, zero WebView / JS)</td>
              <td>Electron 45 + React 19 + Monaco; 60–180 MB+ installer</td>
              <td>Electron desktop footprint</td>
              <td>Electron (100 MB+ installer)</td>
              <td>C / C++ native, ultra-light</td>
            </tr>
            <tr>
              <td><strong>Platforms</strong></td>
              <td>Win (x64+ARM64) / macOS / Linux / <strong>Android</strong> (<strong>no iOS</strong>)</td>
              <td>macOS / Win (x64+ARM64) / Linux (<strong>no Android / iOS</strong>)</td>
              <td>Win x64 / macOS / Linux (<strong>no Android / iOS / Win ARM64</strong>)</td>
              <td><strong>Win / macOS / Linux / iOS / Android</strong></td>
              <td>Win / macOS / Linux desktop</td>
              <td>Win / macOS / Linux desktop</td>
            </tr>
            <tr>
              <td><strong>Protocols</strong></td>
              <td>SSH / SFTP (SCP fallback) / Local PTY / <code>-L/-R/-D/HTTP</code> tunnels / X11 (<strong>no Mosh/RDP/VNC/Serial</strong>)</td>
              <td>SSH / SFTP / SCP / Local PTY / Tunnels / X11 + <strong>Mosh, VNC &amp; RDP</strong></td>
              <td>SSH / SFTP / Local PTY / Tunnels + <strong>Serial, Mosh, RDP, VNC</strong></td>
              <td>SSH / SFTP / Mosh / port forwarding (pro paid)</td>
              <td>SSH / SFTP / Local / <strong>Serial / Telnet</strong> / Tunnels</td>
              <td>SSH / SFTP / Local / <strong>Serial / Telnet</strong> / Tunnels</td>
            </tr>
            <tr>
              <td><strong>Large Logs &amp; Editor</strong></td>
              <td>1-RTT <code>SftpOpenFileSmart</code>, 64-way stream search, 16-lang CodeMirror 6 (LCS Diff / <code>.bak</code>), 4-ch SFTP + zero-disk relay</td>
              <td>1 MiB built-in editor + <code>sudo</code> SFTP / SCP fallback + cross-host copy</td>
              <td>Monaco editor (<code>CRLF→LF</code>) + dual-pane SFTP + SSH Bridge</td>
              <td>Basic SFTP &amp; editor (full features paid)</td>
              <td>Basic SFTP or community plugins</td>
              <td>Fast editor, log highlighting &amp; local sync</td>
            </tr>
            <tr>
              <td><strong>AI &amp; MCP Governance</strong></td>
              <td>Dual-mode <code>arcssh-mcp</code> (16 tools, 7-layer fail-closed, lexical checks, <code>CONFIRM</code> guard, pseudonymize) + 7 zero-bundle ACP CLIs</td>
              <td>Built-in Ask/Agent (redacted + gated) + standalone <code>mcp-serve</code> / HTTP MCP (Observe/Ask)</td>
              <td>Built-in 15-provider LLM client + floating MCP prompt (no standalone offline daemon)</td>
              <td>Proprietary paid AI helper</td>
              <td>Community AI plugins</td>
              <td>No built-in AI or MCP gateway</td>
            </tr>
            <tr>
              <td><strong>Monitor &amp; E2EE Sync</strong></td>
              <td>CPU/RAM/Net/Disk/GPU + service discovery; 4-backend E2EE (WebDAV/S3/GitHub &amp; Gitee Gist) + <code>.arcsshbak</code></td>
              <td>Split monitor &amp; multi-host dashboard; WebDAV/S3/Gist (HLC+tombstones) + <code>.mottybak</code></td>
              <td>Basic host probe; zero-knowledge cloud sync (plaintext fallback if keyring missing)</td>
              <td>No telemetry; mature cloud sync &amp; teams</td>
              <td>No telemetry; sync via plugins</td>
              <td>Basic stats; local config only</td>
            </tr>
            <tr>
              <td><strong>Plugin Ecosystem</strong></td>
              <td>No third-party plugin marketplace (built into native core)</td>
              <td>No third-party plugin marketplace</td>
              <td>Large plugin platform</td>
              <td>Closed platform</td>
              <td>Mature community plugin ecosystem</td>
              <td>Scriptable configs</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="where-arcssh-leads">Where ArcSSH Leads</h2>
      <div class="compare-panel lead">
        <h3>Clear Engineering Advantages Today</h3>
        <ul>
          <li><strong>7-Layer Fail-Closed SSH MCP &amp; Pseudonymization</strong>: Combines bounded POSIX lexical analysis (17 unwrapped wrappers, anti-lockout <code>CONFIRM</code> prompt, <code>PathScope</code>, host/IP pseudonymization, and 8-client setup) with seamless single-entry online/offline fallback and zero-bundle ACP across 7 local CLI agents.</li>
          <li><strong>Purpose-Built Millisecond Large-Log Engine &amp; 4-Ch SFTP</strong>: 1-RTT 96 KB initial window, 256 KB adjacent prefetch, pooled handles, 64-way streaming search, 4-channel SFTP, 32 MiB SWR cache, and zero-disk cross-host relay.</li>
          <li><strong>Lean Desktop + Shared-Core Native Android &amp; Windows ARM64</strong>: Delivers ~14 MB desktop installers alongside a native Android APK (&gt;92% shared Go core, 16 KB aligned, AndroidKeyStore) and native Windows ARM64 builds—synced via 4 E2EE backends or <code>.arcsshbak</code>.</li>
          <li><strong>Agentless Service Discovery &amp; Operational Ergonomics</strong>: Auto-discovers listening services/logs, supports Chinese Pinyin search, 12 charsets (including GB18030), full-width IME guard, and Windows EDR deadlock self-healing.</li>
        </ul>
      </div>

      <h2 id="where-arcssh-lags">Where ArcSSH Currently Lags</h2>
      <div class="compare-panel gap">
        <h3>Honest Boundaries &amp; Missing Pieces</h3>
        <ul>
          <li><strong>No iOS / iPadOS App Yet</strong>: Native clients cover Windows, macOS, Linux, and Android; Apple mobile devices are not supported yet (unlike Termius).</li>
          <li><strong>No Built-In RDP / VNC, Mosh, Serial, or Telnet Kernels</strong>: ArcSSH focuses strictly on SSH, SFTP, Local PTY, and port forwarding—whereas Motty natively integrates VNC/RDP and Mosh, and Netcatty/Tabby/WindTerm cover Serial and Telnet.</li>
          <li><strong>No Third-Party Plugin Marketplace</strong>: Keeping binaries small and stable means all features live inside the native core rather than an open extension runtime like Tabby or Netcatty.</li>
          <li><strong>OS WebView UI &amp; Single-User Sync Scope</strong>: Unlike Motty's pure GPU Viva UI or WindTerm's C++ widgets, ArcSSH renders UI through OS WebView2/WebKit; sync and vaults target single-engineer multi-device workflows without commercial multi-user RBAC teams.</li>
        </ul>
      </div>

      <h2 id="how-to-choose">How to Choose by Scenario</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Primary Workflow</th>
              <th>Best Fit</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Heavy remote large-log triage, governed AI ops (Claude Code / Cursor / Codex), lean desktop + Android sync</td>
              <td><strong>ArcSSH</strong></td>
              <td>Specialized large-log viewer, 7-layer fail-closed MCP, ~14 MB footprint, and native Android APK fit directly.</td>
            </tr>
            <tr>
              <td>Zero-WebView pure GPU desktop UI plus built-in VNC/RDP remote desktops and Mosh on desktop OSes</td>
              <td><strong>Motty</strong></td>
              <td>Ships native VNC/RDP and Mosh in a lightweight Go + Viva binary (note: no Android app).</td>
            </tr>
            <tr>
              <td>Hundreds of themes, multi-protocol Swiss-army knife (Serial/RDP/VNC/Mosh), and built-in multi-LLM chat</td>
              <td><strong>Netcatty</strong></td>
              <td>Rich theme customization and broad protocol support if Electron RAM footprint is acceptable.</td>
            </tr>
            <tr>
              <td>Multi-engineer team RBAC permissions and iOS / iPadOS coverage with commercial support</td>
              <td><strong>Termius</strong></td>
              <td>Best-in-class Apple mobile support and commercial team vault administration.</td>
            </tr>
            <tr>
              <td>Serial hardware debugging, Telnet, or rich third-party community plugins</td>
              <td><strong>Tabby or WindTerm</strong></td>
              <td>Deep Serial/Telnet support; pick WindTerm for C++ minimalism or Tabby for plugins.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="compare-faq">Comparison FAQ</h2>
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
    category: "Operations & Safety",
    eyebrow: "Crash Recovery, Redaction & Signed Updates",
    title: "Troubleshooting & Security Operations Guide",
    navTitle: "Troubleshooting & Updates",
    lead: "Diagnose startup failures, export scrubbed reports safely, understand automatic Windows EDR deadlock self-healing, and verify Ed25519-signed releases.",
    description:
      "ArcSSH troubleshooting guide: 1 MiB rotating crash logs, two-stage redacted diagnostic report export, Windows EDR asyncpreempt deadlock healing, Ed25519 signed updates, and security reporting.",
    bodyHtml: `
      <h2 id="crash-logs">Crash Logs &amp; Rotating Diagnostics</h2>
      <p>ArcSSH initializes <code>internal/crashlog</code> early during boot, writing logs under <code>&lt;DataDir&gt;/logs/</code> (e.g., <code>%APPDATA%\\ArcSSH\\logs\\</code> on Windows):</p>
      <ul>
        <li><strong>1 MiB Log Rotation</strong>: <code>arcssh.log</code> automatically rotates to <code>arcssh.log.1</code> at <code>1 MiB</code>.</li>
        <li><strong>Crash Archival (Latest 5)</strong>: Go runtime crashes route to <code>crash.log</code> via <code>debug.SetCrashOutput</code>. Clean exits delete 0-byte <code>crash.log</code> files; non-empty crashes are archived as <code>crash-&lt;timestamp&gt;.log</code> (retaining 5 archives) and surfaced via a non-intrusive top banner on next launch.</li>
        <li><strong>Native Windows Fatal Dialog</strong>: Fatal boot errors invoke native Win32 <code>MessageBoxW</code> with the exact error and log directory so GUI launches never fail silently.</li>
      </ul>

      <h2 id="diagnostic-report">One-Click Redacted Diagnostic Report</h2>
      <p>Under <strong>Settings → Diagnostics</strong>, clicking <strong>Export Diagnostic Report</strong> (<code>ExportDiagnosticReport</code>) generates a plaintext <code>diag-YYYYMMDD-HHMMSS.txt</code> bundle:</p>
      <ul>
        <li><strong>Contents</strong>: Build version/commit, OS/arch, data directory mode, up to 400 recent log lines (256 KiB bounded ring buffer), and the previous crash report (up to 64 KiB).</li>
        <li><strong>Two-Stage Longest-First Redaction</strong>:
          <ol>
            <li>Stage 1: Replaces known hostnames, IPs, usernames, proxies, and key material longest-first to avoid partial leaks.</li>
            <li>Stage 2: Normalizes your home directory to <code>~</code> and scrubs PEM private keys, embedded URL credentials, <code>Authorization / Bearer</code> headers, secret key-value pairs, well-known tokens (<code>sk-</code>, <code>ghp_</code>, <code>AKIA</code>, <code>xox*</code>), emails, and IPv4/IPv6 addresses.</li>
          </ol>
        </li>
      </ul>

      <h2 id="edr-deadlock-healing">Windows EDR / DLP Deadlock Self-Healing</h2>
      <p>Certain endpoint security / DLP agents hook Windows thread-control APIs in <code>ntdll.dll</code>, <code>kernel32.dll</code>, or <code>kernelbase.dll</code> (<code>NtSuspendThread</code>, <code>NtGetContextThread</code>, <code>NtSetContextThread</code>, <code>NtResumeThread</code>), which can deadlock Go's asynchronous goroutine preemption.</p>
      <div class="callout">
        <div class="callout-title">Automatic Zero-Overhead Detection &amp; Single Relaunch</div>
        <p>At the very beginning of <code>main()</code> on Windows, ArcSSH inspects the entry bytes and indirect jump targets of those APIs. Clean systems incur zero relaunch cost; if a third-party DLL hook is detected and <code>GODEBUG=asyncpreemptoff</code> is not already set, ArcSSH relaunches itself once with <code>GODEBUG=asyncpreemptoff=1</code> and exits the hooked parent process.</p>
      </div>
      ${codeBlock(
        "PowerShell (Manual Override if Needed)",
        `$env:GODEBUG = "asyncpreemptoff=1"
.\\ArcSSH.exe`,
        "Copy"
      )}

      <h2 id="signed-updates">Signed In-App Updates (Ed25519 + SHA-256)</h2>
      <ul>
        <li><strong>Anti-Downgrade &amp; Anti-Swap Verification</strong>: Before applying an update, ArcSSH verifies the downloaded package against an embedded Ed25519 public key (binding release <code>version</code>, asset <code>filename</code>, and <code>SHA-256</code> digest).</li>
        <li><strong>Layout-Aware Upgrade Paths</strong>: Self-updatable desktop installs and portable archives hand off to the out-of-process <code>--apply-update</code> helper while keeping portable data intact; package-managed installs (apt/dnf/Homebrew/Scoop) surface the appropriate package manager upgrade command instead of mutating managed files.</li>
      </ul>

      <h2 id="common-issues">Common Issues &amp; Resolutions</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Symptom</th>
              <th>Likely Cause</th>
              <th>Resolution</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Keystore denied or <code>ErrKeyLost</code> on launch</td>
              <td>macOS Keychain locked/denied, missing <code>libsecret</code> daemon on Linux, or encrypted vault exists after manual key deletion.</td>
              <td>Unlock/grant Keychain access and relaunch. ArcSSH never silently overwrites lost keys; use explicit recovery or switch to portable <code>.master.key</code> mode only if old key is unrecoverable.</td>
            </tr>
            <tr>
              <td>Missing WebView2 Runtime on Windows</td>
              <td>Stripped OS image or offline environment lacks Microsoft Edge WebView2 Evergreen Runtime.</td>
              <td>Re-run the official NSIS installer to bootstrap WebView2 or install Microsoft's Evergreen Standalone Installer.</td>
            </tr>
            <tr>
              <td><code>arcssh-mcp</code> rejects write/high-risk tool calls</td>
              <td>ArcSSH desktop app is closed or locked while an AI client invoked a tool requiring interactive approval.</td>
              <td>Intended fail-closed protection: open and unlock the ArcSSH desktop window, then retry so the approval prompt can appear.</td>
            </tr>
            <tr>
              <td>Dev build prompts to import release data</td>
              <td><code>-tags dev</code> builds use an isolated single-instance ID and data directory; on first empty start they offer a one-time read-only re-encrypted import.</td>
              <td>Accept or dismiss safely—cloud sync secrets and active sessions are excluded and release data is never modified.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 id="security-reporting">Private Vulnerability Reporting</h2>
      <p>Because ArcSSH handles SSH credentials, private keys, and local MCP bridges, <strong>do not disclose security vulnerabilities in public GitHub Issues</strong>. Report privately via:</p>
      <ul>
        <li><strong>GitHub Security Advisories (Preferred)</strong>: <a href="${SITE_INFO.repoUrl}/security/advisories" target="_blank" rel="noopener noreferrer">Security → Advisories</a>.</li>
        <li><strong>Direct Email</strong>: <a href="mailto:${SITE_INFO.securityEmail}">${SITE_INFO.securityEmail}</a> with version, OS, reproduction steps, and impact assessment (48h acknowledgment target).</li>
      </ul>
    `
  };

  return [syncSecurity, compare, troubleshooting];
}
