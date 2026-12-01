import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

const API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL || 'https://aegis-ai-api.fly.dev';

// The running app version. app.json is the single source of truth and ships
// with the JS bundle, so for a standalone build this equals the installed
// native versionName. Bump it in app.json (+ android versionName) per release.
export const APP_VERSION: string = (require('../app.json')?.expo?.version as string) || '0.0.0';

/** True when `current` is strictly below `minimum` (dotted numeric compare). */
export function isUpdateRequired(current: string, minimum: string): boolean {
  const parse = (value: string) => String(value || '0').split('.').map((part) => parseInt(part, 10) || 0);
  const a = parse(current);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

export type RemoteConfig = {
  testnetSwapEnabled: boolean;
  testnetQorPriceEnabled: boolean;
  bridgeEnabled: boolean;
  txBroadcastEnabled: boolean;
  swapFeeBps: number;
  treasuryAddress: string;
  minAppVersion: string;
  loaded: boolean;
};

// Respect the server flag in every build. A dev-only fail-open path made it
// impossible to verify a server-side kill switch on a development client.
const defaults: RemoteConfig = {
  testnetSwapEnabled: false,
  testnetQorPriceEnabled: false,
  bridgeEnabled: false,
  txBroadcastEnabled: false,
  swapFeeBps: 0,
  treasuryAddress: '',
  minAppVersion: '0.0.0',
  loaded: false,
};

let cached: RemoteConfig | null = null;
let cachedAt = 0;
let inflight: Promise<RemoteConfig> | null = null;
const listeners = new Set<(config: RemoteConfig) => void>();

// The config is a remote kill-switch, so it must not be launch-frozen: a
// short TTL plus a foreground refetch means flag flips reach running apps
// within a minute (or on next app switch) instead of waiting for a restart.
const CACHE_TTL_MS = 60_000;

export async function fetchRemoteConfig(force = false): Promise<RemoteConfig> {
  if (!force && cached && Date.now() - cachedAt < CACHE_TTL_MS) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/config`);
      if (!response.ok) throw new Error('Configuration unavailable');
      const data = await response.json();
      cached = {
        testnetQorPriceEnabled: data.testnetQorPriceEnabled === true,
        testnetSwapEnabled: data.testnetSwapEnabled === true,
        bridgeEnabled: data.bridgeEnabled === true,
        txBroadcastEnabled: data.txBroadcastEnabled === true,
        swapFeeBps: Number(data.swapFeeBps) || 0,
        treasuryAddress: typeof data.treasuryAddress === 'string' ? data.treasuryAddress : '',
        minAppVersion: data.minAppVersion || '0.0.0',
        loaded: true,
      };
      cachedAt = Date.now();
      listeners.forEach((listener) => listener(cached as RemoteConfig));
      return cached;
    } catch {
      // A failed refresh revokes swap permission without resetting other cached settings.
      const fallback = { ...(cached || defaults), testnetSwapEnabled: false };
      cached = fallback;
      cachedAt = 0;
      listeners.forEach(listener => listener(fallback));
      return fallback;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export async function requireTestnetSwaps(networkKey: string) {
  if (networkKey !== 'testnet') throw new Error('Swaps are available on Diana testnet only.');
  const config = await fetchRemoteConfig(true);
  if (!config.testnetSwapEnabled) throw new Error('Diana swaps are temporarily disabled.');
  return config;
}

export function useRemoteConfig(): RemoteConfig {
  const [config, setConfig] = useState<RemoteConfig>(cached || defaults);
  useEffect(() => {
    let active = true;
    const apply = (next: RemoteConfig) => {
      if (active) setConfig(next);
    };
    listeners.add(apply);
    fetchRemoteConfig().then(apply);
    // Refetch when the app returns to the foreground so flag changes made
    // while it sat in recents are picked up without a full restart.
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void fetchRemoteConfig();
    }, CACHE_TTL_MS);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') fetchRemoteConfig().catch(() => {});
    });
    return () => {
      active = false;
      clearInterval(timer);
      listeners.delete(apply);
      sub.remove();
    };
  }, []);
  return config;
}
