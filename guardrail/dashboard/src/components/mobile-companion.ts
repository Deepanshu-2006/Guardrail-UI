/**
 * Guardrail Mobile PWA Companion — Purpose-Built Phone Interface
 *
 * Dedicated mobile-first UI for <= 768px viewports and standalone PWA launches.
 * Inspired by a floating-pill bottom dock + detached circular action button,
 * crafted in Guardrail's Quiet Assurance (#EDE6D6 / #1F291A) editorial palette.
 */

import {
  ApprovalRequest,
  ApprovalStatus,
  PolicyAuditRecord,
  RiskLevel,
  TrustedContactPolicySummary,
  TrustedContactProfile,
} from '../types.js';
import { setAnimatedHeading } from './icons.js';
import { formatTimestamp, isRequestExpired } from './detail.js';
import { createAmbientBackdrop, getRealTimeScenery } from './pixel-scenery.js';
import { setupInteractiveBottomSheet } from './mobile-sheet-utils.js';
import { attachPairingCodeKeyboard, closeActivePairingKeyboard } from './pairing-code-keyboard.js';
import { showConnectWardModal, showDisconnectWardModal } from './connect-modal.js';
import { WardSummary } from './wards-control-modal.js';

function extractPairingCodeFromQr(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const inviteMatch = trimmed.match(/[?&]invite=([^&#\s]+)/i);
  const candidate = inviteMatch?.[1] ? decodeURIComponent(inviteMatch[1]).trim() : trimmed;
  const upper = candidate.toUpperCase();
  const normalized = /^\d{8}$/.test(upper) ? `${upper.slice(0, 4)}-${upper.slice(4, 8)}` : upper;
  if (/^(?:\d{4}-\d{4}|GR-INV-[A-Z0-9]{4}-[A-Z0-9]{4}|INV-[A-Z0-9_-]+)$/.test(normalized)) {
    return normalized;
  }
  return null;
}

function openQrScannerModal(onCodeDetected: (code: string) => void): void {
  if (typeof document === 'undefined' || !document.body) return;
  document.getElementById('gd-qr-scanner-root')?.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'gd-qr-scanner-root';
  backdrop.className = 'gd-qr-scanner-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', 'Scan Pairing QR Code');

  const card = document.createElement('div');
  card.className = 'gd-qr-scanner-card';

  const header = document.createElement('div');
  header.className = 'gd-qr-scanner-header';

  const titleEl = document.createElement('span');
  titleEl.className = 'gd-qr-scanner-title';
  titleEl.textContent = 'Scan Pairing QR';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gd-qr-scanner-close';
  closeBtn.setAttribute('aria-label', 'Close scanner');
  closeBtn.textContent = '✕';

  header.appendChild(titleEl);
  header.appendChild(closeBtn);

  const viewport = document.createElement('div');
  viewport.className = 'gd-qr-scanner-viewport';

  const video = document.createElement('video');
  video.className = 'gd-qr-scanner-video';
  video.setAttribute('playsinline', '');
  video.setAttribute('autoplay', '');
  video.muted = true;

  const frame = document.createElement('div');
  frame.className = 'gd-qr-scanner-frame';

  viewport.appendChild(video);
  viewport.appendChild(frame);

  const statusEl = document.createElement('div');
  statusEl.className = 'gd-qr-scanner-status';
  statusEl.textContent = 'Point camera at the QR code in Guardrail';

  card.appendChild(header);
  card.appendChild(viewport);
  card.appendChild(statusEl);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  let stream: MediaStream | null = null;
  let rafId: number | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    document.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') cleanup();
  };
  document.addEventListener('keydown', onKeyDown);
  closeBtn.addEventListener('click', cleanup);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) cleanup();
  });

  const BarcodeDetectorCtor = (window as unknown as {
    BarcodeDetector?: new (opts: { formats: string[] }) => {
      detect: (src: HTMLVideoElement) => Promise<Array<{ rawValue?: string }>>;
    };
  }).BarcodeDetector;

  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    statusEl.classList.add('error');
    statusEl.textContent =
      'Camera requires HTTPS or localhost (adb reverse tcp:5173 tcp:5173). Enter the 8-digit code manually.';
    return;
  }

  if (!BarcodeDetectorCtor) {
    statusEl.classList.add('error');
    statusEl.textContent =
      'Live QR scanning is not supported in this browser. Use your phone Camera app or enter the 8-digit code.';
    return;
  }

  const detector = new BarcodeDetectorCtor({ formats: ['qr_code'] });

  void navigator.mediaDevices
    .getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
    .then(async (mediaStream) => {
      if (closed) {
        mediaStream.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = mediaStream;
      video.srcObject = mediaStream;
      await video.play();

      let lastScanAt = 0;
      const scanLoop = (ts: number) => {
        if (closed) return;
        if (ts - lastScanAt >= 180 && video.readyState >= 2) {
          lastScanAt = ts;
          void detector
            .detect(video)
            .then((codes) => {
              if (closed) return;
              for (const entry of codes) {
                const parsed = entry.rawValue ? extractPairingCodeFromQr(entry.rawValue) : null;
                if (parsed) {
                  cleanup();
                  onCodeDetected(parsed);
                  return;
                }
              }
            })
            .catch(() => {
              // Ignore transient frame decode errors
            });
        }
        rafId = requestAnimationFrame(scanLoop);
      };
      rafId = requestAnimationFrame(scanLoop);
    })
    .catch(() => {
      if (closed) return;
      statusEl.classList.add('error');
      statusEl.textContent = 'Camera permission denied. Allow camera access or enter the 8-digit code.';
    });
}

function formatWardDisplayName(name?: string | null, requesterId?: string | null): string {
  if (name && name.trim()) return name.trim();
  if (!requesterId) return 'Protected Ward';
  const clean = requesterId.replace(/^(usr_|ward_)/i, '').replace(/[_-]+/g, ' ').trim();
  return clean ? clean.replace(/\b\w/g, (c) => c.toUpperCase()) : 'Protected Ward';
}

function resolveSafeHostname(req: ApprovalRequest): string {
  if (req.hostname && req.hostname.trim()) return req.hostname.trim();
  if (req.origin) {
    try {
      return new URL(req.origin).hostname;
    } catch {
      return req.origin;
    }
  }
  return 'Protected Site';
}

export type MobileTab = 'queue' | 'history' | 'wards' | 'settings';

export interface MobileCompanionProps {
  activeTab: MobileTab;
  profile: TrustedContactProfile | null;
  pendingRequests: readonly ApprovalRequest[];
  historyRequests: readonly ApprovalRequest[];
  connectedWards: readonly WardSummary[];
  activeWardFilter: string;
  isRefreshing: boolean;
  isBackendUnavailable: boolean;
  onSelectTab: (tab: MobileTab) => void;
  onSelectWardFilter: (wardId: string) => void;
  onOpenRequestSheet: (requestId: string) => void;
  onRefresh: () => void;
  onConnectWard?: (code: string) => Promise<{
    success: boolean;
    message?: string;
    wardId?: string;
    wardName?: string;
    wardEmail?: string;
    error?: string;
  }>;
  onDisconnectWard?: (wardId: string) => Promise<void> | void;
  onOpenAuth?: () => void;
  onSignOut?: () => void;
  pushStatus?: {
    readonly supported?: boolean;
    readonly isSupported?: boolean;
    readonly permission: NotificationPermission | 'unsupported';
    readonly isSubscribed: boolean;
    readonly vapidConfigured?: boolean;
  };
  isSubscribingPush?: boolean;
  pushActionMessage?: string | { type: 'success' | 'error' | 'info'; text: string } | null;
  onSubscribePush?: () => Promise<void> | void;
  onUnsubscribePush?: () => Promise<void> | void;
  onSendTestPush?: () => Promise<void> | void;
  onLoadWardPolicy?: (wardId: string) => Promise<{
    summary: TrustedContactPolicySummary | null;
    auditHistory: PolicyAuditRecord[] | null;
    auditRestricted?: boolean;
    error?: string | null;
  }>;
}

function getInitials(name?: string | null): string {
  if (!name) return 'GR';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'GR';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function getRiskPriority(level?: RiskLevel): number {
  switch (level) {
    case RiskLevel.CRITICAL: return 4;
    case RiskLevel.HIGH: return 3;
    case RiskLevel.MEDIUM: return 2;
    default: return 1;
  }
}

function openHistoryDetailSheet(
  req: ApprovalRequest,
  wardName: string,
  host: string,
  status: string,
  fullTimestamp: string
): void {
  const existing = document.querySelector('.gd-m-history-sheet-overlay');
  existing?.remove();

  const statusClass = status.toLowerCase();
  const risk = (req.riskLevel || RiskLevel.LOW).toUpperCase();
  const isApproved = status === ApprovalStatus.APPROVED;
  const isRejected = status === ApprovalStatus.REJECTED;

  const overlay = document.createElement('div');
  overlay.className = 'gd-sheet-portal gd-m-history-sheet-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Decision audit details');

  const backdrop = document.createElement('div');
  backdrop.className = 'gd-sheet-backdrop';

  const sheet = document.createElement('div');
  sheet.className = 'gd-mobile-action-sheet gd-m-audit-sheet';

  let sheetController: { close: (immediate?: boolean) => void } | null = null;
  const closeSheet = () => sheetController?.close(false);

  const handle = document.createElement('div');
  handle.className = 'gd-sheet-drag-handle';
  handle.setAttribute('aria-hidden', 'true');

  // Top-right close button + Clean Verdict Header (zero boxes)
  const topRow = document.createElement('div');
  topRow.className = 'gd-m-audit-top';

  const verdictWrap = document.createElement('div');
  verdictWrap.className = `gd-m-audit-verdict ${statusClass}`;

  const iconSvg = isApproved
    ? `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`
    : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;

  const verdictWord = isApproved ? 'Approved' : isRejected ? 'Rejected' : status;
  verdictWrap.innerHTML = `
    <span class="gd-m-audit-icon" aria-hidden="true">${iconSvg}</span>
    <div class="gd-m-audit-verdict-copy">
      <div class="gd-m-audit-verdict-title">${verdictWord}</div>
      <div class="gd-m-audit-verdict-time">${fullTimestamp}</div>
    </div>
  `;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gd-sheet-btn-close';
  closeBtn.setAttribute('aria-label', 'Close decision details');
  closeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
  closeBtn.addEventListener('click', closeSheet);

  topRow.appendChild(verdictWrap);
  topRow.appendChild(closeBtn);

  // Action & Site Name Block (prominent, borderless)
  const actionBlock = document.createElement('div');
  actionBlock.className = 'gd-m-audit-action';

  const siteLine = document.createElement('div');
  siteLine.className = 'gd-m-audit-site';
  siteLine.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg><span>${host}</span>`;

  const title = document.createElement('h2');
  title.className = 'gd-m-audit-title';
  title.textContent = req.actionDescription;

  const reasonText = document.createElement('p');
  reasonText.className = 'gd-m-audit-reason';
  reasonText.textContent =
    req.riskReasons?.[0] || 'Action triggered Guardrail protective policy review.';

  actionBlock.appendChild(siteLine);
  actionBlock.appendChild(title);
  actionBlock.appendChild(reasonText);

  // Clean hairline-separated metadata rows (zero boxes)
  const shortId = req.id.length > 20 ? `${req.id.slice(0, 14)}…` : req.id;
  const catText = req.category ? req.category.replace(/_/g, ' ') : 'Action';
  const reviewerNote = req.decision?.decisionReason || req.cancellationReason;
  const metaList = document.createElement('div');
  metaList.className = 'gd-m-audit-meta';
  metaList.innerHTML = `
    <div class="gd-m-setting-item">
      <span class="gd-m-setting-label">Ward</span>
      <span class="gd-m-setting-val">${wardName}</span>
    </div>
    <div class="gd-m-setting-item">
      <span class="gd-m-setting-label">Category · Risk</span>
      <span class="gd-m-setting-val">${catText} · ${risk}</span>
    </div>
    ${
      reviewerNote
        ? `<div class="gd-m-setting-item">
             <span class="gd-m-setting-label">Note</span>
             <span class="gd-m-setting-val gd-m-audit-note-val"></span>
           </div>`
        : ''
    }
    <div class="gd-m-setting-item">
      <span class="gd-m-setting-label">Request ID</span>
      <span class="gd-m-setting-val" title="${req.id}">${shortId}</span>
    </div>
  `;
  const noteValEl = metaList.querySelector('.gd-m-audit-note-val');
  if (noteValEl && reviewerNote) {
    noteValEl.textContent = reviewerNote;
  }

  const actions = document.createElement('div');
  actions.className = 'gd-sheet-actions';

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'gd-btn-approve-touch';
  doneBtn.textContent = 'Done';
  doneBtn.addEventListener('click', closeSheet);
  actions.appendChild(doneBtn);

  sheet.appendChild(handle);
  sheet.appendChild(topRow);
  sheet.appendChild(actionBlock);
  sheet.appendChild(metaList);
  sheet.appendChild(actions);

  overlay.appendChild(backdrop);
  overlay.appendChild(sheet);
  sheetController = setupInteractiveBottomSheet({ overlay, backdrop, sheet });
  document.body.appendChild(overlay);
}

const NOTIF_DISMISS_KEY = 'gd_m_notif_prompt_dismissed';
let hasShownNotifPromptInSession = false;
let mobileHistoryStatusFilter: 'ALL' | 'APPROVED' | 'REJECTED' = 'ALL';
let mobileHistorySearchQuery = '';
const mobileGliderCache = new Map<string, { left: number; width: number }>();

/**
 * Attaches a sliding background pill indicator behind segmented buttons so switching
 * smoothly animates from the previous button's position to the active button.
 */
function attachSlidingGlider(
  container: HTMLElement,
  gliderClass: string,
  getActiveBtn: () => HTMLElement | null,
  cacheKey: string,
  animOptions: { duration?: number; easing?: string } = {}
): (animate: boolean, updateCache?: boolean) => void {
  const glider = document.createElement('span');
  glider.className = gliderClass;
  glider.setAttribute('aria-hidden', 'true');
  container.appendChild(glider);

  const sync = (animate: boolean, updateCache: boolean = true) => {
    const activeBtn = getActiveBtn();
    if (!activeBtn) {
      container.classList.remove('has-glider');
      const containerW = (container as any).offsetWidth as number | undefined;
      if (typeof containerW === 'number' && containerW > 0) {
        mobileGliderCache.set(cacheKey, { left: Math.max(0, containerW - 44), width: 38 });
      } else {
        mobileGliderCache.delete(cacheKey);
      }
      return;
    }
    const targetLeft = (activeBtn as any).offsetLeft as number | undefined;
    const targetWidth = (activeBtn as any).offsetWidth as number | undefined;
    if (typeof targetLeft !== 'number' || typeof targetWidth !== 'number' || targetWidth <= 0) {
      return;
    }

    container.classList.add('has-glider');
    const prev = mobileGliderCache.get(cacheKey);
    if (glider.style) {
      glider.style.transition = 'none';
      glider.style.width = `${targetWidth}px`;
      glider.style.transform = `translate3d(${targetLeft}px, 0, 0)`;
    }

    if (
      animate &&
      prev &&
      (Math.abs(prev.left - targetLeft) > 0.5 || Math.abs(prev.width - targetWidth) > 0.5)
    ) {
      if ((container as any).isConnected && glider.style) {
        // Already mounted in live DOM: let native CSS transition glide smoothly from prev -> target
        glider.style.transition = '';
        glider.style.width = `${targetWidth}px`;
        glider.style.transform = `translate3d(${targetLeft}px, 0, 0)`;
      } else if (typeof (glider as any).animate === 'function') {
        try {
          (glider as any).animate(
            [
              { transform: `translate3d(${prev.left}px, 0, 0)`, width: `${prev.width}px` },
              { transform: `translate3d(${targetLeft}px, 0, 0)`, width: `${targetWidth}px` },
            ],
            {
              duration: animOptions.duration ?? 420,
              easing: animOptions.easing ?? 'cubic-bezier(0.34, 1.35, 0.64, 1)',
              fill: 'both',
            }
          );
        } catch {
          // ignore animation errors in constrained environments
        }
      }
    }

    if (typeof (activeBtn as any).scrollIntoView === 'function' && (container as any).scrollWidth > (container as any).clientWidth) {
      try {
        (activeBtn as any).scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      } catch {
        // ignore in mock DOM
      }
    }

    if (updateCache) {
      mobileGliderCache.set(cacheKey, { left: targetLeft, width: targetWidth });
    }
  };

  if (typeof queueMicrotask === 'function') {
    queueMicrotask(() => sync(true, true));
  } else if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => sync(true, true));
  }
  return sync;
}

function openWardPolicySheet(
  ward: WardSummary,
  pendingCount: number,
  onLoadWardPolicy: NonNullable<MobileCompanionProps['onLoadWardPolicy']>,
  onViewQueue: () => void
): void {
  document.querySelector('.gd-m-policy-sheet-overlay')?.remove();

  const overlay = document.createElement('div');
  overlay.className = 'gd-sheet-portal gd-m-policy-sheet-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', `${formatWardDisplayName(ward.name, ward.id)} protection policy`);

  const backdrop = document.createElement('div');
  backdrop.className = 'gd-sheet-backdrop';

  const sheet = document.createElement('div');
  sheet.className = 'gd-mobile-action-sheet gd-m-audit-sheet gd-m-policy-sheet';

  let sheetController: { close: (immediate?: boolean) => void } | null = null;
  const close = () => sheetController?.close(false);

  const handle = document.createElement('div');
  handle.className = 'gd-sheet-drag-handle';
  handle.setAttribute('aria-hidden', 'true');

  const wardName = formatWardDisplayName(ward.name, ward.id);
  const firstName = wardName.split(' ')[0];

  const topRow = document.createElement('div');
  topRow.className = 'gd-m-audit-top';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'gd-m-audit-verdict';

  const avatarEl = document.createElement('span');
  avatarEl.className = 'gd-m-ward-avatar';
  avatarEl.textContent = getInitials(wardName);

  const copyEl = document.createElement('div');
  copyEl.className = 'gd-m-audit-verdict-copy';

  const titleEl = document.createElement('div');
  titleEl.className = 'gd-m-audit-verdict-title';
  titleEl.style.color = '#141B11';
  titleEl.textContent = wardName;

  const subEl = document.createElement('div');
  subEl.className = 'gd-m-audit-verdict-time';
  subEl.textContent = ward.email || ward.id;

  copyEl.appendChild(titleEl);
  copyEl.appendChild(subEl);
  titleWrap.appendChild(avatarEl);
  titleWrap.appendChild(copyEl);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gd-sheet-btn-close';
  closeBtn.setAttribute('aria-label', 'Close policy sheet');
  closeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
  closeBtn.addEventListener('click', close);

  topRow.appendChild(titleWrap);
  topRow.appendChild(closeBtn);

  const body = document.createElement('div');
  body.className = 'gd-m-policy-body';
  body.innerHTML = `<div class="gd-m-policy-loading">Loading protection rules…</div>`;

  const actions = document.createElement('div');
  actions.className = 'gd-sheet-actions';

  const queueBtn = document.createElement('button');
  queueBtn.type = 'button';
  queueBtn.className = 'gd-btn-approve-touch';
  queueBtn.textContent =
    pendingCount === 1
      ? `Review ${firstName}'s Request →`
      : pendingCount > 1
        ? `Review ${pendingCount} Requests →`
        : `View ${firstName}'s Queue`;
  queueBtn.addEventListener('click', () => {
    close();
    onViewQueue();
  });

  actions.appendChild(queueBtn);

  sheet.appendChild(handle);
  sheet.appendChild(topRow);
  sheet.appendChild(body);
  sheet.appendChild(actions);

  overlay.appendChild(backdrop);
  overlay.appendChild(sheet);
  sheetController = setupInteractiveBottomSheet({ overlay, backdrop, sheet });
  document.body.appendChild(overlay);

  void onLoadWardPolicy(ward.id)
    .then(({ summary, auditHistory, auditRestricted, error }) => {
      body.innerHTML = '';
      if (error || !summary) {
        const errEl = document.createElement('div');
        errEl.className = 'gd-m-policy-loading';
        errEl.textContent = error || 'Protection policy summary is unavailable right now.';
        body.appendChild(errEl);
        return;
      }

      const isActive = summary.overallStatus === 'ACTIVE';
      const statusCard = document.createElement('div');
      statusCard.className = `gd-m-policy-status-row ${isActive ? 'active' : 'paused'}`;
      const presetLabel = summary.sensitivityPreset.charAt(0).toUpperCase() + summary.sensitivityPreset.slice(1);
      const stagingLabel = summary.stagingModeEnabled ? 'Staging On' : 'Staging Off';
      statusCard.innerHTML = `
        <span class="gd-m-policy-status-left">
          <span class="gd-m-policy-status-dot" aria-hidden="true"></span>
          <span class="gd-m-policy-status-title">${isActive ? 'Protection Active' : 'Protection Paused'}</span>
        </span>
        <span class="gd-m-policy-status-sub">${presetLabel} · ${stagingLabel}</span>
      `;
      body.appendChild(statusCard);

      const rulesList = document.createElement('div');
      rulesList.className = 'gd-m-policy-rules';
      const categories: Array<[string, string]> = [
        ['Destructive Actions', summary.categoryProtections?.destructiveActions ?? 'PROTECT'],
        ['Boundary Guards', summary.categoryProtections?.boundaryGuards ?? 'PROTECT'],
        ['Payment Actions', summary.categoryProtections?.paymentActions ?? 'PROTECT'],
        ['Sensitive Data Input', summary.categoryProtections?.sensitiveData ?? 'WARN'],
        ['External Navigation', summary.categoryProtections?.externalNavigation ?? 'WARN'],
      ];
      categories.forEach(([label, level]) => {
        const item = document.createElement('div');
        item.className = 'gd-m-policy-rule-row';
        const lbl = document.createElement('span');
        lbl.className = 'gd-m-policy-rule-label';
        lbl.textContent = label;
        const norm = String(level || 'PROTECT').toUpperCase();
        const stateEl = document.createElement('span');
        stateEl.className = `gd-m-policy-state ${norm === 'PROTECT' ? 'protect' : norm === 'WARN' ? 'warn' : 'allow'}`;
        const stateText = norm === 'PROTECT' ? 'Protected' : norm === 'WARN' ? 'Warn' : 'Allowed';
        stateEl.innerHTML = `<span class="gd-m-policy-dot" aria-hidden="true"></span><span>${stateText}</span>`;
        item.appendChild(lbl);
        item.appendChild(stateEl);
        rulesList.appendChild(item);
      });
      body.appendChild(rulesList);

      if (auditHistory && auditHistory.length > 0) {
        const auditKicker = document.createElement('div');
        auditKicker.className = 'gd-m-section-kicker';
        auditKicker.textContent = 'Recent Policy Changes';
        body.appendChild(auditKicker);

        const auditList = document.createElement('div');
        auditList.className = 'gd-m-policy-audit';
        auditHistory.slice(0, 3).forEach((entry) => {
          const row = document.createElement('div');
          row.className = 'gd-m-policy-audit-row';
          const mainTxt = document.createElement('span');
          mainTxt.className = 'gd-m-policy-audit-title';
          mainTxt.textContent = (entry as any).summary || entry.changeSummary || (entry as any).changeType || entry.changeSource || 'Policy updated';
          const tsTxt = document.createElement('span');
          tsTxt.className = 'gd-m-policy-audit-time';
          tsTxt.textContent = entry.timestamp
            ? new Date(entry.timestamp).toLocaleString([], { month: 'short', day: 'numeric' })
            : '';
          row.appendChild(mainTxt);
          row.appendChild(tsTxt);
          auditList.appendChild(row);
        });
        body.appendChild(auditList);
      } else {
        const caption = document.createElement('div');
        caption.className = 'gd-m-policy-caption';
        caption.textContent = auditRestricted
          ? `Policy audit log is private to ${firstName} under Ward Sovereignty.`
          : 'No recent policy changes recorded.';
        body.appendChild(caption);
      }
    })
    .catch(() => {
      body.innerHTML = `<div class="gd-m-policy-loading">Unable to load protection rules right now.</div>`;
    });
}

function openNotificationPromptSheet(
  onEnable: () => Promise<void> | void
): void {
  if (document.querySelector('.gd-m-notif-sheet-overlay')) return;

  const overlay = document.createElement('div');
  overlay.className = 'gd-sheet-portal gd-m-notif-sheet-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Enable push notifications');

  let sheetController: { close: (immediate?: boolean) => void } | null = null;
  const markNotifDismissed = () => {
    try {
      window.localStorage?.setItem(NOTIF_DISMISS_KEY, '1');
    } catch {
      // Ignore storage errors
    }
  };
  const dismiss = (remember: boolean) => {
    if (remember) markNotifDismissed();
    sheetController?.close(false);
  };

  const backdrop = document.createElement('div');
  backdrop.className = 'gd-sheet-backdrop';

  const sheet = document.createElement('div');
  sheet.className = 'gd-mobile-action-sheet gd-m-audit-sheet';

  const handle = document.createElement('div');
  handle.className = 'gd-sheet-drag-handle';
  handle.setAttribute('aria-hidden', 'true');

  const topRow = document.createElement('div');
  topRow.className = 'gd-m-audit-top';

  const bellWrap = document.createElement('div');
  bellWrap.className = 'gd-m-audit-verdict';
  bellWrap.innerHTML = `
    <span class="gd-m-notif-icon" aria-hidden="true">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>
    </span>
    <div class="gd-m-audit-verdict-copy">
      <div class="gd-m-audit-verdict-title" style="color:#141B11;">Enable Alerts</div>
      <div class="gd-m-audit-verdict-time">Real-time lock-screen approvals</div>
    </div>
  `;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gd-sheet-btn-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification prompt');
  closeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
  closeBtn.addEventListener('click', () => dismiss(true));

  topRow.appendChild(bellWrap);
  topRow.appendChild(closeBtn);

  const copyBlock = document.createElement('div');
  copyBlock.className = 'gd-m-audit-action';
  copyBlock.style.borderBottom = 'none';
  copyBlock.innerHTML = `
    <p class="gd-m-audit-reason" style="margin:0;color:#2B3823;font-size:14.5px;line-height:1.5;">
      Get notified immediately when a protected ward requests approval, so you can review and decide right from your phone.
    </p>
  `;

  const actions = document.createElement('div');
  actions.className = 'gd-sheet-actions';

  const enableBtn = document.createElement('button');
  enableBtn.type = 'button';
  enableBtn.className = 'gd-btn-approve-touch';
  enableBtn.textContent = 'Allow Notifications';
  enableBtn.addEventListener('click', async () => {
    enableBtn.disabled = true;
    enableBtn.textContent = 'Enabling…';
    try {
      await onEnable();
    } finally {
      dismiss(true);
    }
  });

  const laterBtn = document.createElement('button');
  laterBtn.type = 'button';
  laterBtn.className = 'gd-m-notif-later-btn';
  laterBtn.textContent = 'Not Now';
  laterBtn.addEventListener('click', () => dismiss(true));

  actions.appendChild(enableBtn);
  actions.appendChild(laterBtn);

  sheet.appendChild(handle);
  sheet.appendChild(topRow);
  sheet.appendChild(copyBlock);
  sheet.appendChild(actions);

  overlay.appendChild(backdrop);
  overlay.appendChild(sheet);
  sheetController = setupInteractiveBottomSheet({
    overlay,
    backdrop,
    sheet,
    onStartClose: () => markNotifDismissed(),
  });
  document.body.appendChild(overlay);
}

export function renderMobileCompanion(props: MobileCompanionProps): HTMLElement {
  closeActivePairingKeyboard();
  const now = new Date();
  const scenery = getRealTimeScenery(now);
  const shell = document.createElement('div');
  shell.className = `gd-m-shell phase-${scenery.phase}`;
  const ambient = createAmbientBackdrop(scenery.phase);
  const tabPanOrder: Record<MobileTab, number> = { history: 0, wards: 1, settings: 2, queue: 3 };
  if (ambient.style && typeof ambient.style.setProperty === 'function') {
    ambient.style.setProperty('--gd-pan-idx', String(tabPanOrder[props.activeTab] ?? 3));
  }
  shell.appendChild(ambient);

  const {
    activeTab,
    profile,
    pendingRequests,
    historyRequests,
    connectedWards,
    activeWardFilter,
  } = props;

  const filterByWard = (reqs: readonly ApprovalRequest[]): ApprovalRequest[] => {
    if (!activeWardFilter || activeWardFilter === 'ALL') return [...reqs];
    return reqs.filter((r) => (r.requesterId || '').toLowerCase() === activeWardFilter.toLowerCase());
  };

  const filteredPending = filterByWard(pendingRequests).sort(
    (a, b) => getRiskPriority(b.riskLevel) - getRiskPriority(a.riskLevel)
  );
  const filteredHistory = filterByWard(historyRequests);

  // =========================================================================
  // 1. UNIFIED TOP BAR: Avatar + Scrollable Ward Filter Pills
  // =========================================================================
  const topBar = document.createElement('header');
  topBar.className = 'gd-m-topbar';

  const avatarBtn = document.createElement('button');
  avatarBtn.type = 'button';
  avatarBtn.className = 'gd-m-avatar-btn';
  const openAuthOrSettings = () => {
    if (props.onOpenAuth) {
      props.onOpenAuth();
    } else {
      props.onSelectTab('settings');
    }
  };
  if (profile?.isAuthenticated) {
    avatarBtn.setAttribute('aria-label', 'Open account');
    const avatarPhoto = profile.avatarUrl || profile.imageUrl;
    if (avatarPhoto) {
      const img = document.createElement('img');
      img.className = 'gd-m-avatar-img';
      img.src = avatarPhoto;
      img.alt = profile.fullName || 'Account avatar';
      avatarBtn.appendChild(img);
    } else {
      avatarBtn.textContent = getInitials(profile.fullName || profile.email || profile.actorId || 'TC');
    }
    avatarBtn.addEventListener('click', openAuthOrSettings);
  } else {
    avatarBtn.classList.add('gd-m-signin-pill');
    avatarBtn.setAttribute('aria-label', 'Sign in to Guardrail');
    avatarBtn.setAttribute('title', 'Sign in');
    avatarBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg><span>Sign in</span>`;
    avatarBtn.addEventListener('click', openAuthOrSettings);
  }
  topBar.appendChild(avatarBtn);

  const topRoller = document.createElement('div');
  topRoller.className = 'gd-m-top-roller';

  const showWardFilter = activeTab === 'queue' || activeTab === 'history';
  if (showWardFilter) {
    const pillStrip = document.createElement('div');
    pillStrip.className = 'gd-m-ward-pills';
    pillStrip.setAttribute('role', 'tablist');
    pillStrip.setAttribute('aria-label', 'Filter by protected ward');

    const sourceForCounts = activeTab === 'history' ? historyRequests : pendingRequests;
    const makePill = (id: string, label: string, count: number) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      const isActive = (activeWardFilter || 'ALL') === id;
      pill.className = `gd-m-pill ${isActive ? 'active' : ''}`;
      if (pill.dataset) pill.dataset.wardId = id;
      pill.setAttribute('role', 'tab');
      pill.setAttribute('aria-selected', isActive ? 'true' : 'false');

      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      pill.appendChild(textSpan);

      if (count > 0) {
        const cnt = document.createElement('span');
        cnt.className = 'gd-m-pill-count';
        cnt.textContent = String(count);
        pill.appendChild(cnt);
      }

      pill.addEventListener('click', () => props.onSelectWardFilter(id));
      return pill;
    };

    pillStrip.appendChild(makePill('ALL', 'All', sourceForCounts.length));
    connectedWards.forEach((w) => {
      const wCount = sourceForCounts.filter(
        (r) => (r.requesterId || '').toLowerCase() === w.id.toLowerCase()
      ).length;
      const firstName = formatWardDisplayName(w.name, w.id).split(' ')[0];
      pillStrip.appendChild(makePill(w.id, firstName, wCount));
    });

    topRoller.appendChild(pillStrip);
    const syncWardGlider = attachSlidingGlider(
      pillStrip,
      'gd-m-pill-glider',
      () => pillStrip.querySelector<HTMLElement>('.gd-m-pill.active'),
      'm-ward-pills',
      { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
    );
    (pillStrip as any).__syncGlider = syncWardGlider;
  } else {
    const topGreeting = document.createElement('div');
    topGreeting.className = `gd-m-top-greeting-pill phase-${scenery.phase} ${scenery.isDarkScene ? 'is-dark' : 'is-light'}`;
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const topArt = document.createElement('div');
    topArt.className = 'gd-m-top-greeting-art gd-m-scenery-art';
    topArt.setAttribute('aria-hidden', 'true');
    topArt.innerHTML = scenery.svg;

    const topScrim = document.createElement('div');
    topScrim.className = 'gd-m-top-greeting-scrim';
    topScrim.setAttribute('aria-hidden', 'true');

    const topText = document.createElement('div');
    topText.className = 'gd-m-top-greeting-text';

    const dotEl = document.createElement('span');
    dotEl.className = 'gd-px-clock-dot';
    dotEl.setAttribute('aria-hidden', 'true');

    const labelEl = document.createElement('span');
    labelEl.className = 'gd-m-top-greeting-label';
    labelEl.textContent = scenery.greeting;

    const sepEl = document.createElement('span');
    sepEl.className = 'gd-m-top-greeting-dot';
    sepEl.setAttribute('aria-hidden', 'true');
    sepEl.textContent = '·';

    const timeEl = document.createElement('span');
    timeEl.className = 'gd-m-top-greeting-time';
    timeEl.textContent = timeStr;

    topText.appendChild(dotEl);
    topText.appendChild(labelEl);
    topText.appendChild(sepEl);
    topText.appendChild(timeEl);

    topGreeting.appendChild(topArt);
    topGreeting.appendChild(topScrim);
    topGreeting.appendChild(topText);
    topRoller.appendChild(topGreeting);
  }
  topBar.appendChild(topRoller);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = `gd-m-refresh-btn ${props.isRefreshing ? 'spinning' : ''}`;
  refreshBtn.setAttribute('aria-label', 'Refresh approvals');
  refreshBtn.innerHTML = `
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="23 4 23 10 17 10"></polyline>
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
    </svg>
  `;
  refreshBtn.addEventListener('click', () => props.onRefresh());
  topBar.appendChild(refreshBtn);

  shell.appendChild(topBar);

  // =========================================================================
  // 2. SCROLLABLE MAIN CONTENT
  // =========================================================================
  const main = document.createElement('main');
  main.className = 'gd-m-main';

  // Pull-to-refresh indicator & gesture
  const ptrIndicator = document.createElement('div');
  ptrIndicator.className = 'gd-m-ptr-indicator';
  ptrIndicator.setAttribute('aria-hidden', 'true');
  ptrIndicator.innerHTML = `
    <span class="gd-m-ptr-arrow">↓</span>
    <span class="gd-m-ptr-label">Pull to refresh</span>
  `;
  main.appendChild(ptrIndicator);

  const ptrArrow = ptrIndicator.querySelector('.gd-m-ptr-arrow') as HTMLElement | null;
  const ptrLabel = ptrIndicator.querySelector('.gd-m-ptr-label') as HTMLElement | null;

  let ptrArmed = false;
  let ptrStartY = 0;
  let ptrPullDist = 0;
  const PTR_THRESHOLD = 52;

  const resetPtr = () => {
    ptrArmed = false;
    ptrPullDist = 0;
    ptrIndicator.classList.remove('is-pulling', 'is-ready', 'is-refreshing');
    ptrIndicator.style.height = '0px';
    ptrIndicator.style.opacity = '0';
    if (ptrArrow) ptrArrow.style.transform = '';
    if (ptrLabel) ptrLabel.textContent = 'Pull to refresh';
  };

  shell.addEventListener('touchstart', (e: TouchEvent) => {
    const scrollTop =
      (typeof window !== 'undefined' ? window.scrollY : 0) ||
      (typeof document !== 'undefined' ? document.documentElement?.scrollTop || 0 : 0) ||
      main.scrollTop ||
      0;
    const modalOpen = typeof document !== 'undefined' && Boolean(document.querySelector('.gd-sheet-portal'));
    if (scrollTop <= 2 && !modalOpen && e.touches && e.touches.length === 1) {
      ptrArmed = true;
      ptrStartY = e.touches[0].clientY;
      ptrPullDist = 0;
    } else {
      ptrArmed = false;
    }
  }, { passive: true });

  shell.addEventListener('touchmove', (e: TouchEvent) => {
    if (!ptrArmed || !e.touches || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - ptrStartY;
    if (dy <= 0) {
      resetPtr();
      return;
    }
    ptrPullDist = Math.min(84, Math.round(dy * 0.45));
    if (ptrPullDist > 8 && e.cancelable) {
      e.preventDefault();
    }
    const isReady = ptrPullDist >= PTR_THRESHOLD;
    ptrIndicator.classList.add('is-pulling');
    if (isReady) {
      ptrIndicator.classList.add('is-ready');
    } else {
      ptrIndicator.classList.remove('is-ready');
    }
    ptrIndicator.style.height = `${ptrPullDist}px`;
    ptrIndicator.style.opacity = String(Math.min(1, ptrPullDist / 42));
    if (ptrArrow) {
      ptrArrow.style.transform = isReady ? 'rotate(180deg)' : `rotate(${Math.min(160, ptrPullDist * 2)}deg)`;
    }
    if (ptrLabel) {
      ptrLabel.textContent = isReady ? 'Release to refresh' : 'Pull to refresh';
    }
  }, { passive: false });

  const finishPtr = () => {
    if (!ptrArmed) return;
    const shouldRefresh = ptrPullDist >= PTR_THRESHOLD;
    ptrArmed = false;
    if (shouldRefresh) {
      ptrIndicator.classList.remove('is-pulling', 'is-ready');
      ptrIndicator.classList.add('is-refreshing');
      ptrIndicator.style.height = '44px';
      ptrIndicator.style.opacity = '1';
      if (ptrLabel) ptrLabel.textContent = 'Refreshing…';
      props.onRefresh();
      setTimeout(() => {
        resetPtr();
      }, 650);
    } else {
      resetPtr();
    }
  };
  shell.addEventListener('touchend', finishPtr, { passive: true });
  shell.addEventListener('touchcancel', resetPtr, { passive: true });

  // Subtle tonal Offline / Connectivity Banner
  const isBrowserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (isBrowserOffline || props.isBackendUnavailable) {
    const offlineBanner = document.createElement('div');
    offlineBanner.className = 'gd-m-offline-banner';
    offlineBanner.setAttribute('role', 'status');
    offlineBanner.setAttribute('aria-live', 'polite');
    offlineBanner.innerHTML = `
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="1" y1="1" x2="23" y2="23"></line>
        <path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"></path>
        <path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"></path>
        <path d="M10.71 5.05A16 16 0 0 1 22.58 9"></path>
        <path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"></path>
        <path d="M8.53 16.11a6 6 0 0 1 6.95 0"></path>
        <line x1="12" y1="20" x2="12.01" y2="20"></line>
      </svg>
      <span>${
        isBrowserOffline
          ? "You're offline · Decisions require internet connection"
          : 'Connection interrupted · Reconnecting to Guardrail…'
      }</span>
    `;
    main.appendChild(offlineBanner);
  }

  if (activeTab === 'queue') {
    // Pixelated Real-Time Scenery Greeting
    const greetingBlock = document.createElement('section');
    greetingBlock.className = `gd-m-greeting gd-m-scenery phase-${scenery.phase} ${scenery.isDarkScene ? 'is-dark' : 'is-light'}`;

    const sceneCanvas = document.createElement('div');
    sceneCanvas.className = 'gd-m-scenery-art';
    sceneCanvas.innerHTML = scenery.svg;
    greetingBlock.appendChild(sceneCanvas);

    const sceneScrim = document.createElement('div');
    sceneScrim.className = 'gd-m-scenery-scrim';
    sceneScrim.setAttribute('aria-hidden', 'true');
    greetingBlock.appendChild(sceneScrim);

    const sceneContent = document.createElement('div');
    sceneContent.className = 'gd-m-scenery-content';

    const clockLine = document.createElement('div');
    clockLine.className = 'gd-m-scenery-time gd-px-time-badge';
    const clockDot = document.createElement('span');
    clockDot.className = 'gd-px-clock-dot';
    clockDot.setAttribute('aria-hidden', 'true');
    const clockText = document.createElement('span');
    setAnimatedHeading(clockText, now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    clockLine.appendChild(clockDot);
    clockLine.appendChild(clockText);

    const greetTitle = document.createElement('h1');
    greetTitle.className = 'gd-m-greet-title';
    setAnimatedHeading(greetTitle, scenery.greeting);

    const greetSub = document.createElement('p');
    greetSub.className = 'gd-m-greet-sub';
    let subText = '';
    if (props.isBackendUnavailable && pendingRequests.length === 0) {
      subText = 'Connection paused — tap refresh';
    } else if (filteredPending.length === 0) {
      subText = `All ${connectedWards.length || 1} protected wards clear`;
    } else {
      subText = `${filteredPending.length} ${filteredPending.length === 1 ? 'request' : 'requests'} awaiting decision`;
    }
    setAnimatedHeading(greetSub, subText);

    sceneContent.appendChild(clockLine);
    sceneContent.appendChild(greetTitle);
    sceneContent.appendChild(greetSub);
    greetingBlock.appendChild(sceneContent);
    main.appendChild(greetingBlock);

    if (filteredPending.length === 0) {
      const clearCard = document.createElement('div');
      clearCard.className = 'gd-m-empty-card';
      clearCard.innerHTML = `
        <div class="gd-m-empty-mark" aria-hidden="true">✓</div>
        <h2 class="gd-m-empty-title">You're all caught up</h2>
        <p class="gd-m-empty-desc">No pending actions require your approval right now.</p>
      `;
      main.appendChild(clearCard);
    } else {
      // Spotlight Hero Card (Highest-risk / most urgent request)
      const heroReq = filteredPending[0];
      const heroWard = connectedWards.find(
        (w) => w.id.toLowerCase() === (heroReq.requesterId || '').toLowerCase()
      );
      const heroWardName = formatWardDisplayName(heroWard?.name, heroReq.requesterId);
      const heroHost = resolveSafeHostname(heroReq);
      const heroRisk = (heroReq.riskLevel || RiskLevel.HIGH).toUpperCase();
      const heroRiskClass = heroRisk.toLowerCase();

      const heroSectionLabel = document.createElement('div');
      heroSectionLabel.className = 'gd-m-section-kicker';
      heroSectionLabel.textContent = 'Needs your decision';
      main.appendChild(heroSectionLabel);

      const heroCard = document.createElement('article');
      heroCard.className = `gd-m-hero-card risk-${heroRiskClass}`;
      heroCard.setAttribute('role', 'button');
      heroCard.setAttribute('tabindex', '0');

      const heroTop = document.createElement('div');
      heroTop.className = 'gd-m-hero-top';

      const heroBadge = document.createElement('span');
      heroBadge.className = `gd-m-risk-pill ${heroRiskClass}`;
      heroBadge.textContent = heroRisk === 'CRITICAL' ? `▲ ${heroRisk}` : heroRisk;

      const heroWardSpan = document.createElement('span');
      heroWardSpan.className = 'gd-m-hero-ward';
      heroWardSpan.textContent = heroWardName;

      heroTop.appendChild(heroBadge);
      heroTop.appendChild(heroWardSpan);

      const heroTitle = document.createElement('h2');
      heroTitle.className = 'gd-m-hero-title';
      heroTitle.textContent = heroReq.actionDescription;

      const heroMeta = document.createElement('div');
      heroMeta.className = 'gd-m-hero-meta';
      const expText = heroReq.expiresAt && !isRequestExpired(heroReq)
        ? `Expires ${new Date(heroReq.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : 'Pending review';
      heroMeta.textContent = `${heroHost} · ${expText}`;

      const heroReason = document.createElement('p');
      heroReason.className = 'gd-m-hero-reason';
      heroReason.textContent =
        heroReq.riskReasons?.[0] ||
        'High-impact browser action held in Staging Mode pending your consent.';

      const heroActions = document.createElement('div');
      heroActions.className = 'gd-m-hero-actions';

      const reviewCta = document.createElement('button');
      reviewCta.type = 'button';
      reviewCta.className = 'gd-m-hero-cta';
      reviewCta.innerHTML = `<span>Review & Decide</span><span aria-hidden="true">→</span>`;
      reviewCta.addEventListener('click', (e) => {
        e?.stopPropagation?.();
        props.onOpenRequestSheet(heroReq.id);
      });

      heroActions.appendChild(reviewCta);

      heroCard.appendChild(heroTop);
      heroCard.appendChild(heroTitle);
      heroCard.appendChild(heroMeta);
      heroCard.appendChild(heroReason);
      heroCard.appendChild(heroActions);
      heroCard.addEventListener('click', () => props.onOpenRequestSheet(heroReq.id));
      main.appendChild(heroCard);

      // Remaining Queue List
      if (filteredPending.length > 1) {
        const upNextLabel = document.createElement('div');
        upNextLabel.className = 'gd-m-section-kicker';
        upNextLabel.textContent = `Up next (${filteredPending.length - 1})`;
        main.appendChild(upNextLabel);

        const list = document.createElement('div');
        list.className = 'gd-m-list';

        filteredPending.slice(1).forEach((req) => {
          const ward = connectedWards.find(
            (w) => w.id.toLowerCase() === (req.requesterId || '').toLowerCase()
          );
          const wardName = formatWardDisplayName(ward?.name, req.requesterId);
          const host = resolveSafeHostname(req);
          const risk = (req.riskLevel || RiskLevel.LOW).toUpperCase();
          const riskClass = risk.toLowerCase();

          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'gd-m-row';

          const dot = document.createElement('span');
          dot.className = `gd-m-row-dot ${riskClass}`;
          dot.setAttribute('aria-hidden', 'true');

          const info = document.createElement('div');
          info.className = 'gd-m-row-info';

          const rTitle = document.createElement('div');
          rTitle.className = 'gd-m-row-title';
          rTitle.textContent = req.actionDescription;

          const rSub = document.createElement('div');
          rSub.className = 'gd-m-row-sub';
          rSub.textContent = `${wardName} · ${host} · ${risk}`;

          info.appendChild(rTitle);
          info.appendChild(rSub);

          const chev = document.createElement('span');
          chev.className = 'gd-m-row-chev';
          chev.setAttribute('aria-hidden', 'true');
          chev.textContent = '›';

          row.appendChild(dot);
          row.appendChild(info);
          row.appendChild(chev);
          row.addEventListener('click', () => props.onOpenRequestSheet(req.id));
          list.appendChild(row);
        });

        main.appendChild(list);
      }

      const footerNote = document.createElement('div');
      footerNote.className = 'gd-m-footer-note';
      footerNote.textContent = `Separation of Duties Active · ${connectedWards.length || 1} Protected ${connectedWards.length === 1 ? 'Ward' : 'Wards'}`;
      main.appendChild(footerNote);
    }
  } else if (activeTab === 'history') {
    const headerBlock = document.createElement('section');
    headerBlock.className = 'gd-m-page-header';
    headerBlock.innerHTML = `
      <h1 class="gd-m-page-title">Decision History</h1>
      <p class="gd-m-page-sub">${filteredHistory.length} recorded ${filteredHistory.length === 1 ? 'decision' : 'decisions'}</p>
    `;
    main.appendChild(headerBlock);

    if (filteredHistory.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'gd-m-empty-card';
      empty.innerHTML = `
        <h2 class="gd-m-empty-title">No prior decisions</h2>
        <p class="gd-m-empty-desc">Approved and rejected requests will appear here.</p>
      `;
      main.appendChild(empty);
    } else {
      const controls = document.createElement('div');
      controls.className = 'gd-m-history-controls';

      const searchWrap = document.createElement('div');
      searchWrap.className = 'gd-m-history-search-wrap';
      searchWrap.innerHTML = `<svg class="gd-m-history-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;

      const searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.className = 'gd-m-history-search';
      searchInput.placeholder = 'Search action, site, or note…';
      searchInput.setAttribute('aria-label', 'Search decision history');
      searchInput.value = mobileHistorySearchQuery;
      searchWrap.appendChild(searchInput);

      const segWrap = document.createElement('div');
      segWrap.className = 'gd-m-history-seg';
      segWrap.setAttribute('role', 'tablist');
      segWrap.setAttribute('aria-label', 'Filter history by decision');

      const resultsContainer = document.createElement('div');
      resultsContainer.className = 'gd-m-history-results';

      const renderHistoryResults = () => {
        resultsContainer.innerHTML = '';
        const q = mobileHistorySearchQuery.trim().toLowerCase();
        const visibleHistory = filteredHistory.filter((req) => {
          const st = (req.status || ApprovalStatus.APPROVED).toUpperCase();
          if (mobileHistoryStatusFilter !== 'ALL' && st !== mobileHistoryStatusFilter) {
            return false;
          }
          if (!q) return true;
          const ward = connectedWards.find(
            (w) => w.id.toLowerCase() === (req.requesterId || '').toLowerCase()
          );
          const wardName = formatWardDisplayName(ward?.name, req.requesterId).toLowerCase();
          const host = resolveSafeHostname(req).toLowerCase();
          const note = (req.decision?.decisionReason || req.cancellationReason || '').toLowerCase();
          const desc = (req.actionDescription || '').toLowerCase();
          const cat = (req.category || '').toLowerCase();
          return (
            desc.includes(q) ||
            host.includes(q) ||
            wardName.includes(q) ||
            note.includes(q) ||
            cat.includes(q)
          );
        });

        const historyKicker = document.createElement('div');
        historyKicker.className = 'gd-m-section-kicker';
        historyKicker.textContent = `Recorded decisions (${visibleHistory.length})`;
        resultsContainer.appendChild(historyKicker);

        if (visibleHistory.length === 0) {
          const noMatch = document.createElement('div');
          noMatch.className = 'gd-m-empty-card';
          noMatch.innerHTML = `
            <h2 class="gd-m-empty-title">No matching decisions</h2>
            <p class="gd-m-empty-desc">Try a different search term or status filter.</p>
          `;
          const clearBtn = document.createElement('button');
          clearBtn.type = 'button';
          clearBtn.className = 'gd-m-notif-later-btn';
          clearBtn.style.marginTop = '12px';
          clearBtn.textContent = 'Clear Filters';
          clearBtn.addEventListener('click', () => {
            mobileHistoryStatusFilter = 'ALL';
            mobileHistorySearchQuery = '';
            searchInput.value = '';
            segButtons.forEach((b, idx) => {
              const active = statusOptions[idx].id === 'ALL';
              if (active) b.classList.add('active');
              else b.classList.remove('active');
              b.setAttribute('aria-selected', active ? 'true' : 'false');
            });
            syncHistoryGlider(true, true);
            if ((activeWardFilter || 'ALL') !== 'ALL') {
              props.onSelectWardFilter('ALL');
            } else {
              renderHistoryResults();
            }
          });
          noMatch.appendChild(clearBtn);
          resultsContainer.appendChild(noMatch);
          return;
        }

        const list = document.createElement('div');
        list.className = 'gd-m-list';
        visibleHistory.slice(0, 30).forEach((req) => {
          const ward = connectedWards.find(
            (w) => w.id.toLowerCase() === (req.requesterId || '').toLowerCase()
          );
          const wardName = formatWardDisplayName(ward?.name, req.requesterId);
          const host = resolveSafeHostname(req);
          const status = req.status || ApprovalStatus.APPROVED;
          const statusClass = status.toLowerCase();

          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'gd-m-row gd-m-history-row';

          const mark = document.createElement('span');
          mark.className = `gd-m-history-mark ${statusClass}`;
          mark.textContent = status === ApprovalStatus.APPROVED ? '✓' : status === ApprovalStatus.REJECTED ? '✕' : '•';

          const info = document.createElement('div');
          info.className = 'gd-m-row-info';

          const rTitle = document.createElement('div');
          rTitle.className = 'gd-m-row-title';
          rTitle.textContent = req.actionDescription;

          const rSub = document.createElement('div');
          rSub.className = 'gd-m-row-sub';
          const rawDate = req.resolvedAt || req.createdAt;
          const ts = rawDate
            ? new Date(rawDate).toLocaleString([], {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              })
            : formatTimestamp(rawDate);
          rSub.textContent = `${wardName.split(' ')[0]} · ${host} · ${ts}`;

          info.appendChild(rTitle);
          info.appendChild(rSub);

          const statusTag = document.createElement('span');
          statusTag.className = `gd-m-history-status ${statusClass}`;
          statusTag.textContent = status;

          row.appendChild(mark);
          row.appendChild(info);
          row.appendChild(statusTag);
          const fullTs = formatTimestamp(rawDate);
          row.addEventListener('click', () =>
            openHistoryDetailSheet(req, wardName, host, status, fullTs)
          );
          list.appendChild(row);
        });
        resultsContainer.appendChild(list);
      };

      const statusOptions: Array<{ id: 'ALL' | 'APPROVED' | 'REJECTED'; label: string }> = [
        { id: 'ALL', label: 'All' },
        { id: 'APPROVED', label: 'Approved' },
        { id: 'REJECTED', label: 'Rejected' },
      ];
      const segButtons: HTMLButtonElement[] = [];
      const syncHistoryGlider = attachSlidingGlider(
        segWrap,
        'gd-m-history-seg-glider',
        () => segButtons.find((b) => b.classList.contains('active')) || segButtons[0] || null,
        'm-history-seg'
      );
      statusOptions.forEach((opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isActive = mobileHistoryStatusFilter === opt.id;
        btn.className = `gd-m-history-seg-btn ${isActive ? 'active' : ''}`;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        btn.textContent = opt.label;
        btn.addEventListener('click', () => {
          mobileHistoryStatusFilter = opt.id;
          segButtons.forEach((b, idx) => {
            const active = statusOptions[idx].id === mobileHistoryStatusFilter;
            if (active) {
              b.classList.add('active');
            } else {
              b.classList.remove('active');
            }
            b.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          syncHistoryGlider(true, true);
          renderHistoryResults();
        });
        segButtons.push(btn);
        segWrap.appendChild(btn);
      });

      searchInput.addEventListener('input', () => {
        mobileHistorySearchQuery = searchInput.value;
        renderHistoryResults();
      });

      controls.appendChild(searchWrap);
      controls.appendChild(segWrap);
      main.appendChild(controls);
      renderHistoryResults();
      main.appendChild(resultsContainer);

      const footerNote = document.createElement('div');
      footerNote.className = 'gd-m-footer-note';
      footerNote.textContent = 'Audit Log · Immutable Decision Record';
      main.appendChild(footerNote);
    }
  } else if (activeTab === 'wards') {
    const headerBlock = document.createElement('section');
    headerBlock.className = 'gd-m-greeting gd-m-page-header';
    headerBlock.innerHTML = `
      <h1 class="gd-m-page-title">Protected Wards</h1>
      <p class="gd-m-page-sub">${connectedWards.length} connected ${connectedWards.length === 1 ? 'person' : 'people'} under your oversight</p>
    `;
    main.appendChild(headerBlock);

    const wardsKicker = document.createElement('div');
    wardsKicker.className = 'gd-m-section-kicker';
    wardsKicker.textContent = `Connected wards (${connectedWards.length})`;
    main.appendChild(wardsKicker);

    const list = document.createElement('div');
    list.className = 'gd-m-list';
    connectedWards.forEach((ward) => {
      const pCount = pendingRequests.filter(
        (r) => (r.requesterId || '').toLowerCase() === ward.id.toLowerCase()
      ).length;

      const row = document.createElement('div');
      row.className = 'gd-m-row';
      row.setAttribute('role', 'button');
      row.tabIndex = 0;

      const avatar = document.createElement('span');
      avatar.className = 'gd-m-ward-avatar';
      avatar.textContent = getInitials(ward.name);

      const info = document.createElement('div');
      info.className = 'gd-m-row-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'gd-m-row-title';
      nameEl.textContent = formatWardDisplayName(ward.name, ward.id);

      const subEl = document.createElement('div');
      subEl.className = 'gd-m-row-sub';
      subEl.textContent = ward.email || ward.id;

      info.appendChild(nameEl);
      info.appendChild(subEl);

      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'gd-m-ward-actions';

      if (pCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'gd-m-ward-count urgent';
        badge.textContent = `${pCount} pending`;
        actionsWrap.appendChild(badge);
      }

      const disconnectBtn = document.createElement('button');
      disconnectBtn.type = 'button';
      disconnectBtn.className = 'gd-m-ward-disconnect-btn';
      disconnectBtn.textContent = 'Disconnect';
      disconnectBtn.setAttribute('aria-label', `Disconnect ${formatWardDisplayName(ward.name, ward.id)}`);
      disconnectBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showDisconnectWardModal({
          wardId: ward.id,
          wardName: formatWardDisplayName(ward.name, ward.id),
          wardEmail: ward.email,
          onDisconnect: async (id) => {
            await props.onDisconnectWard?.(id ?? ward.id);
          },
        });
      });
      actionsWrap.appendChild(disconnectBtn);

      row.appendChild(avatar);
      row.appendChild(info);
      row.appendChild(actionsWrap);
      row.addEventListener('click', () => {
        if (props.onLoadWardPolicy) {
          openWardPolicySheet(ward, pCount, props.onLoadWardPolicy, () => {
            props.onSelectWardFilter(ward.id);
            props.onSelectTab('queue');
          });
        } else {
          props.onSelectWardFilter(ward.id);
          props.onSelectTab('queue');
        }
      });
      list.appendChild(row);
    });
    main.appendChild(list);

    if (props.onConnectWard) {
      const pairBox = document.createElement('form');
      pairBox.className = 'gd-m-pair-box';

      const pairHeader = document.createElement('div');
      pairHeader.className = 'gd-m-pair-header';

      const pairLabel = document.createElement('label');
      pairLabel.className = 'gd-m-section-kicker';
      pairLabel.setAttribute('for', 'gd-m-pair-input');
      pairLabel.textContent = 'Pair another ward';

      const scanQrBtn = document.createElement('button');
      scanQrBtn.type = 'button';
      scanQrBtn.className = 'gd-m-scan-qr-btn';
      scanQrBtn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1"/>
          <rect x="14" y="3" width="7" height="7" rx="1"/>
          <rect x="3" y="14" width="7" height="7" rx="1"/>
          <path d="M14 14h3v3h-3zM20 14v3h-3M14 20h6"/>
        </svg>
        <span>Scan QR</span>
      `;

      pairHeader.appendChild(pairLabel);
      pairHeader.appendChild(scanQrBtn);

      const pairRow = document.createElement('div');
      pairRow.className = 'gd-m-pair-row';

      const input = document.createElement('input');
      input.id = 'gd-m-pair-input';
      input.className = 'gd-m-pair-input';
      input.type = 'text';
      input.setAttribute('inputmode', 'none');
      input.setAttribute('placeholder', '4829-1735');
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('autocapitalize', 'characters');
      input.setAttribute('spellcheck', 'false');
      input.value = '';

      const submitBtn = document.createElement('button');
      submitBtn.type = 'submit';
      submitBtn.className = 'gd-m-pair-btn';
      submitBtn.textContent = 'Connect';

      const msgEl = document.createElement('div');
      msgEl.className = 'gd-m-pair-msg';
      msgEl.setAttribute('aria-live', 'polite');

      pairRow.appendChild(input);
      pairRow.appendChild(submitBtn);
      pairBox.appendChild(pairHeader);
      pairBox.appendChild(pairRow);
      pairBox.appendChild(msgEl);

      const pairingKeyboard = attachPairingCodeKeyboard({
        input,
        pairBox,
        form: pairBox,
        msgEl,
      });

      const connectWithPopup = (codeToPair: string) => {
        msgEl.textContent = '';
        pairingKeyboard.close();
        showConnectWardModal({
          code: codeToPair,
          onConnect: async (codeToConnect) => {
            const res = await props.onConnectWard!(codeToConnect);
            return {
              success: res.success,
              wardId: res.wardId,
              wardName: res.wardName,
              wardEmail: res.wardEmail,
              error: res.error || (!res.success ? res.message : undefined),
            };
          },
          onSuccess: () => {
            pairingKeyboard.reset();
            msgEl.textContent = '';
          },
        });
      };

      scanQrBtn.addEventListener('click', () => {
        pairingKeyboard.close();
        openQrScannerModal((scannedCode) => {
          connectWithPopup(scannedCode);
        });
      });

      pairBox.addEventListener('submit', async (e) => {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        const rawCode = (input.value || '').trim().toUpperCase();
        if (!rawCode) return;
        const normalizedCode = /^\d{8}$/.test(rawCode)
          ? `${rawCode.slice(0, 4)}-${rawCode.slice(4, 8)}`
          : rawCode;
        if (normalizedCode.startsWith('GR-INV-') && normalizedCode.length < 16) {
          const hint = 'Enter all 8 characters (GR-INV-XXXX-YYYY).';
          msgEl.textContent = hint;
          pairingKeyboard.setStatus(hint, 'error');
          return;
        }
        if (/^[\d-]+$/.test(normalizedCode) && !/^\d{4}-\d{4}$/.test(normalizedCode)) {
          const hint = 'Enter all 8 digits (4829-1735).';
          msgEl.textContent = hint;
          pairingKeyboard.setStatus(hint, 'error');
          return;
        }
        connectWithPopup(normalizedCode);
      });
      main.appendChild(pairBox);
    }
  } else {
    // Settings Tab
    const headerBlock = document.createElement('section');
    headerBlock.className = 'gd-m-page-header';
    headerBlock.innerHTML = `
      <h1 class="gd-m-page-title">Settings</h1>
      <p class="gd-m-page-sub">Reviewer account & mobile companion</p>
    `;
    main.appendChild(headerBlock);

    const settingsKicker = document.createElement('div');
    settingsKicker.className = 'gd-m-section-kicker';
    settingsKicker.textContent = 'Account & safety';
    main.appendChild(settingsKicker);

    const rawActorId = profile?.actorId || 'Guest';
    const displayActorId =
      rawActorId.length > 22
        ? `${rawActorId.slice(0, 12)}…${rawActorId.slice(-5)}`
        : rawActorId;

    const card = document.createElement('div');
    card.className = 'gd-m-settings-list';
    const pushSupported = props.pushStatus?.isSupported ?? (typeof Notification !== 'undefined');
    const pushPerm = props.pushStatus?.permission ?? (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported');
    const isSubscribed = Boolean(props.pushStatus?.isSubscribed);
    const pushBadgeText = !pushSupported
      ? 'Unsupported'
      : isSubscribed
        ? 'Active'
        : pushPerm === 'denied'
          ? 'Blocked'
          : 'Off';
    const pushBadgeClass = isSubscribed ? 'approved' : pushPerm === 'denied' ? 'rejected' : '';

    card.innerHTML = `
      <div class="gd-m-setting-item">
        <span class="gd-m-setting-label">Reviewer ID</span>
        <span class="gd-m-setting-pill" title="${rawActorId}">${displayActorId}</span>
      </div>
      <div class="gd-m-setting-item">
        <span class="gd-m-setting-label">Protected Wards</span>
        <span class="gd-m-setting-pill">${connectedWards.length} Connected</span>
      </div>
      <div class="gd-m-setting-item">
        <span class="gd-m-setting-label">Execution Model</span>
        <span class="gd-m-setting-pill">Decoupled Consent-Only</span>
      </div>
      <div class="gd-m-setting-item">
        <span class="gd-m-setting-label">Push Alerts</span>
        <span class="gd-m-history-status ${pushBadgeClass}">${pushBadgeText}</span>
      </div>
    `;
    main.appendChild(card);

    if (pushSupported && props.onSubscribePush && pushPerm !== 'denied') {
      const pushActions = document.createElement('div');
      pushActions.className = 'gd-m-push-actions';
      if (!isSubscribed) {
        const subBtn = document.createElement('button');
        subBtn.type = 'button';
        subBtn.className = 'gd-m-hero-cta';
        subBtn.disabled = Boolean(props.isSubscribingPush);
        subBtn.textContent = props.isSubscribingPush ? 'Enabling Alerts…' : 'Allow Push Notifications';
        subBtn.addEventListener('click', () => void props.onSubscribePush?.());
        pushActions.appendChild(subBtn);
      } else {
        if (props.onSendTestPush) {
          const testBtn = document.createElement('button');
          testBtn.type = 'button';
          testBtn.className = 'gd-m-notif-later-btn';
          testBtn.textContent = 'Send Test Notification';
          testBtn.addEventListener('click', () => void props.onSendTestPush?.());
          pushActions.appendChild(testBtn);
        }
        if (props.onUnsubscribePush) {
          const unsubBtn = document.createElement('button');
          unsubBtn.type = 'button';
          unsubBtn.className = 'gd-m-notif-later-btn';
          unsubBtn.textContent = 'Pause Alerts';
          unsubBtn.addEventListener('click', () => void props.onUnsubscribePush?.());
          pushActions.appendChild(unsubBtn);
        }
      }
      if (props.pushActionMessage) {
        const msg = document.createElement('div');
        msg.className = 'gd-m-pair-msg';
        msg.textContent = typeof props.pushActionMessage === 'string'
          ? props.pushActionMessage
          : props.pushActionMessage.text;
        pushActions.appendChild(msg);
      }
      main.appendChild(pushActions);
    }

    if (profile?.isAuthenticated && props.onSignOut) {
      const signOutBtn = document.createElement('button');
      signOutBtn.type = 'button';
      signOutBtn.className = 'gd-m-signout-btn';
      signOutBtn.textContent = 'Sign Out';
      signOutBtn.addEventListener('click', () => props.onSignOut?.());
      main.appendChild(signOutBtn);
    } else if (props.onOpenAuth) {
      const signInBtn = document.createElement('button');
      signInBtn.type = 'button';
      signInBtn.className = 'gd-m-hero-cta';
      signInBtn.textContent = 'Sign In';
      signInBtn.addEventListener('click', () => props.onOpenAuth?.());
      main.appendChild(signInBtn);
    }

    const footerNote = document.createElement('div');
    footerNote.className = 'gd-m-footer-note';
    footerNote.textContent = 'Separation of Duties Active · Local Consent Only';
    main.appendChild(footerNote);
  }

  shell.appendChild(main);

  // =========================================================================
  // 3. FLOATING PILL BOTTOM DOCK + DETACHED CIRCULAR ACTION BUTTON
  //    (Matching reference bottom bar composition in Quiet Assurance palette)
  // =========================================================================
  const dockWrap = document.createElement('div');
  dockWrap.className = 'gd-m-dock-wrap';

  const pillDock = document.createElement('nav');
  pillDock.className = 'gd-m-pill-dock';
  pillDock.setAttribute('aria-label', 'Mobile companion navigation');

  const dockTabs: Array<{ id: MobileTab; label: string; svg: string }> = [
    {
      id: 'history',
      label: 'History',
      svg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
    },
    {
      id: 'wards',
      label: 'Wards',
      svg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    },
    {
      id: 'settings',
      label: 'Settings',
      svg: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>',
    },
  ];

  dockTabs.forEach((t) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isActive = activeTab === t.id;
    btn.className = `gd-m-dock-btn ${isActive ? 'active' : ''}`;
    if (btn.dataset) btn.dataset.tabId = t.id;
    btn.setAttribute('aria-current', isActive ? 'page' : 'false');

    const iconSpan = document.createElement('span');
    iconSpan.className = 'gd-m-dock-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = t.svg;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'gd-m-dock-label';
    labelSpan.textContent = t.label;

    btn.appendChild(iconSpan);
    btn.appendChild(labelSpan);
    btn.addEventListener('click', () => props.onSelectTab(t.id));
    pillDock.appendChild(btn);
  });

  const syncDockGlider = attachSlidingGlider(
    pillDock,
    'gd-m-dock-glider',
    () => pillDock.querySelector<HTMLElement>('.gd-m-dock-btn.active'),
    'm-dock-pill'
  );
  (pillDock as any).__syncGlider = syncDockGlider;

  const queueCircle = document.createElement('button');
  queueCircle.type = 'button';
  queueCircle.className = `gd-m-dock-circle ${activeTab === 'queue' ? 'active' : ''}`;
  queueCircle.setAttribute('aria-label', `Pending queue (${pendingRequests.length})`);
  queueCircle.setAttribute('aria-current', activeTab === 'queue' ? 'page' : 'false');
  queueCircle.innerHTML = `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>`;

  if (pendingRequests.length > 0) {
    const badge = document.createElement('span');
    badge.className = 'gd-m-dock-circle-badge';
    badge.textContent = pendingRequests.length > 99 ? '99+' : String(pendingRequests.length);
    queueCircle.appendChild(badge);
  }

  queueCircle.addEventListener('click', () => {
    props.onSelectTab('queue');
  });

  dockWrap.appendChild(pillDock);
  dockWrap.appendChild(queueCircle);
  shell.appendChild(dockWrap);

  const canPromptForPush =
    Boolean(props.profile?.isAuthenticated) &&
    Boolean(props.onSubscribePush) &&
    Boolean(props.pushStatus?.isSupported) &&
    !props.pushStatus?.isSubscribed &&
    props.pushStatus?.permission === 'default';

  if (canPromptForPush && !hasShownNotifPromptInSession) {
    let dismissed = false;
    try {
      dismissed = typeof window !== 'undefined' && window.localStorage.getItem(NOTIF_DISMISS_KEY) === '1';
    } catch {
      dismissed = false;
    }
    if (!dismissed) {
      hasShownNotifPromptInSession = true;
      const onSubscribePush = props.onSubscribePush!;
      queueMicrotask(() => {
        openNotificationPromptSheet(onSubscribePush);
      });
    }
  }

  return shell;
}
