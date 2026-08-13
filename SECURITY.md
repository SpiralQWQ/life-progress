# Security Policy

## Supported Versions

We provide security updates for the **latest released version**. Older versions are best-effort and patched on a case-by-case basis.

| Version | Supported |
|:--------|:----------|
| 4.x (latest) | ✅ |
| < 4.x | ❌ Best-effort only |

## Reporting a Vulnerability

This app processes **screenshots of your own screen** and sends them to cloud vision models (GLM / Qwen). Privacy and data-integrity issues are treated with the highest priority.

Please **do not open a public issue** for security problems. Instead, report privately via one of these channels:

1. **GitHub Security Advisory** — go to the repository → **Security** tab → **Report a vulnerability** (recommended).
2. **Email the maintainer** — use the contact in the repository owner profile.

### What to include

- Affected version(s) and the steps to reproduce
- Impact description (data exposure, crash, privilege issue, etc.)
- Any suggested fix, if you have one

### Response timeline

- **Acknowledgment**: within 48 hours
- **Triage + initial fix target**: within 7 days
- **Coordinated disclosure**: we prefer a 30-day embargo before public disclosure to allow users to update

## Scope

In-scope: the Electron app, its IPC surface, cloud-API handling, export/import paths, and encryption features.

Out-of-scope: third-party libraries (report them upstream), and deliberate self-surveillance use cases (this tool is explicitly a screen-recording activity tracker).

## Security Notes

- API keys are stored in the OS-protected app-data directory (`%APPDATA%/LifeProgress/settings.json`), never hardcoded.
- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
- A 200-command IPC whitelist is enforced in `src/preload.js`.
- See `README.md` → Security section for the full hardening list.
