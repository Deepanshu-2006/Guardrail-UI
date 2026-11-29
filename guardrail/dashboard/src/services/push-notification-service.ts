/**
 * Guardrail Dashboard Client - Web Push Notification Manager
 *
 * Provides browser service worker registration, push subscription negotiation
 * with VAPID applicationServerKey, and backend registration.
 */

export interface PushStatus {
  readonly supported: boolean;
  readonly permission: NotificationPermission | 'unsupported';
  readonly isSubscribed: boolean;
  readonly endpoint?: string;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export class DashboardPushService {
  private static instance: DashboardPushService | null = null;
  private registration: ServiceWorkerRegistration | null = null;

  public static getInstance(): DashboardPushService {
    if (!DashboardPushService.instance) {
      DashboardPushService.instance = new DashboardPushService();
    }
    return DashboardPushService.instance;
  }

  public isSupported(): boolean {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  public getPermission(): NotificationPermission | 'unsupported' {
    if (!this.isSupported()) return 'unsupported';
    return Notification.permission;
  }

  public async registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
    if (!this.isSupported()) return null;
    if (this.registration) return this.registration;

    try {
      this.registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      return this.registration;
    } catch (err) {
      console.warn('[DashboardPushService] Service worker registration failed:', err);
      return null;
    }
  }

  public async getExistingSubscription(): Promise<PushSubscription | null> {
    const reg = await this.registerServiceWorker();
    if (!reg) return null;
    try {
      return await reg.pushManager.getSubscription();
    } catch {
      return null;
    }
  }

  public async getStatus(): Promise<PushStatus> {
    if (!this.isSupported()) {
      return { supported: false, permission: 'unsupported', isSubscribed: false };
    }
    const permission = this.getPermission();
    const sub = await this.getExistingSubscription();
    return {
      supported: true,
      permission,
      isSubscribed: Boolean(sub),
      endpoint: sub?.endpoint,
    };
  }

  public async fetchVapidPublicKey(apiBase: string): Promise<string> {
    const response = await fetch(`${apiBase}/api/v1/push/vapid-public-key`);
    if (!response.ok) {
      throw new Error(`Failed to fetch VAPID public key (HTTP ${response.status})`);
    }
    const data = await response.json();
    if (!data?.success || !data?.data?.publicKey) {
      throw new Error('Invalid VAPID public key response from server');
    }
    return data.data.publicKey;
  }

  public async subscribe(
    apiBase: string,
    actorId = 'tc_carol',
    token?: string,
  ): Promise<{ success: boolean; subscription?: PushSubscription; error?: string }> {
    if (!this.isSupported()) {
      return { success: false, error: 'Push notifications are not supported in this browser' };
    }

    try {
      // 1. Request permission
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        return { success: false, error: 'Notification permission was denied or dismissed' };
      }

      // 2. Register service worker and get VAPID key
      const reg = await this.registerServiceWorker();
      if (!reg) {
        return { success: false, error: 'Could not activate Service Worker' };
      }

      const vapidKey = await this.fetchVapidPublicKey(apiBase);
      const applicationServerKey = urlBase64ToUint8Array(vapidKey);

      // 3. Re-use matching subscription or replace stale subscription if server VAPID key changed
      const existing = await reg.pushManager.getSubscription();
      let subscription: PushSubscription | null = null;
      if (existing) {
        const existingKey = existing.options?.applicationServerKey
          ? new Uint8Array(existing.options.applicationServerKey)
          : null;
        const keysMatch =
          existingKey !== null &&
          existingKey.length === applicationServerKey.length &&
          existingKey.every((byte, idx) => byte === applicationServerKey[idx]);
        if (keysMatch) {
          subscription = existing;
        } else {
          await existing.unsubscribe().catch(() => {});
        }
      }

      if (!subscription) {
        subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey as unknown as BufferSource,
        });
      }

      // 4. Send subscription to server
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const res = await fetch(`${apiBase}/api/v1/push/subscribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          actorId,
          subscription: subscription.toJSON(),
        }),
      });

      if (!res.ok) {
        throw new Error(`Server rejected push subscription (HTTP ${res.status})`);
      }

      return { success: true, subscription };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to subscribe to push notifications' };
    }
  }

  public async unsubscribe(
    apiBase: string,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const sub = await this.getExistingSubscription();
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe();
        try {
          await fetch(`${apiBase}/api/v1/push/unsubscribe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint }),
          });
        } catch {}
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to unsubscribe' };
    }
  }

  public async syncSubscriptionIfGranted(
    apiBase: string,
    actorId = 'tc_carol',
    token?: string,
  ): Promise<void> {
    if (!this.isSupported() || this.getPermission() !== 'granted') return;
    await this.subscribe(apiBase, actorId, token).catch(() => {});
  }

  public async sendTestAlert(
    apiBase: string,
    actorId = 'tc_carol',
    token?: string,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Always sync subscription with current server VAPID key & authenticated actorId
      const syncResult = await this.subscribe(apiBase, actorId, token);
      if (!syncResult.success) {
        return { success: false, error: syncResult.error || 'Could not register push subscription.' };
      }

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`${apiBase}/api/v1/push/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ actorId }),
      });

      const body = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: { attempted?: number; successful?: number; failed?: number };
        error?: { message?: string };
      } | null;

      if (!res.ok || body?.success === false) {
        throw new Error(body?.error?.message || `Test notification request failed (HTTP ${res.status})`);
      }
      if (body?.data && typeof body.data.successful === 'number' && body.data.successful === 0) {
        throw new Error('Server found no active push subscription for this device.');
      }

      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Test alert failed' };
    }
  }
}

export const defaultDashboardPushService = DashboardPushService.getInstance();

type BadgingNavigator = {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/**
 * Syncs the home-screen PWA icon badge with the current pending approval count.
 * Clears the badge when count <= 0. Safe no-op on unsupported browsers.
 */
export async function syncAppBadge(
  pendingCount: number,
  nav: unknown = typeof navigator !== 'undefined' ? navigator : undefined
): Promise<void> {
  const badgingNav = nav as BadgingNavigator | undefined;
  if (!badgingNav) return;

  const normalized = Number.isFinite(pendingCount) ? Math.max(0, Math.floor(pendingCount)) : 0;
  try {
    if (normalized > 0) {
      if (typeof badgingNav.setAppBadge === 'function') {
        await badgingNav.setAppBadge(normalized);
      }
    } else if (typeof badgingNav.clearAppBadge === 'function') {
      await badgingNav.clearAppBadge();
    } else if (typeof badgingNav.setAppBadge === 'function') {
      await badgingNav.setAppBadge(0);
    }
  } catch {
    // Badging API may throw when not installed or permission-restricted; ignore silently
  }
}
