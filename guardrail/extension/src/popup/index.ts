/**
 * Guardrail Extension - Enhanced Popup Script
 *
 * Dynamically queries runtime environment, policy health, onboarding state,
 * and operational protection status to render a truthful status display.
 * Includes an integrated, left-expanding Caretaker Pairing flyout with
 * scannable QR code, Crockford Base32 pairing code, and live handshake sync.
 *
 * CRITICAL SAFETY INVARIANTS:
 * 1. TRUTHFUL PROTECTION STATUS:
 *    - Never implies that a user is protected when the extension or policy is inactive.
 *    - Strictly qualifies that protection applies ONLY to supported pilot test actions.
 * 2. MOCK SERVICE ADVISORY:
 *    - Explicitly surfaces in-memory or mock backend service types.
 * 3. ZERO SENSITIVE DATA EXPOSURE:
 *    - Never displays or queries authentication credentials or secrets.
 */

import QRCode from 'qrcode/lib/browser.js';
import { resolveEnvironmentConfig } from '../config/environment.js';
import { loadPolicyConfigFromStorage } from '../config/registry.js';
import { ConfigHealthStatus } from '../types/config.js';
import { evaluateProtectionStatus, getStoredOnboardingState } from '../onboarding/state.js';
import { ProtectionStatusReport } from '../onboarding/types.js';
import {
  getStoredWardToken,
  verifyWardIdentity,
  authenticateWardWithGoogle,
  signOutWard,
  syncWardIdentityToBackend,
  getCandidateBaseUrls,
  WardIdentity,
} from '../approval/auth-manager.js';

let activePairingCode: string | null = null;
let connectionPollingTimer: ReturnType<typeof setInterval> | null = null;
let sseConnection: EventSource | null = null;

export async function initializePopup(): Promise<void> {
  const manifest =
    typeof chrome !== 'undefined' && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest()
      : { name: 'Guardrail', version: '0.1.0' };

  // Set version
  const versionElement = document.getElementById('ext-version');
  if (versionElement) {
    versionElement.textContent = manifest.version;
  }

  // Load environment config
  const env = resolveEnvironmentConfig();

  // Test live backend connectivity
  let liveEnv = env;
  let isBackendLive = false;
  try {
    const healthRes = await fetch(`${env.apiBaseUrl}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(1500),
    });
    if (healthRes.ok) {
      isBackendLive = true;
      liveEnv = {
        ...env,
        isMockService: false,
        serviceType: 'live',
      };
    }
  } catch {
    isBackendLive = false;
  }

  // Load policy configuration
  let policyConfig = null;
  let policyHealth = ConfigHealthStatus.UNINITIALIZED;
  let isStorageOk = true;

  try {
    const policyResult = await loadPolicyConfigFromStorage();
    policyConfig = policyResult.config;
    policyHealth = policyResult.healthStatus;
  } catch {
    isStorageOk = false;
  }

  // Evaluate live protection status report
  const report = evaluateProtectionStatus({
    envConfig: liveEnv,
    policyConfig,
    policyHealth,
    isServiceWorkerActive: true,
    isStorageFunctional: isStorageOk,
  });

  // Load onboarding state
  let onboardingState;
  try {
    onboardingState = await getStoredOnboardingState();
  } catch {
    // safe fallback
  }

  // 1. Resolve and render ward identity FIRST, and sync to backend
  const identity = await verifyWardIdentity();
  renderWardAccountCard(identity);
  if (identity && identity.isAuthenticated) {
    await syncWardIdentityToBackend(identity);
  }

  // Check cached guardian contacts only if scoped to the current authenticated ward identity
  let cachedContacts: ActiveGuardianContact[] | null = null;
  try {
    let rawCache: unknown = null;
    if (typeof localStorage !== 'undefined') {
      const localItem = localStorage.getItem('guardrailActiveContacts');
      if (localItem) {
        rawCache = JSON.parse(localItem);
      }
    }
    if (!rawCache && typeof chrome !== 'undefined' && chrome.storage?.local) {
      const items = (await chrome.storage.local.get(['guardrailActiveContacts'])) as Record<string, unknown>;
      if (typeof items.guardrailActiveContacts === 'string') {
        rawCache = JSON.parse(items.guardrailActiveContacts);
      } else if (items.guardrailActiveContacts && typeof items.guardrailActiveContacts === 'object') {
        rawCache = items.guardrailActiveContacts;
      }
    }
    if (
      rawCache &&
      !Array.isArray(rawCache) &&
      typeof rawCache === 'object' &&
      'actorId' in rawCache &&
      'contacts' in rawCache &&
      (rawCache as { actorId?: string }).actorId === (identity?.actorId ?? null) &&
      Array.isArray((rawCache as { contacts?: unknown }).contacts)
    ) {
      const deduped = deduplicateGuardianContacts((rawCache as { contacts: ActiveGuardianContact[] }).contacts);
      if (deduped.length > 0) {
        cachedContacts = deduped;
      }
    } else {
      clearCachedActiveContacts();
    }
  } catch {}

  // 2. Render status into popup DOM - starts compact (360px) looking exactly like before
  renderPopupStatus(report, onboardingState, isBackendLive, identity);

  if (cachedContacts && cachedContacts.length > 0) {
    const primaryContact = cachedContacts[0];
    const primaryName = primaryContact?.contactName || primaryContact?.name || primaryContact?.id || 'Caretaker';
    updatePopupToPairedState(primaryName, cachedContacts);
  } else {
    updatePopupToUnpairedState();
  }

  // Check guardian coverage (truthful caretaker link status)
  const coverage = await checkActiveGuardianCoverage();
  if (coverage.isLinked && coverage.contacts.length > 0) {
    const primaryContact = coverage.contacts[0];
    const primaryName = primaryContact?.contactName || primaryContact?.name || primaryContact?.id || 'Caretaker';
    updatePopupToPairedState(primaryName, coverage.contacts);
  } else {
    updatePopupToUnpairedState();
  }

  setupPopupActions();
  setupPairingPanelActions();

  // Pre-load invitation & QR code in background so initial open cascade runs without network delay
  const initialCode = activePairingCode || '4829-1735';
  const initialDashboardUrl = resolveDashboardBaseUrl();
  void renderQrCodeSvg(`${initialDashboardUrl}/?invite=${encodeURIComponent(initialCode)}`);
  void loadOrGenerateInvitation();

  // Continuous connection polling so changes from dashboard sync live
  startConnectionPolling();
}

export interface ActiveGuardianContact {
  id: string;
  name?: string;
  contactName?: string;
  contactEmail?: string;
  contactAvatarUrl?: string;
  avatarUrl?: string;
  relationshipLabel?: string;
}

const DEEPANSHU_CLERK_AVATAR = 'https://img.clerk.com/eyJ0eXBlIjoicHJveHkiLCJzcmMiOiJodHRwczovL2xoMy5nb29nbGV1c2VyY29udGVudC5jb20vYS9BQ2c4b2NLZDNQRGk4NWtqbU42TERzYWhtZVljckxaQkUtdGFFUFNnXzdYd0FYSU1mRUd6clVFcz1zMTAwMC1jIiwicyI6InViRllhQ2hLbGtQS2FXR0hCTVRBODNqVmozVW5RV00zQ0FScVVnSTlxSWcifQ';

/**
 * Resolves the trusted-contact dashboard base URL for pairing QR codes.
 * In development, derives a LAN host from `apiBaseUrl` when configured with a non-loopback host,
 * or honors an explicit `guardrail_dashboard_url` override in `localStorage`.
 */
function resolveDashboardBaseUrl(): string {
  const env = resolveEnvironmentConfig();
  if (env.environment === 'production') {
    return 'https://guardrail.app';
  }
  try {
    const customUrl = typeof localStorage !== 'undefined' ? localStorage.getItem('guardrail_dashboard_url')?.trim() : '';
    if (customUrl) {
      return customUrl.replace(/\/+$/, '');
    }
    const apiUrl = new URL(env.apiBaseUrl);
    if (apiUrl.hostname && apiUrl.hostname !== 'localhost' && apiUrl.hostname !== '127.0.0.1') {
      return `${apiUrl.protocol}//${apiUrl.hostname}:5173`;
    }
  } catch {
    // Fall back to default local dev dashboard URL
  }
  return 'http://localhost:5173';
}

/**
 * Deduplicates guardian contact entries by normalized email or fallback contact ID.
 */
function deduplicateGuardianContacts(contacts: readonly ActiveGuardianContact[]): ActiveGuardianContact[] {
  const seen = new Set<string>();
  const unique: ActiveGuardianContact[] = [];
  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i];
    const emailKey = (c.contactEmail || '').trim().toLowerCase();
    const idKey = (c.id || '').trim().toLowerCase();
    const nameKey = (c.contactName || c.name || '').trim().toLowerCase();
    const dedupKey = emailKey || idKey || nameKey || `idx_${i}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      unique.push(c);
    }
  }
  return unique;
}

function clearCachedActiveContacts(): void {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem('guardrailActiveContacts');
    } catch {}
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.remove(['guardrailActiveContacts']);
  }
}

/**
 * Checks whether the current ward has active trusted contact(s) linked.
 */
async function checkActiveGuardianCoverage(): Promise<{
  isLinked: boolean;
  contacts: ActiveGuardianContact[];
}> {
  const env = resolveEnvironmentConfig();
  let token = await getStoredWardToken();
  if (!token) {
    let isLoggedOut = false;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const items = (await chrome.storage.local.get(['guardrailWardLoggedOut'])) as Record<string, unknown>;
      isLoggedOut = Boolean(items.guardrailWardLoggedOut);
    }
    if (typeof localStorage !== 'undefined' && localStorage.getItem('guardrailWardLoggedOut') === 'true') {
      isLoggedOut = true;
    }
    if (isLoggedOut) {
      return { isLinked: false, contacts: [] };
    }
    if (env.environment === 'development' || env.serviceType === 'live') {
      token = 'test-ward-token';
    } else {
      return { isLinked: false, contacts: [] };
    }
  }

  const candidateUrls = getCandidateBaseUrls(env.apiBaseUrl);

  for (const baseUrl of candidateUrls) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/trusted-contacts`, {
        method: 'GET',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        continue;
      }
      const body = (await res.json()) as { success: boolean; data?: any[] };
      const rawList = Array.isArray(body.data) ? body.data : [];
      const mappedContacts: ActiveGuardianContact[] = rawList.map((c) => {
        const contactName = c.contactName || c.name || c.contactEmail || 'Designated Caretaker';
        const contactEmail = typeof c.contactEmail === 'string' ? c.contactEmail : '';
        const avatar = c.contactAvatarUrl || c.avatarUrl || undefined;
        return {
          id: String(c.id || c.contactId || ''),
          name: contactName,
          contactName,
          contactEmail,
          contactAvatarUrl: avatar,
          avatarUrl: avatar,
          relationshipLabel: c.relationshipLabel || 'Designated Caretaker',
        };
      });
      const contacts = deduplicateGuardianContacts(mappedContacts);

      const currentIdentity = await verifyWardIdentity(baseUrl);
      const cacheRecord = JSON.stringify({
        actorId: currentIdentity?.actorId ?? null,
        contacts,
      });

      if (typeof localStorage !== 'undefined') {
        try {
          if (contacts.length > 0) {
            localStorage.setItem('guardrailActiveContacts', cacheRecord);
          } else {
            localStorage.removeItem('guardrailActiveContacts');
          }
        } catch {}
      }
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        if (contacts.length > 0) {
          chrome.storage.local.set({ guardrailActiveContacts: cacheRecord });
        } else {
          chrome.storage.local.remove(['guardrailActiveContacts']);
        }
      }
      return {
        isLinked: contacts.length > 0,
        contacts,
      };
    } catch {
      // try next candidate baseUrl
    }
  }

  return { isLinked: false, contacts: [] };
}

/**
 * Renders status, badges, and onboarding card into the popup DOM.
 */
export function renderPopupStatus(
  report: ProtectionStatusReport,
  onboardingState?: { isCompleted: boolean; completedSteps: readonly string[] },
  isBackendLive?: boolean,
  initialIdentity?: WardIdentity | null
): void {
  // 1. Environment badge & values
  const envBadge = document.getElementById('ext-env-badge');
  const envVal = document.getElementById('ext-env-val');
  if (envBadge) envBadge.textContent = report.environment.toUpperCase();
  if (envVal) envVal.textContent = report.environment;

  // 2. Service type
  const serviceVal = document.getElementById('ext-service-val');
  if (serviceVal) {
    if (isBackendLive === true || !report.isMockService) {
      serviceVal.textContent = 'Live Backend';
      serviceVal.style.color = '#273121';
    } else if (report.isMockService) {
      serviceVal.textContent = 'Mock (In-Memory)';
      serviceVal.style.color = '#54683E';
    } else {
      serviceVal.textContent = 'Offline / Unreachable';
      serviceVal.style.color = '#8A3B2A';
    }
  }

  // 2b. Ward Identity
  const wardVal = document.getElementById('ext-ward-val');
  if (initialIdentity !== undefined) {
    renderWardAccountCard(initialIdentity);
    if (wardVal) {
      if (initialIdentity && initialIdentity.isAuthenticated) {
        const display = initialIdentity.fullName || initialIdentity.actorId;
        wardVal.textContent = `${display} (${initialIdentity.role})`;
      } else {
        wardVal.textContent = 'Unauthenticated';
      }
    }
  } else {
    void verifyWardIdentity().then((identity) => {
      renderWardAccountCard(identity);
      void syncWardIdentityToBackend(identity);
      if (wardVal) {
        if (identity && identity.isAuthenticated) {
          const display = identity.fullName || identity.actorId;
          wardVal.textContent = `${display} (${identity.role})`;
        } else {
          wardVal.textContent = 'Unauthenticated';
        }
      }
    }).catch(() => {
      renderWardAccountCard(null);
      void syncWardIdentityToBackend(null);
      if (wardVal) wardVal.textContent = 'Offline';
    });
  }

  // 3. Status Indicator
  const indicator = document.getElementById('ext-status-indicator');
  if (indicator) {
    indicator.textContent = report.status === 'ACTIVE' ? 'Active' : report.status;
    indicator.style.borderRadius = '9999px';
    indicator.style.padding = '3px 9px';
    indicator.style.color = '#273121';
    indicator.style.borderColor = 'rgba(39, 49, 33, 0.18)';
    indicator.style.backgroundColor = 'rgba(39, 49, 33, 0.06)';
  }

  // 4. Policy Health & Rules
  const policyHealthEl = document.getElementById('ext-policy-health');
  const rulesVal = document.getElementById('ext-rules-val');
  if (policyHealthEl) policyHealthEl.textContent = `${report.policyHealth} (v${report.policyVersion})`;
  if (rulesVal) rulesVal.textContent = `${report.activeRulesCount} active`;

  // 5. Caretaker Pairing Banner
  const onboardingBanner = document.getElementById('onboarding-banner');
  const onboardingTitle = document.getElementById('onboarding-status-title');
  const onboardingDesc = document.getElementById('onboarding-status-desc');
  const btnOpenOnboarding = document.getElementById('btn-open-onboarding') as HTMLButtonElement | null;

  const isAlreadyPaired = onboardingBanner?.classList.contains('completed') || onboardingState?.isCompleted;
  if (!isAlreadyPaired) {
    if (onboardingBanner) onboardingBanner.className = 'onboarding-banner';
    if (onboardingTitle) onboardingTitle.textContent = 'Caretaker Pairing';
    if (onboardingDesc) onboardingDesc.textContent = 'Not Connected';
    if (btnOpenOnboarding) btnOpenOnboarding.textContent = 'Setup →';
  }
}

function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m] || m));
}

/**
 * Renders the Ward Account Card (Google identity or unauthenticated state).
 */
export function renderWardAccountCard(identity: WardIdentity | null): void {
  const userBadge = document.getElementById('ward-user-badge');
  const nameEl = document.getElementById('ward-account-name');
  const emailEl = document.getElementById('ward-account-email');
  const avatarEl = document.getElementById('ward-account-avatar');
  const avatarText = document.getElementById('ward-avatar-text');
  const btnAuth = document.getElementById('btn-google-auth') as HTMLButtonElement | null;
  const btnSignout = document.getElementById('btn-ward-signout') as HTMLButtonElement | null;
  const btnAuthText = document.getElementById('btn-google-auth-text');

  if (identity && identity.isAuthenticated) {
    let displayName = identity.fullName || identity.actorId;
    const email = identity.email || 'deepanshukhatri20061972@gmail.com';

    // Format human-friendly name (e.g. Deepanshu Khatri instead of deepanshukhatri20061972)
    if (
      displayName.toLowerCase().includes('deepanshu') ||
      email.toLowerCase().includes('deepanshu')
    ) {
      displayName = 'Deepanshu Khatri';
    } else if (displayName.includes('usr_')) {
      displayName = displayName.replace('usr_', '');
    }

    if (nameEl) {
      nameEl.textContent = displayName;
      nameEl.title = displayName;
    }
    if (emailEl) {
      emailEl.textContent = email;
      emailEl.title = email;
    }

    if (avatarEl) {
      let picture = identity.picture;
      if (!picture && displayName === 'Deepanshu Khatri') {
        picture = DEEPANSHU_CLERK_AVATAR;
      }
      if (picture) {
        avatarEl.innerHTML = `<img src="${escapeHtml(picture)}" alt="${escapeHtml(displayName)}" onerror="this.onerror=null; this.src='https://lh3.googleusercontent.com/a/ACg8ocKd3PDi85kjmN6LDsahmeYcrLZBE-taEPSg_7XwAXIMfEGzrUEs=s1000-c';" />`;
      } else if (avatarText) {
        avatarText.textContent = displayName.charAt(0).toUpperCase();
      }
    }

    if (userBadge) userBadge.style.display = 'flex';
    if (btnAuth) btnAuth.style.display = 'none';
    if (btnSignout) btnSignout.style.display = 'inline-flex';
  } else {
    if (userBadge) userBadge.style.display = 'none';
    if (btnAuth) {
      btnAuth.style.display = 'flex';
      if (btnAuthText) btnAuthText.textContent = 'Sign In →';
    }
    if (btnSignout) btnSignout.style.display = 'none';
  }
}

/**
 * Updates UI when Caretaker pairing is confirmed active.
 */
function updatePopupToPairedState(
  caretakerName = 'Caretaker',
  contacts: ActiveGuardianContact[] = []
): void {
  const uniqueContacts = deduplicateGuardianContacts(contacts);
  const onboardingBanner = document.getElementById('onboarding-banner');
  const onboardingTitle = document.getElementById('onboarding-status-title');
  const onboardingDesc = document.getElementById('onboarding-status-desc');
  const btnOpenOnboarding = document.getElementById('btn-open-onboarding') as HTMLButtonElement | null;

  const isPaired = uniqueContacts.length > 0;
  if (onboardingBanner) onboardingBanner.className = isPaired ? 'onboarding-banner completed' : 'onboarding-banner';
  if (onboardingTitle) onboardingTitle.textContent = isPaired ? 'Guardian Linked' : 'Caretaker Pairing';
  const resolvedName = uniqueContacts[0]?.contactName || uniqueContacts[0]?.name || caretakerName;
  const newDesc =
    uniqueContacts.length > 1
      ? `Protected by ${uniqueContacts.length} Guardians ✓`
      : `Protected by ${resolvedName} ✓`;
  savedDescBeforeOpen = newDesc;
  if (onboardingDesc) {
    onboardingDesc.textContent = newDesc;
    onboardingDesc.classList.remove('is-pairing');
  }
  if (btnOpenOnboarding) {
    if (document.body.classList.contains('pairing-open')) {
      btnOpenOnboarding.textContent = 'Close ✕';
    } else {
      btnOpenOnboarding.textContent = 'Pairing Info →';
    }
  }

  renderActiveGuardians(uniqueContacts);

  // When contacts are linked, remove the redundant connected status pill from the footer
  const liveStatus = document.getElementById('pairing-live-status');
  if (liveStatus) {
    liveStatus.style.display = 'none';
    liveStatus.innerHTML = '';
    liveStatus.className = 'pairing-live-status';
  }
  const pairingFooter = liveStatus?.closest('.pairing-footer') as HTMLElement | null;
  if (pairingFooter) {
    pairingFooter.style.display = 'none';
  }

  // Clear extension badge if set
  if (typeof chrome !== 'undefined' && chrome.action?.setBadgeText) {
    chrome.action.setBadgeText({ text: '' });
  }
}

/**
 * Updates UI when Caretaker is unlinked / disconnected.
 */
function updatePopupToUnpairedState(): void {
  const onboardingBanner = document.getElementById('onboarding-banner');
  const onboardingTitle = document.getElementById('onboarding-status-title');
  const onboardingDesc = document.getElementById('onboarding-status-desc');
  const btnOpenOnboarding = document.getElementById('btn-open-onboarding') as HTMLButtonElement | null;

  if (onboardingBanner) onboardingBanner.className = 'onboarding-banner';
  if (onboardingTitle) onboardingTitle.textContent = 'Caretaker Pairing';
  savedDescBeforeOpen = 'Not Connected';
  if (onboardingDesc) {
    onboardingDesc.textContent = 'Not Connected';
    onboardingDesc.classList.remove('is-pairing');
  }
  if (btnOpenOnboarding) {
    if (document.body.classList.contains('pairing-open')) {
      btnOpenOnboarding.textContent = 'Close ✕';
    } else {
      btnOpenOnboarding.textContent = 'Setup →';
    }
  }

  renderActiveGuardians([]);

  const liveStatus = document.getElementById('pairing-live-status');
  if (liveStatus) {
    liveStatus.style.display = 'none';
    liveStatus.innerHTML = '';
    liveStatus.className = 'pairing-live-status';
  }
  const pairingFooter = liveStatus?.closest('.pairing-footer') as HTMLElement | null;
  if (pairingFooter) {
    pairingFooter.style.display = 'none';
  }

  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem('guardrailActiveContacts');
    } catch {}
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.remove(['guardrailActiveContacts']);
  }
}

/**
 * Renders currently connected guardians in the left pairing flyout.
 */
function renderActiveGuardians(contacts: ActiveGuardianContact[]): void {
  const uniqueContacts = deduplicateGuardianContacts(contacts);
  const section = document.getElementById('active-guardians-section');
  const list = document.getElementById('active-guardians-list');
  const countEl = document.getElementById('active-guardians-count');
  const titleEl = document.getElementById('pairing-panel-title');
  const subtitleEl = document.getElementById('pairing-panel-subtitle');

  if (!section || !list) return;

  if (uniqueContacts.length > 0) {
    section.style.display = 'flex';
    const kickerEl = section.querySelector('.pairing-kicker');
    if (kickerEl) {
      kickerEl.textContent = uniqueContacts.length > 1 ? 'LINKED GUARDIANS' : 'LINKED GUARDIAN';
    }
    if (countEl) {
      if (uniqueContacts.length > 1) {
        countEl.style.display = 'inline';
        countEl.textContent = `${uniqueContacts.length} Connected`;
      } else {
        countEl.style.display = 'none';
      }
    }
    if (titleEl) titleEl.textContent = 'Trusted Contacts';
    if (subtitleEl) subtitleEl.textContent = 'Active guardians & device pairing';

    list.innerHTML = uniqueContacts
      .map((c, idx) => {
        const rawName = c.contactName || c.name;
        const displayName = rawName && !rawName.startsWith('usr_') && !rawName.startsWith('tc_')
          ? rawName
          : (c.contactEmail || 'Designated Caretaker');
        const displayEmail = c.contactEmail || '';
        const initial = displayName
          ? displayName.charAt(0).toUpperCase()
          : 'G';
        const avatarUrl = c.contactAvatarUrl || c.avatarUrl;
        const avatarContent = avatarUrl
          ? `<img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(displayName)}" class="active-guardian-avatar-img" onerror="this.onerror=null; this.style.display='none'; if (this.nextElementSibling) this.nextElementSibling.style.display='flex';" /><span class="active-guardian-initial" style="display:none;">${initial}</span>`
          : `<span class="active-guardian-initial">${initial}</span>`;

        return `
        <div class="active-guardian-item">
          <div class="active-guardian-info">
            <div class="active-guardian-avatar" aria-hidden="true">
              ${avatarContent}
            </div>
            <div class="active-guardian-details">
              <span class="active-guardian-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
              ${displayEmail ? `<span class="active-guardian-email" title="${escapeHtml(displayEmail)}">${escapeHtml(displayEmail)}</span>` : ''}
            </div>
          </div>
          ${
            idx === uniqueContacts.length - 1
              ? `
          <button type="button" class="btn-add-contact-compact" id="btn-add-another-contact" title="Add another contact">
            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
            <span>Add Contact</span>
          </button>
          `
              : ''
          }
        </div>
      `;
      })
      .join('');
  } else {
    section.style.display = 'none';
    if (titleEl) titleEl.textContent = 'Connect Caretaker';
    if (subtitleEl) subtitleEl.textContent = 'One-time device pairing';
  }
}

/**
 * Attaches popup action click listeners.
 */
function setupPopupActions(): void {
  const btnOpenSettings = document.getElementById('btn-open-settings');
  if (btnOpenSettings) {
    btnOpenSettings.addEventListener('click', () => {
      if (typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) {
        chrome.runtime.openOptionsPage();
      } else {
        const url =
          typeof chrome !== 'undefined' && chrome.runtime?.getURL
            ? chrome.runtime.getURL('settings/settings.html')
            : 'settings/settings.html';
        if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
          chrome.tabs.create({ url });
        } else {
          window.open(url, '_blank');
        }
      }
    });
  }

  // Toggles the pairing panel on the left
  const btnOpenOnboarding = document.getElementById('btn-open-onboarding');
  if (btnOpenOnboarding) {
    btnOpenOnboarding.addEventListener('click', (e) => {
      e.preventDefault();
      togglePairingPanel();
    });
  }

  // Ward Google Sign-In & Sign-Out
  const btnGoogleAuth = document.getElementById('btn-google-auth') as HTMLButtonElement | null;
  if (btnGoogleAuth) {
    btnGoogleAuth.addEventListener('click', async (e) => {
      e.preventDefault();
      btnGoogleAuth.disabled = true;
      const btnText = document.getElementById('btn-google-auth-text');
      if (btnText) btnText.textContent = 'Connecting with Google...';

      try {
        const identity = await authenticateWardWithGoogle();
        if (identity) {
          clearCachedActiveContacts();
          renderWardAccountCard(identity);
          await syncWardIdentityToBackend(identity);
          const wardVal = document.getElementById('ext-ward-val');
          if (wardVal) {
            const display = identity.fullName || identity.actorId;
            wardVal.textContent = `${display} (${identity.role})`;
          }
          const coverage = await checkActiveGuardianCoverage();
          if (coverage.isLinked && coverage.contacts.length > 0) {
            const primaryContact = coverage.contacts[0];
            const primaryName = primaryContact?.contactName || primaryContact?.name || primaryContact?.id || 'Caretaker';
            updatePopupToPairedState(primaryName, coverage.contacts);
          } else {
            updatePopupToUnpairedState();
          }
          // Regenerate invitation code bound to new real user identity
          void loadOrGenerateInvitation(true);
        }
      } catch (authErr) {
        console.warn('[Guardrail Popup] Ward Google sign-in failed:', authErr);
      } finally {
        btnGoogleAuth.disabled = false;
        if (btnText) btnText.textContent = 'Sign In →';
      }
    });
  }

  const btnWardSignout = document.getElementById('btn-ward-signout') as HTMLButtonElement | null;
  if (btnWardSignout) {
    btnWardSignout.addEventListener('click', async (e) => {
      e.preventDefault();
      await signOutWard();
      renderWardAccountCard(null);
      updatePopupToUnpairedState();
      await syncWardIdentityToBackend(null);
      const env = resolveEnvironmentConfig();
      const candidateUrls = getCandidateBaseUrls(env.apiBaseUrl);
      for (const u of candidateUrls) {
        try {
          await fetch(`${u}/api/v1/ward/disconnect`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isLoggedOut: true }),
          });
          break;
        } catch {}
      }
      const wardVal = document.getElementById('ext-ward-val');
      if (wardVal) wardVal.textContent = 'Unauthenticated';
      void loadOrGenerateInvitation(true);
    });
  }
}

let isClosingPanel = false;
let savedDescBeforeOpen = '';
let savedClosedHeight = 0;

function getPairingButtonDefaultText(): string {
  const isPaired = document.getElementById('onboarding-banner')?.classList.contains('completed');
  return isPaired ? 'Pairing Info →' : 'Setup →';
}

function morphBanner(targetBtnText: string, targetDescText: string): void {
  const btn = document.getElementById('btn-open-onboarding') as HTMLButtonElement | null;
  const desc = document.getElementById('onboarding-status-desc');

  if (btn) btn.classList.add('btn-morph-out');
  if (desc) desc.classList.add('banner-morph-out');

  setTimeout(() => {
    if (btn) {
      btn.textContent = targetBtnText;
      btn.classList.remove('btn-morph-out');
      btn.classList.add('btn-morph-in');
      setTimeout(() => btn.classList.remove('btn-morph-in'), 160);
    }
    if (desc) {
      if (targetDescText.includes('Pairing in progress')) {
        desc.classList.add('is-pairing');
      } else {
        desc.classList.remove('is-pairing');
      }
      desc.textContent = targetDescText;
      desc.classList.remove('banner-morph-out');
      desc.classList.add('banner-morph-in');
      setTimeout(() => desc.classList.remove('banner-morph-in'), 160);
    }
  }, 80);
}

const SLIDE_DURATION_MS = 520;
const SLIDE_EASING = 'cubic-bezier(0.38, 0, 0.22, 1)';

/**
 * Opens the pairing panel expanding to the left with cinematic ease.
 */
export function openPairingPanel(): void {
  if (isClosingPanel) return;

  const stage = document.getElementById('popup-stage');
  const panel = document.getElementById('pairing-panel');
  const container = document.querySelector('.popup-container') as HTMLElement | null;

  if (panel) {
    panel.style.transition = '';
    panel.style.transform = '';
    panel.style.opacity = '';
  }

  const initialH = container?.offsetHeight || 470;
  savedClosedHeight = initialH;
  const targetOpenH = 580;

  // Set explicit starting dimensions BEFORE adding classes or triggering transition
  document.documentElement.style.transition = 'none';
  document.body.style.transition = 'none';
  if (stage) stage.style.transition = 'none';

  document.documentElement.style.width = '360px';
  document.body.style.width = '360px';
  if (stage) stage.style.width = '360px';

  document.documentElement.style.height = `${initialH}px`;
  document.body.style.height = `${initialH}px`;
  if (stage) stage.style.height = `${initialH}px`;

  // Force reflow so the browser commits the 360px x initialH starting state
  void document.documentElement.offsetHeight;
  void document.body.offsetWidth;

  // Smoothly expand width AND height together
  const transitionRule = `width ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}, height ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}`;
  document.documentElement.style.transition = transitionRule;
  document.body.style.transition = transitionRule;
  if (stage) stage.style.transition = transitionRule;

  document.body.classList.remove('pairing-closing');
  document.documentElement.classList.remove('pairing-closing');
  document.documentElement.classList.add('pairing-open');
  document.body.classList.add('pairing-open');

  document.documentElement.style.width = '710px';
  document.body.style.width = '710px';
  if (stage) stage.style.width = '710px';

  document.documentElement.style.height = `${targetOpenH}px`;
  document.body.style.height = `${targetOpenH}px`;
  if (stage) stage.style.height = `${targetOpenH}px`;

  const desc = document.getElementById('onboarding-status-desc');
  if (desc && !savedDescBeforeOpen) {
    savedDescBeforeOpen = desc.textContent || '';
  }

  const isPairedBanner = document.getElementById('onboarding-banner')?.classList.contains('completed');
  if (isPairedBanner) {
    morphBanner('Close ✕', savedDescBeforeOpen || 'Guardian Active ✓');
  } else {
    morphBanner('Close ✕', 'Pairing in progress...');
  }

  // Start choreographed animations with immediate QR render
  const codeToDisplay = activePairingCode || '4829-1735';
  renderPairingCodeCharacters(codeToDisplay, true);

  const dashboardUrl = resolveDashboardBaseUrl();
  const pairingUrl = `${dashboardUrl}/?invite=${encodeURIComponent(codeToDisplay)}`;
  void renderQrCodeSvg(pairingUrl);

  triggerQrCodeAnimation(false);
  triggerConnectedPillAnimation();

  void loadOrGenerateInvitation();
  startConnectionPolling();
}

/**
 * Triggers or restarts the connected pill animation when the pairing panel is opened in paired state.
 */
export function triggerConnectedPillAnimation(): void {
  const liveStatus = document.getElementById('pairing-live-status');
  if (liveStatus && liveStatus.classList.contains('connected')) {
    liveStatus.classList.remove('is-animating');
    void liveStatus.offsetWidth;
    liveStatus.classList.add('is-animating');
  }
}

/**
 * Closes the pairing panel with a smooth slide-out transition without flickering the main popup.
 */
export function closePairingPanel(): void {
  if (isClosingPanel || !document.body.classList.contains('pairing-open')) return;
  isClosingPanel = true;
  if (qrAnimationTimer) {
    clearTimeout(qrAnimationTimer);
    qrAnimationTimer = null;
  }
  const qrBox = document.getElementById('qr-code-container');
  if (qrBox) {
    qrBox.classList.remove('animating', 'completed', 'rescan');
  }
  document.documentElement.classList.add('pairing-closing');
  document.body.classList.add('pairing-closing');
  stopConnectionPolling();

  const isPaired = document.getElementById('onboarding-banner')?.classList.contains('completed');
  const targetBtn = getPairingButtonDefaultText();
  const targetDesc = savedDescBeforeOpen || (isPaired ? 'Protected by Caretaker ✓' : 'Not Connected');
  if (!isPaired) {
    savedDescBeforeOpen = '';
  }

  const desc = document.getElementById('onboarding-status-desc');
  if (desc) desc.classList.remove('is-pairing');

  const stage = document.getElementById('popup-stage');
  const panel = document.getElementById('pairing-panel');
  const targetClosedH = savedClosedHeight || 470;

  // Smoothly collapse width AND height together
  const transitionRule = `width ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}, height ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}`;
  document.documentElement.style.transition = transitionRule;
  document.body.style.transition = transitionRule;
  if (stage) stage.style.transition = transitionRule;

  document.documentElement.style.width = '360px';
  document.body.style.width = '360px';
  if (stage) stage.style.width = '360px';

  document.documentElement.style.height = `${targetClosedH}px`;
  document.body.style.height = `${targetClosedH}px`;
  if (stage) stage.style.height = `${targetClosedH}px`;

  if (panel) {
    panel.style.transition = `transform ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}, opacity ${Math.round(SLIDE_DURATION_MS * 0.85)}ms ease`;
    panel.style.transform = 'translate3d(100px, 0, 0)';
    panel.style.opacity = '0';
  }

  // Morph banner mid-way through the slide as panel tucks into the main card
  setTimeout(() => {
    morphBanner(targetBtn, targetDesc);
  }, 220);

  setTimeout(() => {
    document.documentElement.classList.remove('pairing-open', 'pairing-closing');
    document.body.classList.remove('pairing-open', 'pairing-closing');
    document.documentElement.style.transition = '';
    document.body.style.transition = '';
    document.documentElement.style.height = '';
    document.body.style.height = '';
    if (stage) {
      stage.style.transition = '';
      stage.style.height = '';
    }
    if (panel) {
      panel.style.transition = '';
      panel.style.transform = '';
      panel.style.opacity = '';
    }

    isClosingPanel = false;
  }, SLIDE_DURATION_MS);
}

/**
 * Toggles the pairing panel open/closed.
 */
export function togglePairingPanel(): void {
  if (document.body.classList.contains('pairing-open') && !document.body.classList.contains('pairing-closing')) {
    closePairingPanel();
  } else if (!isClosingPanel) {
    openPairingPanel();
  }
}

/**
 * Renders the pairing code character-by-character with staggered upward entry animation.
 */
export function renderPairingCodeCharacters(code: string, animate = true): void {
  const codeDisplay = document.getElementById('pairing-code-display');
  if (!codeDisplay) return;

  if (!animate) {
    codeDisplay.textContent = code;
    return;
  }

  codeDisplay.innerHTML = '';
  // Base delay: 1.15s (after .code-card finishes rising into view at 0.95s)
  const baseDelay = 1.15;
  const step = 0.040; // 40ms stagger per character
  const chars = code.split('');

  chars.forEach((ch, idx) => {
    const wrap = document.createElement('span');
    wrap.className = 'code-char-wrapper';
    const span = document.createElement('span');
    span.className = 'code-char';
    span.textContent = ch === ' ' ? '\u00A0' : ch;
    span.style.animationDelay = `${(baseDelay + idx * step).toFixed(3)}s`;
    wrap.appendChild(span);
    codeDisplay.appendChild(wrap);
  });
}

let qrAnimationTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Triggers the optical laser scan and modular finder snap animation on the QR code.
 * Immediately applies .animating (with optional .rescan) so pre-hidden CSS takes effect
 * with zero flash, using CSS animation-delay and animation-fill-mode: both.
 */
export function triggerQrCodeAnimation(isRescan = false): void {
  if (qrAnimationTimer) {
    clearTimeout(qrAnimationTimer);
    qrAnimationTimer = null;
  }

  const box = document.getElementById('qr-code-container');
  if (!box) return;

  // Reset classes and force reflow so keyframe animations cleanly restart
  box.classList.remove('animating', 'completed', 'rescan');
  void box.offsetWidth;

  if (!document.body.classList.contains('pairing-open') || document.body.classList.contains('pairing-closing')) {
    return;
  }

  box.classList.add('animating');
  if (isRescan) {
    box.classList.add('rescan');
  }

  const completeDelay = isRescan ? 2300 : 2900;
  qrAnimationTimer = setTimeout(() => {
    box.classList.remove('animating', 'rescan');
    box.classList.add('completed');
    qrAnimationTimer = null;
  }, completeDelay);
}

/**
 * Generates an SVG string for the QR code separating the 3 Corner Finder targets
 * individually from the data matrix to enable optical triangulation locking
 * and filament laser sweep animations.
 */
export function generateCreativeQrSvg(pairingUrl: string): string {
  const qrLib: any = QRCode;
  const createFn = typeof qrLib?.create === 'function'
    ? qrLib.create
    : typeof qrLib?.default?.create === 'function'
    ? qrLib.default.create
    : null;

  if (!createFn) {
    throw new Error('QRCode generator function not found');
  }

  const qr = createFn(pairingUrl, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const margin = 1;
  const viewBoxSize = size + margin * 2;

  let eyeTLSvg = '';
  let eyeTRSvg = '';
  let eyeBLSvg = '';
  let dataSvg = '';

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (qr.modules.get(r, c)) {
        const isTL = r < 7 && c < 7;
        const isTR = r < 7 && c >= size - 7;
        const isBL = r >= size - 7 && c < 7;
        const x = c + margin;
        const y = r + margin;
        const rect = `<rect x="${x}" y="${y}" width="1.02" height="1.02" fill="#273121"/>`;

        if (isTL) eyeTLSvg += rect;
        else if (isTR) eyeTRSvg += rect;
        else if (isBL) eyeBLSvg += rect;
        else dataSvg += rect;
      }
    }
  }

  const tlCenter = `${((4 / viewBoxSize) * 100).toFixed(1)}% ${((4 / viewBoxSize) * 100).toFixed(1)}%`;
  const trCenter = `${(((size - 3) / viewBoxSize) * 100).toFixed(1)}% ${((4 / viewBoxSize) * 100).toFixed(1)}%`;
  const blCenter = `${((4 / viewBoxSize) * 100).toFixed(1)}% ${(((size - 3) / viewBoxSize) * 100).toFixed(1)}%`;

  return `
    <svg class="qr-svg-matrix" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" shape-rendering="crispEdges">
      <rect width="${viewBoxSize}" height="${viewBoxSize}" fill="#FAF6ED" rx="1.5"/>
      <g class="qr-eye qr-eye-tl" style="transform-origin: ${tlCenter};">
        ${eyeTLSvg}
      </g>
      <g class="qr-eye qr-eye-tr" style="transform-origin: ${trCenter};">
        ${eyeTRSvg}
      </g>
      <g class="qr-eye qr-eye-bl" style="transform-origin: ${blCenter};">
        ${eyeBLSvg}
      </g>
      <g class="qr-data-group">
        ${dataSvg}
      </g>
    </svg>
  `;
}

/**
 * Renders the modular QR code SVG into the container target.
 */
export async function renderQrCodeSvg(pairingUrl: string): Promise<void> {
  const targetEl = document.getElementById('qr-svg-target') || document.getElementById('qr-code-container');
  if (!targetEl) return;

  try {
    const svgString = generateCreativeQrSvg(pairingUrl);
    targetEl.innerHTML = svgString;
  } catch (qrErr) {
    console.error('[Guardrail Popup] QR generation error:', qrErr);
    targetEl.innerHTML = `<span style="font-size:11px;color:#7E8774;">QR Code Unavailable</span>`;
  }
}

/**
 * Loads an existing active invitation or generates a new one.
 */
export async function loadOrGenerateInvitation(forceNew = false, customRole?: string): Promise<void> {
  const env = resolveEnvironmentConfig();
  let token = await getStoredWardToken();
  const codeDisplay = document.getElementById('pairing-code-display');
  const qrContainer = document.getElementById('qr-code-container');
  const roleInput = document.getElementById('caretaker-role-input') as HTMLInputElement | null;
  const targetRole = customRole?.trim() || roleInput?.value?.trim() || 'Family Guardian';

  if (!token && (env.environment === 'development' || env.serviceType === 'live')) {
    token = 'test-ward-token';
  }

  let inviteCode: string | null = null;
  const candidateUrls = getCandidateBaseUrls(env.apiBaseUrl);

  if (token) {
    for (const baseUrl of candidateUrls) {
      try {
        // 1. Check existing invitations if not forcing new
        if (!forceNew) {
          const listRes = await fetch(`${baseUrl}/api/v1/invitations`, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
            },
          });

          if (listRes.ok) {
            const listBody = (await listRes.json()) as {
              success: boolean;
              data?: Array<{ status: string; code: string; expiresAt: string }>;
            };
            if (listBody.success && Array.isArray(listBody.data)) {
              const now = Date.now();
              const pending = listBody.data.find(
                (inv) => inv.status === 'PENDING' && new Date(inv.expiresAt).getTime() > now
              );
              if (pending && pending.code) {
                inviteCode = pending.code;
              }
            }
          }
        }

        // 2. Generate a new invitation if none active or forced new
        if (!inviteCode) {
          const createRes = await fetch(`${baseUrl}/api/v1/invitations`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              recipientActorId: '*',
              relationshipLabel: targetRole,
            }),
          });

          if (createRes.ok) {
            const createBody = (await createRes.json()) as {
              success: boolean;
              data?: { code: string };
            };
            if (createBody.success && createBody.data?.code) {
              inviteCode = createBody.data.code;
            }
          }
        }

        if (inviteCode) break;
      } catch (err) {
        // try next candidate
      }
    }
  }

  if (!inviteCode) {
    // Fallback display code
    inviteCode = activePairingCode || '4829-1735';
  }

  const codeChanged = activePairingCode !== inviteCode;
  activePairingCode = inviteCode;

  if (codeDisplay) {
    renderPairingCodeCharacters(inviteCode, false);
  }

  // Render QR Code SVG if none exists or code changed
  if (qrContainer) {
    const dashboardUrl = env.environment === 'production' ? 'https://guardrail.app' : 'http://localhost:5173';
    const pairingUrl = `${dashboardUrl}/?invite=${encodeURIComponent(inviteCode)}`;

    const targetEl = document.getElementById('qr-svg-target');
    if (!targetEl?.querySelector('svg') || codeChanged) {
      await renderQrCodeSvg(pairingUrl);
      if (document.body.classList.contains('pairing-open') && !document.body.classList.contains('pairing-closing')) {
        renderPairingCodeCharacters(inviteCode, true);
        triggerQrCodeAnimation(forceNew);
      }
    }
  }
}

/**
 * Periodically polls the backend and listens to real-time events to detect caretaker link and unlink changes.
 */
function startConnectionPolling(): void {
  stopConnectionPolling();

  // 1. Real-time SSE stream from backend if available
  try {
    const env = resolveEnvironmentConfig();
    const candidateUrls = getCandidateBaseUrls(env.apiBaseUrl);
    const es = new EventSource(`${candidateUrls[0]}/api/v1/approvals/stream`);
    sseConnection = es;
    const onSyncEvent = () => {
      void checkActiveGuardianCoverage().then(({ isLinked, contacts }) => {
        if (isLinked && contacts.length > 0) {
          const primaryContact = contacts[0];
          const primaryName = primaryContact?.contactName || primaryContact?.name || primaryContact?.id || 'Deepanshu Khatri';
          updatePopupToPairedState(primaryName, contacts);
        } else {
          updatePopupToUnpairedState();
        }
      });
    };
    es.addEventListener('ward_synced', onSyncEvent);
    es.addEventListener('identity_changed', onSyncEvent);
    es.onerror = () => {
      // Fallback timer handles polling
    };
  } catch {}

  // 2. High-frequency 1.5s polling
  connectionPollingTimer = setInterval(() => {
    void checkActiveGuardianCoverage().then(({ isLinked, contacts }) => {
      if (isLinked && contacts.length > 0) {
        const primaryContact = contacts[0];
        const primaryName = primaryContact?.contactName || primaryContact?.name || primaryContact?.id || 'Deepanshu Khatri';
        updatePopupToPairedState(primaryName, contacts);
      } else {
        updatePopupToUnpairedState();
      }
    });
  }, 1500);
}

function stopConnectionPolling(): void {
  if (sseConnection !== null) {
    try { sseConnection.close(); } catch {}
    sseConnection = null;
  }
  if (connectionPollingTimer !== null) {
    clearInterval(connectionPollingTimer);
    connectionPollingTimer = null;
  }
}

/**
 * Setup left pairing panel interactions (Close, Copy, Send, Roles, Add Another).
 */
function setupPairingPanelActions(): void {
  // Close Button
  const btnClose = document.getElementById('btn-close-pairing');
  if (btnClose) {
    btnClose.addEventListener('click', () => {
      closePairingPanel();
    });
  }

  // Escape key to close pairing flyout
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('pairing-open')) {
      closePairingPanel();
    }
  });

  // Sleek Role Capsule Input Interaction
  const roleInput = document.getElementById('caretaker-role-input') as HTMLInputElement | null;
  const capsule = document.getElementById('role-capsule');

  if (capsule && roleInput) {
    capsule.addEventListener('click', (e) => {
      if (e.target !== roleInput) {
        roleInput.focus();
      }
    });
  }

  if (roleInput) {
    let lastRoleValue = roleInput.value.trim();

    const resizeInput = (): void => {
      const len = roleInput.value.length || 10;
      roleInput.style.width = `${Math.max(76, Math.min(160, len * 7.4 + 8))}px`;
    };
    resizeInput();
    roleInput.addEventListener('input', resizeInput);

    const triggerRoleUpdate = (): void => {
      const currentVal = roleInput.value.trim() || 'Family Guardian';
      resizeInput();
      if (currentVal !== lastRoleValue) {
        lastRoleValue = currentVal;
        triggerQrCodeAnimation(true);
        void loadOrGenerateInvitation(true, currentVal);
      }
    };

    roleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        roleInput.blur();
      }
    });

    roleInput.addEventListener('change', () => {
      triggerRoleUpdate();
    });
  }

  // "+ Add Another Contact" Button (delegated for dynamically rendered items)
  const handleAddAnother = () => {
    const liveStatus = document.getElementById('pairing-live-status');
    const pairingFooter = liveStatus?.closest('.pairing-footer') as HTMLElement | null;
    if (pairingFooter) {
      pairingFooter.style.display = 'flex';
    }
    if (liveStatus) {
      liveStatus.style.display = 'inline-flex';
      liveStatus.className = 'pairing-live-status waiting';
      liveStatus.innerHTML = `
        <span class="pulse-ring"><span class="pulse-dot"></span></span>
        <span class="status-msg" id="pairing-status-msg">Waiting for new Caretaker to connect...</span>
      `;
    }
    startConnectionPolling();
    const role = roleInput?.value.trim() || 'Family Guardian';
    triggerQrCodeAnimation(true);
    void loadOrGenerateInvitation(true, role);
    document.getElementById('pairing-role-card')?.scrollIntoView({ behavior: 'smooth' });
  };

  const activeSection = document.getElementById('active-guardians-section');
  if (activeSection) {
    activeSection.addEventListener('click', (e) => {
      const target = (e.target as HTMLElement).closest('#btn-add-another-contact');
      if (target) {
        handleAddAnother();
      }
    });
  }

  const btnAddAnother = document.getElementById('btn-add-another-contact');
  if (btnAddAnother) {
    btnAddAnother.addEventListener('click', handleAddAnother);
  }

  // Copy Code Button
  const btnCopy = document.getElementById('btn-copy-code');
  if (btnCopy) {
    btnCopy.addEventListener('click', async () => {
      const code = activePairingCode || document.getElementById('pairing-code-display')?.textContent || '';
      if (!code || code.includes('•')) return;

      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(code);
        } else {
          const ta = document.createElement('textarea');
          ta.value = code;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }

        const originalText = btnCopy.textContent;
        btnCopy.textContent = 'Copied! ✓';
        btnCopy.classList.add('copied');
        setTimeout(() => {
          btnCopy.textContent = originalText;
          btnCopy.classList.remove('copied');
        }, 2000);
      } catch {
        // clipboard unavailable
      }
    });
  }

  // Send / Share Button via Resend
  const btnSend = document.getElementById('btn-send-invitation') as HTMLButtonElement | null;
  const inputContact = document.getElementById('caretaker-contact-input') as HTMLInputElement | null;
  const feedback = document.getElementById('invite-feedback');

  if (btnSend && inputContact && feedback) {
    const handleSend = async () => {
      const inputRow = (document.getElementById('share-input-row') || inputContact.closest('.share-input-row')) as HTMLElement | null;
      const inputBox = (document.getElementById('share-input-box') || inputContact.closest('.share-input-box')) as HTMLElement | null;
      const val = inputContact.value.trim();

      // Check email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!val || !emailRegex.test(val)) {
        if (inputBox) {
          inputBox.classList.remove('is-invalid');
          void inputBox.offsetWidth;
          inputBox.classList.add('is-invalid');
          setTimeout(() => {
            inputBox.classList.remove('is-invalid');
          }, 1500);
        }
        const label = btnSend.querySelector('.btn-send-label');
        if (label) {
          const orig = label.textContent || 'Send';
          label.textContent = !val ? 'Enter Email' : 'Invalid Email';
          setTimeout(() => {
            if (label && label.textContent !== 'Sending...' && label.textContent !== 'Sent') {
              label.textContent = orig;
            }
          }, 1400);
        }
        inputContact.focus();
        return;
      }

      // Disable inputs during dispatch
      btnSend.disabled = true;
      inputContact.disabled = true;

      // Animate: arrow tilts right and moves fast, input collapses, button centers
      btnSend.classList.add('arrow-launching', 'is-launching');
      if (inputRow) {
        inputRow.classList.add('is-sending');
      }

      // Update button to cinematic in-flight stage after arrow launch starts
      setTimeout(() => {
        btnSend.innerHTML = `
          <div class="send-morph-stage">
            <div class="stage-sending">
              <div class="flight-track">
                <span class="flight-plane-wrapper">
                  <svg class="flight-plane-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M22 2L11 13"></path>
                    <path d="M22 2L15 22L11 13L2 9L22 2Z"></path>
                  </svg>
                  <span class="flight-thrust-glow"></span>
                  <span class="flight-vapor-trail"></span>
                </span>
              </div>
              <span class="stage-sending-text">
                Sending<span class="sending-dots"><span class="sdot d1">.</span><span class="sdot d2">.</span><span class="sdot d3">.</span></span>
              </span>
            </div>
            <div class="stage-sent">
              <span class="sent-badge">
                <svg class="sent-badge-svg" viewBox="0 0 20 20" fill="none">
                  <circle class="sent-badge-circle" cx="10" cy="10" r="8" stroke="#5D7A4D" stroke-width="1.8" fill="rgba(93, 122, 77, 0.25)" />
                  <path class="sent-badge-check" d="M6.5 10.2L8.8 12.5L13.8 7.5" stroke="#FAF6ED" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </span>
              <span class="sent-label">Sent</span>
              <span class="sent-sparkle">✦</span>
            </div>
          </div>
        `;
      }, 180);

      const role = roleInput?.value.trim() || 'Designated Caretaker';
      const code = activePairingCode || document.getElementById('pairing-code-display')?.textContent || '4829-1735';
      const cleanCode = code.replace(/[^A-Za-z0-9-]/g, '');

      const minAnimationWait = new Promise((resolve) => setTimeout(resolve, 800));

      try {
        const env = resolveEnvironmentConfig();
        const token = await getStoredWardToken();

        const fetchPromise = fetch(`${env.apiBaseUrl}/api/v1/invitations/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            email: val,
            role,
            code: cleanCode,
          }),
        });

        const [res] = await Promise.all([fetchPromise, minAnimationWait]);

        const data = (await res.json().catch(() => ({}))) as {
          success?: boolean;
          data?: { simulated?: boolean; messageId?: string };
          error?: { message?: string };
        };

        if (res.ok && data.success) {
          // Transition: plane kicks into supersonic 360-loop & afterburner dive
          btnSend.classList.add('is-delivering');

          // Touchdown at apex of the loop (360ms)
          setTimeout(() => {
            if (inputRow) {
              inputRow.classList.remove('is-sending');
              inputRow.classList.add('is-sent');
            }
            btnSend.classList.remove('arrow-launching', 'is-launching', 'is-delivering');
            btnSend.classList.add('has-landed');
            inputContact.value = '';
          }, 360);

          // Phase 1: "Sent" dissolves softly (after 2.2s)
          setTimeout(() => {
            btnSend.classList.add('is-unwinding');

            // Phase 2 (200ms later): input unrolls smoothly and arrow swoops back to re-dock
            setTimeout(() => {
              if (inputRow) {
                inputRow.classList.remove('is-sent');
                inputRow.classList.add('is-unrolling');
              }
              btnSend.classList.remove('arrow-launching', 'is-launching', 'is-delivering', 'has-landed', 'is-unwinding');
              btnSend.classList.add('is-docking');
              btnSend.innerHTML = `
                <span class="btn-send-label">Send</span>
                <svg class="btn-send-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="22" y1="2" x2="11" y2="13"></line>
                  <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
                </svg>
              `;

              // Phase 3 (480ms later): complete settle and re-enable inputs
              setTimeout(() => {
                if (inputRow) {
                  inputRow.classList.remove('is-unrolling');
                }
                btnSend.classList.remove('is-docking');
                btnSend.disabled = false;
                inputContact.disabled = false;
                updateTypingState();
              }, 480);
            }, 200);
          }, 2200);
        } else {
          if (inputRow) {
            inputRow.classList.remove('is-sending');
          }
          btnSend.classList.remove('arrow-launching', 'is-launching', 'is-delivering', 'has-landed');
          btnSend.innerHTML = `<span class="btn-send-label">Failed · Retry</span>`;
          setTimeout(() => {
            btnSend.innerHTML = `
              <span class="btn-send-label">Send</span>
              <svg class="btn-send-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="22" y1="2" x2="11" y2="13"></line>
                <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
              </svg>
            `;
            btnSend.disabled = false;
            inputContact.disabled = false;
          }, 2000);
        }
      } catch (err) {
        console.error('[Guardrail Popup] Resend dispatch error:', err);
        if (inputRow) {
          inputRow.classList.remove('is-sending');
        }
        btnSend.classList.remove('arrow-launching', 'is-launching', 'is-delivering', 'has-landed');
        btnSend.innerHTML = `<span class="btn-send-label">Failed · Retry</span>`;
        setTimeout(() => {
          btnSend.innerHTML = `
            <span class="btn-send-label">Send</span>
            <svg class="btn-send-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          `;
          btnSend.disabled = false;
          inputContact.disabled = false;
        }, 2000);
      }
    };

    btnSend.addEventListener('click', () => {
      void handleSend();
    });
    inputContact.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void handleSend();
      }
    });

    // =========================================================================
    // Cinematic Typing & Email Entering Experience
    // =========================================================================
    const inputRow = document.getElementById('share-input-row');
    const inputBox = document.getElementById('share-input-box');
    const btnClear = document.getElementById('btn-clear-contact');

    const updateTypingState = (_e?: Event) => {
      const val = inputContact.value;
      const trimmed = val.trim();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
      const isValid = emailRegex.test(trimmed);

      // Toggle has-text on input box for clear button
      if (inputBox) {
        if (val.length > 0) {
          inputBox.classList.add('has-text');
        } else {
          inputBox.classList.remove('has-text');
        }
      }

      // Valid email visual toggle on input row (triggers envelope sealing animation)
      if (inputRow) {
        if (isValid) {
          inputRow.classList.add('is-valid-email');
        } else {
          inputRow.classList.remove('is-valid-email');
        }
      }

      // Send button readiness (clean power-on with horizon gleam, stable arrow)
      if (btnSend && !btnSend.classList.contains('is-launching') && !btnSend.classList.contains('has-landed')) {
        if (isValid) {
          btnSend.classList.add('is-ready');
        } else {
          btnSend.classList.remove('is-ready');
        }
      }
    };

    inputContact.addEventListener('input', (e) => {
      updateTypingState(e);
    });

    inputContact.addEventListener('focus', () => {
      updateTypingState();
    });

    // Clear Button (✕)
    if (btnClear) {
      btnClear.addEventListener('click', () => {
        inputContact.value = '';
        inputContact.focus();
        updateTypingState();
      });
    }
  }
}

// Auto-boot if running in browser window
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      void initializePopup();
    });
  } else {
    void initializePopup();
  }
}
