/**
 * Guardrail Trusted-Contact Dashboard - PWA Companion & Add-to-Home-Screen Manager
 *
 * Implements:
 * 1. Automatic detection of standalone / PWA display mode (iOS standalone & Chromium display-mode).
 * 2. Deferred prompt capture for Android, Chrome, Edge, and Desktop PWAs (beforeinstallprompt).
 * 3. Human-centered iOS Safari guidance card ("Tap Share ⎋ → Add to Home Screen ⊞").
 * 4. Respectful dismissal lifecycle with 7-day cooldown in localStorage.
 * 5. Reusable Settings PWA status card so caretakers can inspect installation anytime.
 */

// @ts-expect-error -- bundled from ../extension/node_modules by esbuild
import QRCode from '../../../extension/node_modules/qrcode/lib/browser.js';
import { setAnimatedHeading } from './icons.js';

export interface PwaInstallOptions {
  force?: boolean;
  onInstalled?: () => void;
  onDismissed?: () => void;
}

const DISMISS_STORAGE_KEY = 'guardrail_pwa_dismissed_at';
const MOBILE_GATE_BYPASS_KEY = 'guardrail_mobile_web_bypass';
const DISMISS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export class PwaInstallManager {
  private static instance: PwaInstallManager | null = null;
  private deferredPrompt: any = null;
  private isListening = false;
  private installCallbacks: Set<() => void> = new Set();

  private constructor() {
    this.initListeners();
  }

  public static getInstance(): PwaInstallManager {
    if (!PwaInstallManager.instance) {
      PwaInstallManager.instance = new PwaInstallManager();
    }
    return PwaInstallManager.instance;
  }

  /**
   * Initializes browser event listeners for PWA installation.
   */
  public initListeners(): void {
    if (typeof window === 'undefined' || this.isListening) return;
    this.isListening = true;

    // Capture Chromium / Android beforeinstallprompt
    window.addEventListener('beforeinstallprompt', (e: Event) => {
      e.preventDefault();
      this.deferredPrompt = e;
      // Trigger any registered banner re-renders
      this.installCallbacks.forEach((cb) => cb());
    });

    // Capture successful app installation
    window.addEventListener('appinstalled', () => {
      this.deferredPrompt = null;
      try {
        localStorage.removeItem(DISMISS_STORAGE_KEY);
      } catch {}
      this.installCallbacks.forEach((cb) => cb());
    });
  }

  /**
   * Registers a callback triggered when install availability changes.
   */
  public onAvailabilityChange(callback: () => void): () => void {
    this.installCallbacks.add(callback);
    return () => {
      this.installCallbacks.delete(callback);
    };
  }

  /**
   * Checks whether the dashboard is currently running as an installed standalone PWA.
   */
  public isStandalone(): boolean {
    if (typeof window === 'undefined') return false;

    // Display-mode standalone media query (Android, Chrome, Edge, Desktop)
    if (typeof window.matchMedia === 'function') {
      const match = window.matchMedia('(display-mode: standalone)');
      if (match && match.matches) return true;
    }

    // iOS Safari standalone property
    if (typeof navigator !== 'undefined' && (navigator as any).standalone === true) {
      return true;
    }

    // URL source indicator (?source=pwa)
    try {
      if (window.location && window.location.search) {
        const params = new URLSearchParams(window.location.search);
        if (params.get('source') === 'pwa') return true;
      }
    } catch {}

    return false;
  }

  /**
   * Checks whether the current browser is iOS Safari where A2HS requires manual Share sheet steps.
   */
  public isIosSafari(): boolean {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const isIOS = /iPhone|iPad|iPod/.test(ua) && !(typeof window !== 'undefined' && (window as any).MSStream);
    const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    return isIOS && isSafari;
  }

  /**
   * Checks if the user dismissed the banner recently.
   */
  public isDismissed(): boolean {
    try {
      const raw = localStorage.getItem(DISMISS_STORAGE_KEY);
      if (!raw) return false;
      const timestamp = parseInt(raw, 10);
      if (isNaN(timestamp)) return false;
      return Date.now() - timestamp < DISMISS_COOLDOWN_MS;
    } catch {
      return false;
    }
  }

  /**
   * Marks the prompt as dismissed for the cooldown duration.
   */
  public dismiss(): void {
    try {
      localStorage.setItem(DISMISS_STORAGE_KEY, String(Date.now()));
    } catch {}
  }

  /**
   * Clears dismissal cooldown so prompt can be re-tested or manually triggered.
   */
  public resetDismissal(): void {
    try {
      localStorage.removeItem(DISMISS_STORAGE_KEY);
    } catch {}
  }

  /**
   * Checks whether an install prompt can be presented to the user.
   */
  public canPromptInstall(): boolean {
    if (this.isStandalone()) return false;
    return Boolean(this.deferredPrompt) || this.isIosSafari();
  }

  /**
   * Triggers the native installation flow for Chromium/Android browsers.
   */
  public async promptInstall(): Promise<'accepted' | 'dismissed' | 'unsupported'> {
    if (!this.deferredPrompt) {
      return 'unsupported';
    }

    try {
      const promptEvent = this.deferredPrompt;
      this.deferredPrompt = null;
      await promptEvent.prompt();
      const choiceResult = await promptEvent.userChoice;
      if (choiceResult && choiceResult.outcome === 'accepted') {
        return 'accepted';
      }
      return 'dismissed';
    } catch (err) {
      console.warn('[Guardrail PWA] promptInstall failed:', err);
      return 'unsupported';
    }
  }

  /**
   * Renders the Add to Home Screen guidance banner.
   */
  public renderBanner(options: PwaInstallOptions = {}): HTMLElement | null {
    if (typeof document === 'undefined') return null;

    // Do not show if already running in standalone mode (unless forced)
    if (this.isStandalone() && !options.force) {
      return null;
    }

    // Do not show if dismissed within cooldown period (unless forced)
    if (this.isDismissed() && !options.force) {
      return null;
    }

    const hasChromiumPrompt = Boolean(this.deferredPrompt);
    const isIos = this.isIosSafari();

    // If neither native prompt nor iOS Safari, return null unless forced for preview
    if (!hasChromiumPrompt && !isIos && !options.force) {
      return null;
    }

    const banner = document.createElement('aside');
    banner.className = 'gd-a2hs-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'Install Guardrail Application');

    const inner = document.createElement('div');
    inner.className = 'gd-a2hs-inner';

    // Left: Icon + Text
    const leftCol = document.createElement('div');
    leftCol.className = 'gd-a2hs-left';

    const iconBadge = document.createElement('div');
    iconBadge.className = 'gd-a2hs-icon-badge';
    iconBadge.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#FAF6ED" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
        <polyline points="9 11 12 14 22 4"/>
      </svg>
    `;

    const textGroup = document.createElement('div');
    textGroup.className = 'gd-a2hs-text-group';

    const title = document.createElement('div');
    title.className = 'gd-a2hs-title';
    title.textContent = isIos ? 'Install on iPhone / iPad' : 'Install Guardrail Companion';

    const description = document.createElement('div');
    description.className = 'gd-a2hs-desc';

    if (isIos) {
      description.innerHTML = `Tap the Share icon <span class="gd-a2hs-symbol">⎋</span> below, then tap <strong class="gd-a2hs-highlight">"Add to Home Screen ⊞"</strong> for instant alerts.`;
    } else {
      description.textContent = 'Add to your home screen for instant full-screen alert review and lock-screen alerts.';
    }

    textGroup.appendChild(title);
    textGroup.appendChild(description);
    leftCol.appendChild(iconBadge);
    leftCol.appendChild(textGroup);

    // Right: Action buttons
    const actions = document.createElement('div');
    actions.className = 'gd-a2hs-actions';

    if (!isIos) {
      const installBtn = document.createElement('button');
      installBtn.type = 'button';
      installBtn.className = 'gd-a2hs-btn-install';
      installBtn.textContent = 'Install App';
      installBtn.addEventListener('click', async () => {
        const result = await this.promptInstall();
        if (result === 'accepted') {
          banner.remove();
          options.onInstalled?.();
        } else if (result === 'dismissed') {
          this.dismiss();
          banner.remove();
          options.onDismissed?.();
        }
      });
      actions.appendChild(installBtn);
    }

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'gd-a2hs-btn-dismiss';
    dismissBtn.setAttribute('aria-label', 'Dismiss install banner');
    dismissBtn.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    `;
    dismissBtn.addEventListener('click', () => {
      this.dismiss();
      banner.style.opacity = '0';
      banner.style.transform = 'translateY(-8px)';
      setTimeout(() => banner.remove(), 200);
      options.onDismissed?.();
    });

    actions.appendChild(dismissBtn);

    inner.appendChild(leftCol);
    inner.appendChild(actions);
    banner.appendChild(inner);

    return banner;
  }

  /**
   * Renders the PWA companion status card for the Settings / Protection section.
   */
  public renderSettingsCard(): HTMLElement {
    const card = document.createElement('div');
    card.className = 'gd-card gd-settings-card gd-settings-pwa-card gd-scroll-reveal';
    card.id = 'gd-card-pwa';

    const isInstalled = this.isStandalone();
    const isIos = this.isIosSafari();

    card.innerHTML = `
      <div class="gd-settings-card-header">
        <h2 class="gd-section-title">Mobile PWA Companion App</h2>
        <span class="gd-settings-badge ${isInstalled ? 'gd-badge-ok' : 'gd-badge-muted'}">
          ${isInstalled ? 'Active Standalone' : 'Ready to Install'}
        </span>
      </div>
      <p class="gd-settings-sub">
        Caretakers evaluate and approve requests on their mobile phones when out-of-band alerts arrive.
      </p>
      <div class="gd-pwa-status-box ${isInstalled ? 'installed' : ''}">
        <div class="gd-pwa-status-icon" aria-hidden="true">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${isInstalled ? '#273121' : '#5F6656'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="5" y="2" width="14" height="20" rx="2" ry="2"></rect>
            <line x1="12" y1="18" x2="12.01" y2="18"></line>
          </svg>
        </div>
        <div class="gd-pwa-status-info">
          <div class="gd-pwa-status-headline">
            ${isInstalled ? 'Installed as Standalone App' : 'Web Application Mode'}
          </div>
          <div class="gd-pwa-status-subline">
            ${
              isInstalled
                ? 'Guardrail is running in native standalone mode with high-priority lock-screen alerts.'
                : isIos
                ? 'To install on iOS: Tap Share ⎋ in Safari, then select "Add to Home Screen ⊞".'
                : 'Install Guardrail to your home screen for full-screen review and lock-screen notification badges.'
            }
          </div>
        </div>
        ${
          !isInstalled && !isIos
            ? `<button type="button" class="gd-btn-install-pwa">Install App</button>`
            : ''
        }
      </div>
    `;

    const titleEl = card.querySelector<HTMLElement>('.gd-section-title');
    if (titleEl) {
      setAnimatedHeading(titleEl, 'Mobile PWA Companion App');
    }

    const installBtn = card.querySelector<HTMLButtonElement>('.gd-btn-install-pwa');
    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        installBtn.disabled = true;
        await this.promptInstall();
        installBtn.disabled = false;
      });
    }

    // Desktop-to-Phone Handoff: scannable QR code & copy link
    card.appendChild(
      this.createPhoneHandoffBlock(
        'Get Mobile App on Your Phone',
        "Scan with your phone's camera to open Guardrail and add it to your Home Screen for lock-screen alerts."
      )
    );

    return card;
  }

  /**
   * Renders a compact Overview card telling caretakers they can install the Phone PWA
   * to get lock-screen notifications and decide on requests directly from their phone.
   */
  public renderDesktopPhonePromoCard(): HTMLElement {
    const card = document.createElement('section');
    card.className = 'gd-card gd-overview-phone-card gd-scroll-reveal';
    card.setAttribute('aria-label', 'Install Phone PWA for Lock-Screen Notifications');

    const block = this.createPhoneHandoffBlock(
      'Get Lock-Screen Alerts on Your Phone',
      'Install the Guardrail Phone PWA to receive lock-screen notifications and approve or reject requests directly from your phone.'
    );
    card.appendChild(block);
    return card;
  }

  /**
   * Builds the shared QR code + Copy App Link handoff block used in Overview and Settings.
   */
  private createPhoneHandoffBlock(titleText: string, descriptionText: string): HTMLElement {
    const handoffUrl = this.resolveMobileAppUrl();
    const handoffEl = document.createElement('div');
    handoffEl.className = 'gd-pwa-handoff';
    handoffEl.innerHTML = `
      <div class="gd-pwa-handoff-qr" aria-label="QR code to open Guardrail on mobile">
        <div class="gd-pwa-handoff-qr-loading">QR</div>
      </div>
      <div class="gd-pwa-handoff-info">
        <div class="gd-pwa-handoff-title">${titleText}</div>
        <p class="gd-pwa-handoff-desc">${descriptionText}</p>
        <div class="gd-pwa-handoff-actions">
          <button type="button" class="gd-pwa-handoff-copy-btn">Copy App Link</button>
          <span class="gd-pwa-handoff-url">${handoffUrl}</span>
        </div>
      </div>
    `;

    const qrContainer = handoffEl.querySelector<HTMLElement>('.gd-pwa-handoff-qr');
    if (qrContainer && typeof QRCode?.toString === 'function') {
      void QRCode.toString(handoffUrl, {
        type: 'svg',
        margin: 1,
        width: 112,
        color: { dark: '#1F291A', light: '#00000000' },
      })
        .then((svg: string) => {
          qrContainer.innerHTML = svg;
        })
        .catch(() => {
          // Keep placeholder cleanly if QR rendering fails in headless/SSR
        });
    }

    const copyBtn = handoffEl.querySelector<HTMLButtonElement>('.gd-pwa-handoff-copy-btn');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(handoffUrl);
            copyBtn.textContent = 'Copied Link';
            setTimeout(() => {
              copyBtn.textContent = 'Copy App Link';
            }, 2200);
          }
        } catch {
          copyBtn.textContent = 'Copy Failed';
        }
      });
    }

    return handoffEl;
  }

  /**
   * Resolves the URL used for desktop-to-phone QR handoff.
   */
  public resolveMobileAppUrl(): string {
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      return window.location.origin;
    }
    return 'https://guardrail.app';
  }

  /**
   * Returns true when a mobile browser should present the Home Screen install-first screen
   * instead of jumping directly into the web tab portal.
   */
  public shouldShowMobileInstallGate(): boolean {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    if (this.isStandalone()) return false;
    try {
      const params = new URLSearchParams(window.location?.search || '');
      if (params.get('web') === '1') return false;
      if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(MOBILE_GATE_BYPASS_KEY) === '1') {
        return false;
      }
    } catch {
      // Ignore storage access restrictions
    }
    return true;
  }

  /**
   * Allows the user to bypass the install gate for the current mobile browser session.
   */
  public bypassMobileInstallGate(): void {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(MOBILE_GATE_BYPASS_KEY, '1');
      }
    } catch {
      // Ignore storage errors
    }
  }

  /**
   * Renders the focused mobile install-first screen shown when scanning the handoff QR
   * from a phone browser before Home Screen installation.
   */
  public renderMobileInstallGate(onContinueInBrowser: () => void): HTMLElement {
    const isIos = this.isIosSafari();
    const hasNativePrompt = Boolean(this.deferredPrompt);
    const isSecure = typeof window !== 'undefined' && (window.isSecureContext || window.location?.protocol === 'https:');

    const root = document.createElement('div');
    root.className = 'gd-m-install-gate';
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Install Guardrail Mobile App');

    root.innerHTML = `
      <div class="gd-m-install-card">
        <div class="gd-m-install-badge" aria-hidden="true">
          <svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#FAF6ED" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
            <polyline points="9 11 12 14 22 4"/>
          </svg>
        </div>
        <h1 class="gd-m-install-title">Install Guardrail App</h1>
        <p class="gd-m-install-sub">
          Add Guardrail to your Home Screen for one-tap access and real-time lock-screen approval notifications.
        </p>
        ${
          isIos
            ? `
          <div class="gd-m-install-steps">
            <div class="gd-m-install-step">
              <span class="gd-m-install-step-num">1</span>
              <span>Tap the <strong>Share ⎋</strong> button in Safari's toolbar.</span>
            </div>
            <div class="gd-m-install-step">
              <span class="gd-m-install-step-num">2</span>
              <span>Select <strong>Add to Home Screen ⊞</strong>, then open Guardrail from your Home Screen.</span>
            </div>
          </div>
        `
            : `
          <button type="button" class="gd-m-install-primary-btn">
            ${hasNativePrompt ? 'Install App to Home Screen' : 'Install App'}
          </button>
          <p class="gd-m-install-fallback" style="display: none;">
            ${
              isSecure
                ? 'Tap your browser’s <strong>⋮ menu</strong> and select <strong>Install app</strong> or <strong>Add to Home screen</strong>.'
                : 'Home Screen install requires HTTPS in production. Tap below to continue in browser for local dev testing.'
            }
          </p>
        `
        }
        <button type="button" class="gd-m-install-continue-btn">Continue in browser instead</button>
      </div>
    `;

    const primaryBtn = root.querySelector<HTMLButtonElement>('.gd-m-install-primary-btn');
    const fallbackNote = root.querySelector<HTMLElement>('.gd-m-install-fallback');
    if (primaryBtn) {
      primaryBtn.addEventListener('click', async () => {
        primaryBtn.disabled = true;
        const result = await this.promptInstall();
        primaryBtn.disabled = false;
        if (result === 'accepted') {
          this.bypassMobileInstallGate();
          onContinueInBrowser();
        } else if (fallbackNote) {
          fallbackNote.style.display = 'block';
        }
      });
    }

    const continueBtn = root.querySelector<HTMLButtonElement>('.gd-m-install-continue-btn');
    if (continueBtn) {
      continueBtn.addEventListener('click', () => {
        this.bypassMobileInstallGate();
        onContinueInBrowser();
      });
    }

    return root;
  }
}
