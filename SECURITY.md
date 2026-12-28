# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.x` | Yes |

## Security Model

`icm-monitor` is designed as a **local developer tool**:
- It binds to `127.0.0.1` (loopback) by default. Do not expose it directly to the public internet without a reverse proxy and authentication.
- It reads files strictly within the configured `--root` directory and serves static HTML/JSON/SSE with no runtime npm dependencies.
- All dynamic values rendered in the browser UI and `/issues` report are HTML-escaped to prevent XSS.

## Reporting a Vulnerability

Please report security vulnerabilities privately rather than opening a public issue:
- Use GitHub's **Private Vulnerability Reporting** ("Report a vulnerability") on the repository's **Security** tab, or
- Email `me@jonsalud.net` with a concise description and reproduction steps.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
