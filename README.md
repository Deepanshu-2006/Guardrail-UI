<div align="center">
  <img src="guardrail/dashboard/icons/icon-192.png" alt="Guardrail Logo" width="80" height="80" />
  <h1>Guardrail</h1>
  <p><strong>Human-in-the-loop browser safety and trusted-contact approval for high-risk web actions.</strong></p>
</div>

---

Guardrail protects everyday or vulnerable users (**Wards**) from phishing links, unsafe downloads, and irreversible financial actions. When a risky action is detected in Chrome, Guardrail pauses it in the browser and asks a paired **Trusted Contact** (family member or caregiver) to review and approve or reject it—without ever auto-clicking or executing actions on the user's behalf.

## How It Works

1. **Detect & Pause in Browser:** The Manifest V3 extension evaluates interactive clicks, form submissions, downloads, and lookalike domains. Low-risk actions pass normally, while high-risk actions are paused before execution.
2. **Notify Caretaker:** The Ward sends an approval request (stripped of passwords, card numbers, and form inputs) to their paired Trusted Contact via the Guardrail Portal and mobile PWA lock-screen alerts.
3. **Approve or Reject:** The Trusted Contact inspects the risk score, domain, and reasons from desktop or mobile and records **Approve Action** or **Reject Action**.
4. **User-Confirmed Continuation:** Even after caretaker approval, the action remains safely paused until the Ward confirms continuation back in the browser.

---

## Screenshots

### Chrome Extension Popup
Displays signed-in Ward identity, linked Guardian status, health summary, and protection boundaries.

<p align="center">
  <img src="guardrail/docs/screenshots/extension-popup.png" alt="Guardrail Extension Popup" width="380" />
</p>

---

### Trusted Contact Dashboard (Desktop)

#### Overview
Real-time view of connected Wards, pending requests awaiting review, and consent-only enforcement status.

![Guardrail Dashboard Overview](guardrail/docs/screenshots/dashboard-overview.png)

#### Pending Request & Approval Flow
Inspects action risk scores, domain context, and warning signals before confirming an approval decision.

![Guardrail Pending Request & Approval](guardrail/docs/screenshots/dashboard-approval.png)

#### Rejection & Decision History
Flagged phishing/spoofing actions can be rejected with a reviewer note and inspected in the immutable decision archive.

![Guardrail Rejection & Decision History](guardrail/docs/screenshots/dashboard-rejection.png)

---

### Mobile PWA Companion

| Approval Queue | Request Review (Approve / Reject) |
| :---: | :---: |
| <img src="guardrail/docs/screenshots/mobile-pwa-queue.png" alt="Mobile PWA Queue" width="260" /> | <img src="guardrail/docs/screenshots/mobile-pwa.png" alt="Mobile PWA Review Sheet" width="260" /> |

| Protected Wards & Pairing | Decision History |
| :---: | :---: |
| <img src="guardrail/docs/screenshots/mobile-pwa-wards.png" alt="Mobile PWA Protected Wards" width="260" /> | <img src="guardrail/docs/screenshots/mobile-pwa-history.png" alt="Mobile PWA Decision History" width="260" /> |

---

## Project Structure

- [`guardrail/extension`](guardrail/extension) — Chrome Manifest V3 extension (DOM interception, risk engine, staging modal, popup)
- [`guardrail/dashboard`](guardrail/dashboard) — Trusted Contact web portal & installable mobile PWA
- [`guardrail/server`](guardrail/server) — Approval workflow API, real-time sync, invitations, and Web Push alerts
- [`guardrail/demo-sites`](guardrail/demo-sites) — Controlled test pages for local demonstrations

For developer setup, build instructions, and full architectural specs, see [`guardrail/README.md`](guardrail/README.md).
