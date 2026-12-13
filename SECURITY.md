# Security Policy

## Supported Versions

Security fixes are applied to the active `0.11.x` release line.

| Version | Supported |
| :--- | :--- |
| `0.11.x` (latest) | Yes |
| `< 0.11.0` | No |

## Reporting a Vulnerability

Because ArcSSH manages SSH credentials, private keys, remote SFTP access, and local MCP bridges, **please do not report security vulnerabilities through public GitHub Issues**.

Instead, please use one of the following private channels:

1. **GitHub Security Advisories** (preferred): open a private vulnerability report under the repository's **Security → Advisories → Report a vulnerability** tab.
2. **Direct email**: send details to `security@arcssh.dev` with:
   - Affected ArcSSH version, OS, and installation type
   - Step-by-step reproduction or minimal proof of concept
   - Estimated impact and any suggested mitigation

We aim to acknowledge reports within **48 hours** and provide an initial assessment and fix timeline within **5 business days**.

## Security Architecture Highlights

- **Local-only credential storage**: Host passwords, passphrases, and secret env vars are never stored in plaintext. ArcSSH uses OS-native secure key storage (Windows DPAPI, macOS Keychain, Linux Secret Service, Android Keystore) combined with AES-256-GCM encryption (`gcm:v1:`).
- **Strict host key verification**: SSH connections validate server fingerprints against `known_hosts` with explicit user confirmation on first connection or mismatch.
- **Fail-closed SSH MCP governance**:
  - Host-level `readOnly` and `isProduction` hard guards cannot be overridden by MCP clients.
  - High-risk shell commands and writes require explicit interactive desktop approval with full command preview (never truncated) and fail closed when the desktop app is unavailable or timed out.
  - Sensitive tokens, private key headers, and known host passwords are automatically redacted from MCP outputs and audit logs.
- **Release integrity**: Every official release publishes `SHA256SUMS.txt` and `latest.json` so you can verify installer checksums before execution.
