<div align="center">
  <img src="guardrail/dashboard/icons/icon-192.png" alt="Guardrail Logo" width="84" height="84" />
  <h1>Guardrail</h1>
  <p><strong>Human-in-the-loop browser safety, policy enforcement, and trusted-contact approval system.</strong></p>
  <p>
    <a href="https://guardrail-dashboard.onrender.com">Trusted Contact Portal</a> •
    <a href="https://guardrail-ui.onrender.com/health">API Health</a> •
    <a href="guardrail/README.md">Detailed Architecture &amp; Specs</a>
  </p>
</div>

---

Guardrail protects vulnerable or non-technical web users (**Wards**) from high-risk browser actions, financial deception, and destructive clicks by pausing risky interactions in the browser and routing approval requests to designated **Trusted Contacts** (caretakers or family members) via a dedicated web portal and mobile PWA with lock-screen push notifications.

---

## Core Capabilities

- **Capturing-Phase Browser Interception (`guardrail/extension`):** Evaluates interactive clicks, form submissions, risky downloads (`chrome.downloads`), and suspicious destinations against configurable risk policies (`ALLOW`, `WARN`, `PROTECT`).
- **Isolated Staging Mode:** High-risk (`PROTECT`) actions are intercepted via `preventDefault()` and `stopImmediatePropagation()` and quarantined inside a closed Shadow DOM modal while awaiting review.
- **Decoupled Execution Guarantee:** An `APPROVED` decision from a caretaker **never** auto-executes or replays synthetic clicks. Execution only proceeds when the Ward physically clicks **Continue Action** and 10 single-use continuation checks pass (15-minute TTL, origin/path match, DOM attachment, unconsumed binding).
- **Trusted Contact Pairing & Multi-Ward Oversight:** One-time device pairing via QR code, Crockford Base32 pairing codes (`XXXX-XXXX`), or email invitations (Resend), supporting multiple connected wards and instant disconnect/revocation.
- **Mobile PWA & Web Push Notifications:** Caretakers can install the Trusted Contact Portal as a PWA and receive VAPID Web Push lock-screen alerts that deep-link directly to the pending request (`/#detail/<id>`).
- **Privacy & Authorization Boundaries:** Payloads transmit action metadata and digests—not passwords, OTPs, or CVVs. Clerk OIDC JWTs + 30-day HMAC-signed extension session tokens (`HS256`) enforce strict `USER` vs. `TRUSTED_CONTACT` separation and anti-self-approval (`403`).

---

## Architecture

```mermaid
sequenceDiagram
    autonumber
    actor Ward as Ward (Chrome Extension)
    participant Srv as Guardrail API (Node + SQLite)
    actor Contact as Caretaker (Dashboard / Mobile PWA)

    Ward->>Ward: Risky action intercepted in capturing phase (Stage: HELD)
    Ward->>Srv: POST /api/v1/approval-requests (metadata + action digest)
    Srv-->>Contact: SSE stream + Web Push (VAPID) lock-screen alert
    Contact->>Srv: Inspect details & POST /api/v1/approval-requests/:id/decide
    Note over Srv: Atomic state transition (APPROVED / REJECTED)
    Ward->>Srv: Sync status via SSE / polling
    Note over Ward: Zero auto-execution — user retains final click
    Ward->>Ward: Clicks "Continue Action" -> single-use continuation runs
```

### Repository Layout

| Path | Description | Stack |
| :--- | :--- | :--- |
| [`guardrail/extension`](guardrail/extension) | Manifest V3 extension: DOM detector, risk engine, closed Shadow DOM staging UI, popup & settings | TypeScript, MV3, `esbuild`, QR code |
| [`guardrail/dashboard`](guardrail/dashboard) | Trusted Contact Portal & installable PWA (`sw.js`, Web Push, Overview, Pending, Decision History, Settings) | TypeScript, Vanilla DOM, CSS, Clerk JS |
| [`guardrail/server`](guardrail/server) | Authoritative approval REST API, SSE hub, SQLite persistence (`PRAGMA secure_delete = 1`), Web Push & Resend | Node.js 20+, `better-sqlite3`, `jose`, `web-push` |
| [`guardrail/demo-sites`](guardrail/demo-sites) | Controlled synthetic fixtures and interactive banking test page for end-to-end verification | Static HTML5 & JS |
| [`render.yaml`](render.yaml) | Render Web Service deployment blueprint for the API backend | Render Blueprint |
| [`docs`](docs) | Architecture notes, audit reports, and deployment guides (`guardrail/docs`) | Markdown |

---

## Quick Start (Local Development)

Requires **Node.js >= 20**.

### 1. Install Dependencies
```bash
npm --prefix guardrail/extension install
npm --prefix guardrail/dashboard install
npm --prefix guardrail/server install
```

### 2. Start Backend API & Dashboard
```bash
# Terminal 1: Build and start backend API (default port 3000)
npm --prefix guardrail/server run build && npm --prefix guardrail/server start

# Terminal 2: Start Trusted Contact Dashboard dev server (http://localhost:5173)
npm --prefix guardrail/dashboard run dev
```

### 3. Build & Load the Chrome Extension
```bash
# Terminal 3: Build extension bundle into guardrail/extension/dist
npm --prefix guardrail/extension run build
```
1. Open Chrome and go to `chrome://extensions/`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select [`guardrail/extension/dist`](guardrail/extension/dist).

### 4. Test End-to-End
Open [`guardrail/demo-sites/test-page/index.html`](guardrail/demo-sites/test-page/index.html) in Chrome, pair your extension with the dashboard (`http://localhost:5173`), and trigger a protected (`PROTECT`) test action to walk through staging, approval, and continuation.

---

## Production Build & Deployment

### Live Render Services
- **Trusted Contact Dashboard & PWA:** `https://guardrail-dashboard.onrender.com` (Static site built from `guardrail/dashboard` with `GUARDRAIL_ENV=production GUARDRAIL_API_BASE_URL=https://guardrail-ui.onrender.com`)
- **Approval Backend API:** `https://guardrail-ui.onrender.com` (Node service deployed via [`render.yaml`](render.yaml))

### Package Production Extension
```bash
GUARDRAIL_API_BASE_URL="https://guardrail-ui.onrender.com" npm --prefix guardrail/extension run package:extension
```
Outputs both the unpacked production bundle in `guardrail/extension/dist/` and the Chrome Web Store archive at `guardrail/extension/dist/guardrail-extension-v1.0.0.zip`.

### Key Environment Variables

| Variable | Subsystem | Purpose |
| :--- | :--- | :--- |
| `GUARDRAIL_ENV` | All | Runtime profile (`development`, `test`, `pilot`, `production`) |
| `GUARDRAIL_API_BASE_URL` | Extension, Dashboard | Authoritative backend origin injected at build time (`https://...` required in prod) |
| `GUARDRAIL_DASHBOARD_URL` | Server | Public dashboard URL used for pairing links and push notification tap targets |
| `GUARDRAIL_ALLOWED_ORIGINS` | Server | Comma-separated allowed CORS origins (`chrome-extension://...`, `https://...`) |
| `GUARDRAIL_DB_PATH` | Server | Absolute SQLite database path (e.g. `/var/lib/guardrail/guardrail.sqlite`) |
| `CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY` / `CLERK_FRONTEND_API` | Dashboard, Server | Identity provider / OIDC JWKS configuration |
| `GUARDRAIL_EXTENSION_SECRET` | Server (Optional) | HMAC secret for minting 30-day extension session tokens (auto-persists in SQLite if omitted) |
| `GUARDRAIL_VAPID_PUBLIC_KEY` / `GUARDRAIL_VAPID_PRIVATE_KEY` | Server (Optional) | Stable Web Push VAPID keys across deploys (auto-persists in SQLite if omitted) |
| `RESEND_API_KEY` / `GUARDRAIL_EMAIL_FROM` | Server (Optional) | Transactional invitation email delivery via Resend |

---

## Testing & Verification

```bash
# Type-check all subsystems
npm --prefix guardrail/server run type-check
npm --prefix guardrail/dashboard run type-check
npm --prefix guardrail/extension run type-check

# Server integration & security suites
npm --prefix guardrail/server test
npm --prefix guardrail/server run test:oidc
npm --prefix guardrail/server run test:api
npm --prefix guardrail/server run test:push

# Dashboard push & shell tests
npm --prefix guardrail/dashboard run test:push
npm --prefix guardrail/dashboard run test:shell

# Extension core suites
npm --prefix guardrail/extension test
```

---

## Known Boundaries

- **Programmatic `form.submit()`:** Calling `HTMLFormElement.prototype.submit()` directly bypasses DOM events under the HTML spec; interactive submissions (`requestSubmit()`, submit buttons, Enter key) are intercepted without monkey-patching the page world.
- **Prior Page Side Effects:** DOM interception halts browser execution at the capturing phase, but cannot roll back prior page script network calls. If the target DOM element detaches or page origin changes before approval completes, continuation fails closed.
- **More Details:** See [`guardrail/README.md`](guardrail/README.md) for the full 9-stage protocol, risk engine rules, troubleshooting table, and security invariants.
