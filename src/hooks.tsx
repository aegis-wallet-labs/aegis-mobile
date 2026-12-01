import { useEffect, useMemo, useState } from 'react';
import { getCachedSync, readCache, subscribeCache, writeCache } from './dataCache';
import { defaultTokens, fetchWalletActivity, fetchWalletAssets, fetchWalletNfts } from './qoreWallet';
import { formatUsdDisplay } from './format';
import { useRemoteConfig } from './remoteConfig';
import { subscribeLocalTxs } from './walletStorage';
import { isNativeActivity, isNativeToken } from './launchPolicy';

const nativeTokensOnly = (rows: any[] | null | undefined) => (rows || []).filter(isNativeToken);
const nativeActivityOnly = (rows: any[] | null | undefined) => (rows || []).filter(isNativeActivity);

// Caches are keyed per network AND per wallet address, so switching wallets
// resets instantly to that wallet's last-known data — never another wallet's.
const walletCacheKey = (prefix: string, networkKey: string, wallet: any) =>
  `${prefix}.${networkKey}.${wallet?.accounts?.native?.address || 'none'}`;

function numericUsdPrice(token: any) {
  const candidate = token?.priceDetailLabel || token?.priceLabel;
  const parsed = Number.parseFloat(String(candidate || '').replace(/[$,]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function preserveCachedMarketData(fresh: any[], cached: any[] | null | undefined) {
  if (!cached?.length) return fresh;
  return fresh.map((token) => {
    if (token.symbol !== 'QOR') return token;
    const previous = cached.find((entry) => entry.denom === token.denom);
    if (!previous) return token;

    const freshPrice = numericUsdPrice(token);
    const previousPrice = numericUsdPrice(previous);
    const fallbackPrice = freshPrice ?? previousPrice;
    const balance = Number.parseFloat(String(token.balance || '0').replace(/,/g, ''));

    return {
      ...token,
      priceLabel: freshPrice != null ? token.priceLabel : previous.priceLabel,
      priceDetailLabel: freshPrice != null ? token.priceDetailLabel : previous.priceDetailLabel,
      marketCapUsd: token.marketCapUsd ?? previous.marketCapUsd ?? null,
      circulatingSupply: token.circulatingSupply ?? previous.circulatingSupply ?? null,
      fullyDilutedValuationUsd: token.fullyDilutedValuationUsd ?? previous.fullyDilutedValuationUsd ?? null,
      change24h: token.change24h ?? previous.change24h ?? null,
      usdValue: fallbackPrice != null && Number.isFinite(balance)
        ? formatUsdDisplay(balance * fallbackPrice)
        : token.usdValue,
    };
  });
}

/** Tokens with balances: cached value renders immediately, fresh data replaces it. */
export function useWalletAssets(wallet: any, networkKey: string, refreshKey = 0) {
  const { testnetQorPriceEnabled } = useRemoteConfig();
  const priceHidden = networkKey === 'testnet' && !testnetQorPriceEnabled;
  const prefix = networkKey === 'testnet' && !priceHidden ? 'assets.reference' : 'assets';
  const cacheKey = walletCacheKey(prefix, networkKey, wallet);
  const [tokens, setTokens] = useState<any[]>(() => nativeTokensOnly(getCachedSync(cacheKey) || defaultTokens));
  const [hydrated, setHydrated] = useState(() => Boolean(getCachedSync(cacheKey)));
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    // Reset to THIS wallet's cache the moment the key changes.
    const cachedNow = getCachedSync(cacheKey);
    setTokens(nativeTokensOnly(cachedNow || defaultTokens));
    setHydrated(Boolean(cachedNow));
    setError('');

    readCache(cacheKey).then((cached) => {
      if (active && cached) {
        setTokens(nativeTokensOnly(cached));
        setHydrated(true);
      }
    });
    const load = () =>
      fetchWalletAssets(wallet, networkKey as any)
        .then(async (fresh: any[]) => {
          if (!active) return;
          const cached = getCachedSync(cacheKey) || await readCache(cacheKey);
          if (!active) return;
          const nativeFresh = preserveCachedMarketData(nativeTokensOnly(fresh), nativeTokensOnly(cached));
          setTokens(nativeFresh);
          setHydrated(true);
          setError('');
          writeCache(cacheKey, nativeFresh);
        })
        .catch((caught: any) => {
          if (active) {
            setHydrated(true);
            setError(caught?.message || 'Unable to load wallet data.');
          }
        });
    load();
    // A settled transaction changes balances — refetch without pull-to-refresh.
    const unsubscribeLocal = subscribeLocalTxs(({ status }) => {
      if (status && status !== 'Pending') load();
    });
    return () => {
      active = false;
      unsubscribeLocal();
    };
  }, [cacheKey, refreshKey]);

  const visible = useMemo(() => priceHidden ? tokens.map(token => token.denom === 'uqor' ? {
    ...token, priceLabel: 'No price', priceDetailLabel: null, marketCapUsd: null, circulatingSupply: null,
    fullyDilutedValuationUsd: null, change24h: null, usdValue: '$0.00',
  } : token) : tokens, [priceHidden, tokens]);
  return { tokens: visible, hydrated, error };
}

const trimActivity = (rows: any[]) =>
  nativeActivityOnly(rows).slice(0, 12).map((row) => ({
    id: row.id,
    swap: row.swap,
    errorCode: row.errorCode,
    hash: row.hash,
    title: row.title,
    status: row.status,
    height: row.height,
    timestamp: row.timestamp,
    explorerUrl: row.explorerUrl,
    kind: row.kind,
    transactionType: row.transactionType,
    symbol: row.symbol,
    amount: row.amount,
    counterparty: row.counterparty,
    validatorAddress: row.validatorAddress,
    destinationValidatorAddress: row.destinationValidatorAddress,
    description: row.description,
  }));

/** NFTs owned by the wallet's native address, cache-first. */
export function useWalletNfts(wallet: any, networkKey: string, refreshKey = 0) {
  const cacheKey = walletCacheKey('nfts', networkKey, wallet);
  const [nfts, setNfts] = useState<any[]>(() => getCachedSync(cacheKey) || []);
  const [hydrated, setHydrated] = useState(() => Boolean(getCachedSync(cacheKey)));

  useEffect(() => {
    let active = true;
    const cachedNow = getCachedSync(cacheKey);
    setNfts(cachedNow || []);
    setHydrated(Boolean(cachedNow));

    readCache(cacheKey).then((cached) => {
      if (active && cached) {
        setNfts(cached);
        setHydrated(true);
      }
    });
    fetchWalletNfts(wallet, networkKey as any)
      .then((fresh: any[]) => {
        if (!active) return;
        setNfts(fresh);
        setHydrated(true);
        writeCache(cacheKey, fresh);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cacheKey, refreshKey]);

  return { nfts, hydrated };
}

/** Recent activity with the same cache-first behavior. */
export function useWalletActivity(wallet: any, networkKey: string, refreshKey = 0) {
  const cacheKey = walletCacheKey('activity', networkKey, wallet);
  const [activity, setActivity] = useState<any[]>(() => nativeActivityOnly(getCachedSync(cacheKey) || []));
  const [hydrated, setHydrated] = useState(() => Boolean(getCachedSync(cacheKey)));
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const cachedNow = getCachedSync(cacheKey);
    setActivity(nativeActivityOnly(cachedNow || []));
    setHydrated(Boolean(cachedNow));
    setError('');

    const unsubscribe = subscribeCache(cacheKey, (next) => {
      if (active) {
        setActivity(nativeActivityOnly(next || []));
        setHydrated(true);
      }
    });
    readCache(cacheKey).then((cached) => {
      if (active && cached) {
        setActivity(nativeActivityOnly(cached));
        setHydrated(true);
      }
    });
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    let generation = 0;
    const load = () => {
      const current = ++generation;
      return fetchWalletActivity(wallet, networkKey as any)
        .then((fresh: any[]) => {
          if (!active || current !== generation) return;
          const trimmed = trimActivity(fresh);
          setActivity(trimmed);
          setHydrated(true);
          setError('');
          writeCache(cacheKey, trimmed);
          // While anything is still pending, keep re-polling so the row flips
          // to success/failed on its own — no pull-to-refresh needed.
          if (pendingTimer) clearTimeout(pendingTimer);
          if (trimmed.some((row) => /pending/i.test(row.status || ''))) {
            pendingTimer = setTimeout(load, 6000);
          }
        })
        .catch(() => {
          if (active && current === generation) {
            setHydrated(true);
            setError('Unable to load activity. Check your connection and try again.');
          }
        });
    };
    load();
    // A tx was just recorded or settled anywhere in the app — refetch now.
    const unsubscribeLocal = subscribeLocalTxs(() => load());
    return () => {
      active = false;
      unsubscribe();
      unsubscribeLocal();
      if (pendingTimer) clearTimeout(pendingTimer);
    };
  }, [cacheKey, refreshKey]);

  return { activity, hydrated, error };
}
