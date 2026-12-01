import * as Clipboard from 'expo-clipboard';
import { CameraView, useCameraPermissions } from 'expo-camera';
import {
  ArrowDownLeft,
  ArrowUpRight,
  BookUser,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Menu,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Wallet,
  X,
  XCircle,
} from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Image, Keyboard, Modal, Pressable, Text, TextInput, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useWalletActivity, useWalletAssets, useWalletNfts } from '../hooks';
import { useI18n } from '../i18n';
import { useNav } from '../nav';
import {
  composeTokenTransfer,
  defaultTokens,
  getNetworkConfig,
  isValidWalletAddress,
  lookupDenom,
  maxSendableQor,
  nativeTransferFeeReserve,
  shortAddress,
  submitNftTransfer,
  submitTokenTransfer,
  transactionFeeReserve,
} from '../qoreWallet';
import { formatAmountDisplay, formatTransactionTimestamp, formatUsdCompact, formatUsdDisplay, formatTokenSupply, formatPercent } from '../format';
import { getContacts, recordLocalTx, saveImportedToken, updateLocalTx } from '../walletStorage';
import { suppressAutoLock } from '../authLock';
import { ContactPickerSheet, SaveContactSheet } from './ContactsScreens';
import { useTheme } from '../ThemeContext';
import { fonts, spacing } from '../theme';

const RECENT_ACTIVITY_LIMIT = 5;
import {
  AmountText,
  Button,
  Card,
  Eyebrow,
  IconBtn,
  KeyValue,
  ListRow,
  Notice,
  Pill,
  PushedScreen,
  Screen,
  SectionHeader,
  Sheet,
  TokenIcon,
  TokenSelectSheet,
  EmptyState,
  useFocusGlow,
  usePullRefresh,
} from '../ui';
import { AuthGateModal } from './AuthScreens';
import { isNativeToken } from '../launchPolicy';
import { StakingScreen } from './StakingScreen';

function AnimatedStakeButton({ onPress }: { onPress: () => void }) {
  const { colors } = useTheme();
  const signal = useRef(new Animated.Value(0)).current;
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => { if (active) setReducedMotion(enabled); })
      .catch(() => {});
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReducedMotion);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (reducedMotion) {
      signal.stopAnimation();
      signal.setValue(0);
      return undefined;
    }
    const animation = Animated.loop(
      Animated.sequence([
        Animated.delay(1100),
        Animated.timing(signal, { toValue: 1, duration: 850, useNativeDriver: true }),
        Animated.delay(3200),
        Animated.timing(signal, { toValue: 0, duration: 0, useNativeDriver: true }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [reducedMotion, signal]);

  const scale = signal.interpolate({
    inputRange: [0, 0.45, 1],
    outputRange: [1, 1.035, 1],
  });
  const shineX = signal.interpolate({
    inputRange: [0, 1],
    outputRange: [-42, 92],
  });
  const shineOpacity = signal.interpolate({
    inputRange: [0, 0.18, 0.82, 1],
    outputRange: [0, 0.16, 0.16, 0],
  });

  return (
    <Animated.View style={{ transform: [{ scale }] }}>
      <Pressable
        accessibilityLabel="Stake QOR"
        accessibilityRole="button"
        onPress={onPress}
        style={({ pressed }) => ({
          backgroundColor: colors.accentSoft,
          borderColor: `${colors.accent}42`,
          borderRadius: 999,
          borderWidth: 1,
          opacity: pressed ? 0.72 : 1,
          overflow: 'hidden',
          paddingHorizontal: 14,
          paddingVertical: 9,
        })}
      >
        <Animated.View
          pointerEvents="none"
          style={{
            backgroundColor: colors.accent,
            bottom: -10,
            opacity: shineOpacity,
            position: 'absolute',
            top: -10,
            transform: [{ translateX: shineX }, { skewX: '-18deg' }],
            width: 22,
          }}
        />
        <Text style={{ color: colors.accent, fontFamily: fonts.mono, fontSize: 10.5, letterSpacing: 1 }}>
          STAKE
        </Text>
      </Pressable>
    </Animated.View>
  );
}

function MarketShimmer({ width, height = 11 }: { width: number | `${number}%`; height?: number }) {
  const { colors } = useTheme();
  const opacity = useRef(new Animated.Value(0.46)).current;
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => { if (active) setReducedMotion(enabled); })
      .catch(() => {});
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReducedMotion);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (reducedMotion) {
      opacity.stopAnimation();
      opacity.setValue(0.62);
      return undefined;
    }
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.92, duration: 650, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.46, duration: 650, useNativeDriver: true }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [opacity, reducedMotion]);

  return (
    <Animated.View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{ backgroundColor: colors.borderSoft, borderRadius: 999, height, opacity, width }}
    />
  );
}

export function AssetsScreen({ wallet, auth, selectedNetwork, onMenu, onSwapToken, onOpenBrowser, openActivityKey, consumeAction }: any) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const nav = useNav();
  const [receiveToken, setReceiveToken] = useState<any>(null);
  const [balanceVisible, setBalanceVisible] = useState(true);
  const [addressCopied, setAddressCopied] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [assetTab, setAssetTab] = useState<'tokens' | 'nfts'>('tokens');

  const { tokens: walletTokens, hydrated: assetsHydrated, error: assetError } = useWalletAssets(wallet, selectedNetwork, refreshKey);
  const { activity, hydrated: activityHydrated, error: activityError } = useWalletActivity(wallet, selectedNetwork, refreshKey);
  const { nfts, hydrated: nftsHydrated } = useWalletNfts(wallet, selectedNetwork, refreshKey);

  // Side-menu "Activity" lands on this tab and opens the full history.
  // Consumed immediately so tab remounts don't re-open it.
  useEffect(() => {
    if (!openActivityKey) return;
    consumeAction?.('activity');
    nav.push(<AllActivityScreen wallet={wallet} activity={activity} selectedNetwork={selectedNetwork} onOpenBrowser={onOpenBrowser} />);
  }, [openActivityKey]);

  const copyAddress = async () => {
    await Clipboard.setStringAsync(wallet.accounts.native.address);
    setAddressCopied(true);
    setTimeout(() => setAddressCopied(false), 2000);
  };

  const primaryToken = walletTokens[0] || defaultTokens[0];
  // Total = sum of every token's USD value (not just the first token's).
  const totalUsd = formatUsdDisplay(
    walletTokens.reduce(
      (sum: number, token: any) =>
        sum + (Number.parseFloat(String(token.usdValue || '').replace(/[$,]/g, '')) || 0),
      0,
    ),
  );

  const openSend = (token: any) => {
    nav.push(
      <SendScreen
        wallet={wallet}
        auth={auth}
        tokens={walletTokens}
        initialToken={token || primaryToken}
        selectedNetwork={selectedNetwork}
        onDone={() => {
          nav.popAll();
          setRefreshKey((key) => key + 1);
        }}
      />,
    );
  };

  const openTokenDetail = (token: any) => {
    nav.push(
      <TokenDetailScreen
        token={token}
        wallet={wallet}
        selectedNetwork={selectedNetwork}
        onSend={() => openSend(token)}
        onReceive={() => setReceiveToken(token)}
        onSwap={
          onSwapToken && !token.erc20Address
            ? () => {
                nav.popAll();
                onSwapToken(token.denom);
              }
            : undefined
        }
      />,
    );
  };

  const openTransaction = (item: any) => {
    nav.push(<TransactionDetailScreen item={item} wallet={wallet} selectedNetwork={selectedNetwork} onOpenBrowser={onOpenBrowser} />);
  };

  const refresh = usePullRefresh(() => setRefreshKey((key) => key + 1));

  return (
    <View style={{ flex: 1 }}>
      <View
        style={{
          alignItems: 'center',
          flexDirection: 'row',
          justifyContent: 'space-between',
          paddingHorizontal: spacing.screen,
          paddingVertical: 10,
        }}
      >
        <IconBtn onPress={onMenu}>
          <Menu color={colors.text} size={20} strokeWidth={2.2} />
        </IconBtn>
        <AnimatedStakeButton
          onPress={() => nav.push(<StakingScreen wallet={wallet} auth={auth} selectedNetwork={selectedNetwork} />)}
        />
      </View>

      <Screen refreshControl={refresh}>
        <Card
          eyebrow={wallet.label || 'Total balance'}
          eyebrowRight={
            <Pressable hitSlop={9} onPress={() => setBalanceVisible((visible) => !visible)}>
              {balanceVisible ? (
                <Eye color={colors.subtle} size={18} strokeWidth={2.2} />
              ) : (
                <EyeOff color={colors.subtle} size={18} strokeWidth={2.2} />
              )}
            </Pressable>
          }
        >
          <AmountText>{balanceVisible ? totalUsd : '••••••'}</AmountText>

          <Pressable
            onPress={copyAddress}
            style={({ pressed }) => ({
              alignItems: 'center',
              backgroundColor: colors.surface,
              borderColor: colors.borderSoft,
              borderRadius: 999,
              borderWidth: 1,
              flexDirection: 'row',
              gap: 8,
              marginTop: 14,
              opacity: pressed ? 0.7 : 1,
              paddingHorizontal: 12,
              paddingVertical: 8,
            })}
          >
            <ShieldCheck color={colors.accent} size={14} />
            <Text
              style={{ color: colors.text, flex: 1, fontFamily: fonts.monoRegular, fontSize: 12 }}
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {addressCopied ? t('Copied!') : wallet.accounts.native.address}
            </Text>
            {addressCopied ? (
              <Check color={colors.positive} size={14} strokeWidth={2.6} />
            ) : (
              <Copy color={colors.muted} size={14} strokeWidth={2.2} />
            )}
          </Pressable>

          <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
            <View style={{ flex: 1 }}>
              <Button label={t('Send')} small onPress={() => openSend(primaryToken)} />
            </View>
            <View style={{ flex: 1 }}>
              <Button label={t('Receive')} small variant="secondary" onPress={() => setReceiveToken(primaryToken)} />
            </View>
          </View>
        </Card>

        {!!assetError && (
          <View style={{ marginTop: 14 }}>
            <Notice text={assetError} tone="error" />
          </View>
        )}

        <View
          style={{
            backgroundColor: colors.surface,
            borderColor: colors.border,
            borderRadius: spacing.radiusSm,
            borderWidth: 1,
            flexDirection: 'row',
            marginTop: 20,
            padding: 4,
          }}
        >
          {(['tokens', 'nfts'] as const).map((tab) => (
            <Pressable
              key={tab}
              onPress={() => setAssetTab(tab)}
              style={{
                alignItems: 'center',
                backgroundColor: assetTab === tab ? colors.card : 'transparent',
                borderColor: assetTab === tab ? colors.border : 'transparent',
                borderRadius: spacing.radiusSm - 4,
                borderWidth: 1,
                flex: 1,
                paddingVertical: 9,
              }}
            >
              <Text
                style={{
                  color: assetTab === tab ? colors.text : colors.subtle,
                  fontFamily: fonts.mono,
                  fontSize: 11,
                  letterSpacing: 1,
                  textTransform: 'uppercase',
                }}
              >
                {tab === 'tokens' ? t('Tokens') : t('NFTs')}
              </Text>
            </Pressable>
          ))}
        </View>

        {assetTab === 'nfts' ? (
          <NftGrid
            nfts={nfts}
            hydrated={nftsHydrated}
            onOpen={(nft: any) =>
              nav.push(
                <NftDetailScreen
                  nft={nft}
                  wallet={wallet}
                  auth={auth}
                  selectedNetwork={selectedNetwork}
                  onDone={() => {
                    nav.popAll();
                    setRefreshKey((key) => key + 1);
                  }}
                />,
              )
            }
          />
        ) : (
        <>
        <View
          style={{
            alignItems: 'center',
            flexDirection: 'row',
            justifyContent: 'space-between',
            marginBottom: 10,
            marginTop: 22,
            paddingHorizontal: 2,
          }}
        >
          <Eyebrow>{t('Portfolio')}</Eyebrow>
          <IconBtn
            size={32}
            onPress={() =>
              nav.push(
                <ImportTokenScreen
                  selectedNetwork={selectedNetwork}
                  onDone={() => {
                    nav.popAll();
                    setRefreshKey((key) => key + 1);
                  }}
                />,
              )
            }
          >
            <Plus color={colors.text} size={16} strokeWidth={2.2} />
          </IconBtn>
        </View>
        <Card pad={false}>
          {walletTokens.map((token: any, index: number) => {
            const rawChange = token?.change24h;
            const tokenChange = rawChange == null || rawChange === '' ? null : Number(rawChange);
            const valueColor = tokenChange == null || !Number.isFinite(tokenChange) || tokenChange === 0
              ? colors.subtle
              : tokenChange > 0
                ? colors.positive
                : colors.negative;

            return (
              <ListRow
                key={token.symbol}
                first={index === 0}
                leading={<TokenIcon symbol={token.symbol} />}
                title={token.symbol}
                titleRight={token.erc20Address ? <Pill label="ERC-20" /> : token.svmMint ? <Pill label="SPL" /> : undefined}
                sub={assetsHydrated ? (
                  <Text style={{ color: colors.subtle, fontFamily: fonts.displaySemi, fontSize: 12.5 }} numberOfLines={1}>
                    {token.priceLabel || 'Price unavailable'}
                  </Text>
                ) : <MarketShimmer width={68} />}
                trailing={
                  <View style={{ alignItems: 'flex-end' }}>
                    {assetsHydrated ? (
                      <>
                        <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14, fontVariant: ['tabular-nums'] }}>
                          {balanceVisible ? token.balanceDisplay || token.balance : '••••'}
                        </Text>
                        <Text style={{ color: valueColor, fontFamily: fonts.displaySemi, fontSize: 12, marginTop: 2 }}>
                          {balanceVisible ? token.usdValue || '—' : '••'}
                        </Text>
                      </>
                    ) : (
                      <View style={{ alignItems: 'flex-end', gap: 6 }}>
                        <MarketShimmer width={72} height={13} />
                        <MarketShimmer width={54} height={10} />
                      </View>
                    )}
                  </View>
                }
                onPress={() => openTokenDetail(token)}
              />
            );
          })}
        </Card>

        <SectionHeader
          title={t('Recent activity')}
          action={activity.length > 0 ? t('View more') : undefined}
          onAction={() =>
            nav.push(<AllActivityScreen wallet={wallet} activity={activity} selectedNetwork={selectedNetwork} onOpenBrowser={onOpenBrowser} />)
          }
        />
        <Card pad={false}>
          {activity.length === 0 ? (
            !activityHydrated ? (
              <ActivityLoadingRows count={3} />
            ) : activityError ? (
              <ActivityErrorState message={activityError} onRetry={() => setRefreshKey((key) => key + 1)} />
            ) : (
              <EmptyState
                icon={<Wallet color={colors.accent} size={22} strokeWidth={2} />}
                title="Your activity starts here"
                body={`Send ${primaryToken.symbol} to create your first entry.`}
              />
            )
          ) : (
            activity.slice(0, RECENT_ACTIVITY_LIMIT).map((item: any, index: number) => (
              <ActivityRow
                key={item.hash || index}
                item={item}
                first={index === 0}
                onPress={() => openTransaction(item)}
              />
            ))
          )}
        </Card>
        </>
        )}
      </Screen>

      <ReceiveSheet
        visible={Boolean(receiveToken)}
        onClose={() => setReceiveToken(null)}
        wallet={wallet}
        token={receiveToken || primaryToken}
      />
    </View>
  );
}

function ActivityRow({ item, first, onPress }: any) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const stakingEvent = item.kind === 'stake';
  const stakingType = String(item.transactionType || item.title || '').toLowerCase();
  const rewardClaim = stakingEvent && /claim/.test(stakingType);
  const delegated = stakingEvent && /^delegate$/.test(stakingType);
  const stakeMovement = stakingEvent && /move|reinvest|redelegate|restake/.test(stakingType);
  const outgoing = item.kind
    ? item.kind === 'send' || item.kind === 'swap' || delegated
    : /send|sent|transfer|swap/i.test(item.title || '');
  const securityEvent = item.kind === 'security';
  const DirectionIcon = item.kind === 'swap' ? RefreshCw : securityEvent
    ? ShieldCheck
    : stakeMovement
      ? RefreshCw
      : stakingEvent && /unstake|undelegate/.test(stakingType)
        ? Clock
        : outgoing
          ? ArrowUpRight
          : ArrowDownLeft;
  const formattedAmount = item.amount
    ? formatAmountDisplay(item.amount).replace(/\.00$/, '')
    : '';
  const amountPrefix = rewardClaim || (!stakingEvent && !outgoing) ? '+' : outgoing ? '−' : '';
  const amountLabel = item.amount
    ? `${amountPrefix}${formattedAmount} ${item.symbol || ''}`.trim()
    : securityEvent
      ? ''
      : shortAddress(item.hash, 6, 4);
  const timestampLabel = formatTransactionTimestamp(item.timestamp);
  return (
    <ListRow
      first={first}
      leading={
        <View style={{ height: 40, width: 40 }}>
          {securityEvent ? (
            <View
              style={{
                alignItems: 'center',
                backgroundColor: colors.accentSoft,
                borderColor: colors.border,
                borderRadius: 20,
                borderWidth: 1,
                height: 40,
                justifyContent: 'center',
                width: 40,
              }}
            >
              <ShieldCheck color={colors.accent} size={20} strokeWidth={2.2} />
            </View>
          ) : (
            // Every QoreChain tx moves or spends QOR (fees are uqor), so QOR is
            // the right default icon — only a genuinely different token changes
            // it. The row TITLE carries what the tx actually was.
            <TokenIcon symbol={item.symbol || 'QOR'} size={40} />
          )}
          <View
            style={{
              alignItems: 'center',
              backgroundColor: colors.card,
              borderColor: colors.border,
              borderRadius: 9,
              borderWidth: 1,
              bottom: -3,
              height: 18,
              justifyContent: 'center',
              position: 'absolute',
              right: -3,
              width: 18,
            }}
          >
            <DirectionIcon color={securityEvent || stakingEvent && !rewardClaim ? colors.accent : outgoing ? colors.muted : colors.positive} size={11} strokeWidth={2.6} />
          </View>
        </View>
      }
      title={t(item.title)}
      sub={item.swap?.outputSymbol ? `${item.symbol} → ${item.swap.outputSymbol} · ${t(item.status)}` : t(item.status)}
      trailing={(
        <View style={{ alignItems: 'flex-end', marginLeft: 10 }}>
          <Text
            style={{
              color: item.amount ? (rewardClaim ? colors.positive : colors.text) : colors.subtle,
              fontFamily: item.amount ? fonts.displaySemi : fonts.monoRegular,
              fontSize: item.amount ? 13.5 : 11.5,
              fontVariant: ['tabular-nums'],
            }}
          >
            {amountLabel}
          </Text>
          {!!timestampLabel && (
            <Text style={{ color: colors.subtle, fontSize: 8, fontVariant: ['tabular-nums'], marginTop: 3 }}>
              {timestampLabel}
            </Text>
          )}
        </View>
      )}
      onPress={onPress}
    />
  );
}

function ActivityLoadingRows({ count = 4 }: { count?: number }) {
  const { colors } = useTheme();
  const opacity = useRef(new Animated.Value(0.48)).current;

  useEffect(() => {
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.9, duration: 650, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.48, duration: 650, useNativeDriver: true }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [opacity]);

  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <View
          key={index}
          style={{
            alignItems: 'center',
            borderTopColor: colors.borderSoft,
            borderTopWidth: index ? 1 : 0,
            flexDirection: 'row',
            gap: 12,
            paddingHorizontal: spacing.cardPad,
            paddingVertical: 14,
          }}
        >
          <Animated.View style={{ backgroundColor: colors.borderSoft, borderRadius: 20, height: 40, opacity, width: 40 }} />
          <View style={{ flex: 1, gap: 7 }}>
            <Animated.View style={{ backgroundColor: colors.borderSoft, borderRadius: 6, height: 14, opacity, width: '48%' }} />
            <Animated.View style={{ backgroundColor: colors.borderSoft, borderRadius: 5, height: 11, opacity, width: '31%' }} />
          </View>
          <View style={{ alignItems: 'flex-end', gap: 7, width: 88 }}>
            <Animated.View style={{ backgroundColor: colors.borderSoft, borderRadius: 6, height: 14, opacity, width: 76 }} />
            <Animated.View style={{ backgroundColor: colors.borderSoft, borderRadius: 5, height: 10, opacity, width: 62 }} />
          </View>
        </View>
      ))}
    </>
  );
}

function ActivityErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <View style={{ gap: 12, padding: spacing.cardPad }}>
      <Notice text={message} tone="error" />
      <Button label="Try again" small variant="secondary" onPress={onRetry} />
    </View>
  );
}

export function AllActivityScreen({ wallet, activity: initialActivity, selectedNetwork, onOpenBrowser }: any) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const nav = useNav();
  const [refreshKey, setRefreshKey] = useState(0);
  // Self-fetch so pull-to-refresh has something to reload; the pushed-in
  // snapshot seeds the first paint via the hook's cache.
  const { activity: fetched, hydrated, error } = useWalletActivity(wallet, selectedNetwork, refreshKey);
  const activity = wallet ? fetched : initialActivity || [];
  const refresh = usePullRefresh(() => setRefreshKey((key) => key + 1));
  return (
    <PushedScreen title={t('Activity')} onBack={nav.pop} refreshControl={wallet ? refresh : undefined}>
      <Card pad={false}>
        {activity.length === 0 ? (
          !hydrated ? (
            <ActivityLoadingRows />
          ) : error ? (
            <ActivityErrorState message={error} onRetry={() => setRefreshKey((key) => key + 1)} />
          ) : (
            <EmptyState
              icon={<Wallet color={colors.accent} size={22} strokeWidth={2} />}
              title="No activity yet"
              body="Your transactions appear here as soon as you send, receive, swap, or stake."
            />
          )
        ) : (
          activity.map((item: any, index: number) => (
            <ActivityRow
              key={item.hash || index}
              item={item}
              first={index === 0}
              onPress={() =>
                nav.push(<TransactionDetailScreen item={item} wallet={wallet} selectedNetwork={selectedNetwork} onOpenBrowser={onOpenBrowser} />)
              }
            />
          ))
        )}
      </Card>
    </PushedScreen>
  );
}

export function TokenDetailScreen({ token: initialToken, wallet, selectedNetwork, onSend, onReceive, onSwap }: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const [refreshKey, setRefreshKey] = useState(0);
  // Pull-to-refresh re-fetches balances/price; falls back to the snapshot.
  const { tokens, hydrated: assetsHydrated } = useWalletAssets(wallet, selectedNetwork, refreshKey);
  const token = (selectedNetwork && tokens.find((row: any) => row.denom === initialToken.denom)) || initialToken;
  const refresh = usePullRefresh(() => setRefreshKey((key) => key + 1));
  const address = wallet.accounts.native.address;
  const rawMarketChange = token?.change24h;
  const marketChange = rawMarketChange == null || rawMarketChange === '' ? null : Number(rawMarketChange);
  const marketChangeColor = marketChange == null || !Number.isFinite(marketChange) || marketChange === 0
    ? colors.subtle
    : marketChange > 0
      ? colors.positive
      : colors.negative;

  return (
    <PushedScreen
      title={token.name || token.symbol}
      onBack={nav.pop}
      refreshControl={selectedNetwork ? refresh : undefined}
      footer={
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Button label="Send" onPress={onSend} />
          </View>
          <View style={{ flex: 1 }}>
            <Button label="Receive" variant="secondary" onPress={onReceive} />
          </View>
          {!!onSwap && (
            <View style={{ flex: 1 }}>
              <Button label="Swap" variant="secondary" onPress={onSwap} />
            </View>
          )}
        </View>
      }
    >
      <Card eyebrow="Balance" eyebrowRight={<Pill label="Native" />}>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
          <TokenIcon symbol={token.symbol} size={48} />
          <View style={{ flex: 1 }}>
            {assetsHydrated ? (
              <>
                <AmountText size={30}>{`${token.balanceDisplay || formatAmountDisplay(token.balance)} ${token.symbol}`}</AmountText>
                <Text style={{ color: colors.subtle, fontSize: 13, marginTop: 4 }}>
                  {token.usdValue || '$0.00'}
                </Text>
              </>
            ) : (
              <View style={{ gap: 9 }}>
                <MarketShimmer width="68%" height={27} />
                <MarketShimmer width={82} height={11} />
              </View>
            )}
          </View>
        </View>
      </Card>

      <SectionHeader title="Market" />
      <Card pad={false}>
        <View style={{ paddingHorizontal: spacing.cardPad }}>
          {/* Real AMM-derived price when a pool exists; honest otherwise. */}
           <KeyValue
             first
             label={selectedNetwork === 'testnet' && token.denom === 'uqor' ? 'Mainnet reference price' : 'Price'}
             value={assetsHydrated
               ? token.priceDetailLabel || (token.priceLabel && token.priceLabel !== 'No price' ? token.priceLabel : 'Not available')
               : <MarketShimmer width={84} />}
           />
           <KeyValue label="Market cap" value={assetsHydrated ? formatUsdCompact(token.marketCapUsd) : <MarketShimmer width={84} />} />
           <KeyValue label="Fully diluted valuation" value={assetsHydrated ? formatUsdCompact(token.fullyDilutedValuationUsd) : <MarketShimmer width={84} />} />
           <KeyValue label="Circulating supply" value={assetsHydrated ? formatTokenSupply(token.circulatingSupply, token.symbol) : <MarketShimmer width={84} />} />
           <KeyValue
             label="24h change"
             value={assetsHydrated ? formatPercent(token.change24h) : <MarketShimmer width={84} />}
             valueColor={assetsHydrated ? marketChangeColor : undefined}
           />
        </View>
      </Card>

      <SectionHeader title="Token info" />
      <Card pad={false}>
        <View style={{ paddingHorizontal: spacing.cardPad }}>
          <KeyValue first label="Network" value="Native" />
          <KeyValue label="Denom" value={token.denom} mono />
          <KeyValue
            label="Address"
            value={shortAddress(address, 12, 10)}
            mono
            onPress={() => Clipboard.setStringAsync(address)}
          />
        </View>
      </Card>
    </PushedScreen>
  );
}

export function TransactionDetailScreen({ item: initialItem, wallet, selectedNetwork, onOpenBrowser }: any) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const nav = useNav();
  const [copied, setCopied] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const network = getNetworkConfig(selectedNetwork);
  // Pull-to-refresh re-reads the activity so a pending tx's status updates
  // here without leaving the screen; falls back to the pushed-in snapshot.
  const { activity } = useWalletActivity(wallet, selectedNetwork, refreshKey);
  const item =
    (wallet && activity.find((row: any) => (row.hash && row.hash === initialItem.hash) || (row.id && row.id === initialItem.id))) || initialItem;
  const refresh = usePullRefresh(() => setRefreshKey((key) => key + 1));
  // Status drives the pill tone: settled → positive, failed/rejected →
  // negative, everything still in-flight → neutral (pending).
  const status = item.status || 'Pending';
  const failed = /fail|error|reject|declin|revert/i.test(status);
  const confirmed = !failed && /confirm|success|complete|settled/i.test(status);
  const statusTone = failed ? 'negative' : confirmed ? 'positive' : 'neutral';
  const transactionType = item.transactionType || item.title || 'Transaction';
  // Local placeholders do not identify an on-chain transaction. Any other hash,
  // including a failed transaction hash, remains useful in the explorer.
  const hasRealHash = Boolean(item.hash) && !String(item.hash).startsWith('local_');

  const copy = async (label: string, value: string) => {
    await Clipboard.setStringAsync(value);
    setCopied(label);
    setTimeout(() => setCopied(''), 2000);
  };

  const openExplorer = () => {
    if (!item.explorerUrl) return;
    nav.popAll();
    onOpenBrowser?.(item.explorerUrl);
  };

  return (
    <PushedScreen
      title={t(item.title || 'Transaction')}
      onBack={nav.pop}
      refreshControl={wallet ? refresh : undefined}
      footer={
        <>
          {hasRealHash && (
            <Button
              label={copied === 'hash' ? t('Hash copied') : t('Copy transaction hash')}
              onPress={() => copy('hash', item.hash)}
            />
          )}
          {hasRealHash && !!item.explorerUrl && (
            <Button
              label="Open in browser"
              variant="secondary"
              onPress={openExplorer}
            />
          )}
        </>
      }
    >
      <Card eyebrow={t('Status')} eyebrowRight={<Pill label={t(status)} tone={statusTone} />}>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 12 }}>
          <TokenIcon symbol={item.symbol || 'QOR'} size={44} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 18 }}>
              {t(item.title || 'Transaction')}
            </Text>
            {!!item.height && (
              <Text style={{ color: colors.subtle, fontSize: 13, marginTop: 5 }}>
                Included in block {item.height}
              </Text>
            )}
          </View>
        </View>
      </Card>

      {/* Own card: "(7)" next to the status pill reads like a count. */}
      {!!item.errorCode && (
        <>
          <SectionHeader title={t('Error')} />
          <Card pad={false}>
            <View style={{ paddingHorizontal: spacing.cardPad }}>
              <KeyValue first label={t('Error code')} value={String(item.errorCode)} />
            </View>
          </Card>
        </>
      )}

      <SectionHeader title={t('Details')} />
      <Card pad={false}>
        <View style={{ paddingHorizontal: spacing.cardPad }}>
          <KeyValue first label="Transaction type" value={t(transactionType)} />
          {!!item.description && (
            <KeyValue label={t('Security')} value={t('Quantum key registered')} />
          )}
          {!!item.amount && (
            <KeyValue label={item.kind === 'swap' ? 'Swap input' : t('Amount')} value={`${item.kind === 'swap' ? item.amount : formatAmountDisplay(item.amount).replace(/\.00$/, '')} ${item.symbol || ''}`.trim()} />
          )}
          {item.swap && <>
            <KeyValue label="Output token" value={item.swap.outputSymbol} />
            {!!item.swap.received && <KeyValue label="Received" value={item.swap.received + ' ' + item.swap.outputSymbol} />}
            {!!item.swap.minimum && <KeyValue label="Minimum received" value={item.swap.minimum + ' ' + item.swap.outputSymbol} />}
            {!!item.swap.serviceFee && <KeyValue label="AEGIS fee" value={item.swap.serviceFee + ' ' + item.symbol} />}
            {!!item.swap.networkFee && <KeyValue label="Network fee" value={item.swap.networkFee} />}
            {!!item.swap.poolId && <KeyValue label="QoreChain AMM pool" value={'#' + item.swap.poolId} />}
          </>}
          {!!item.validatorAddress && (
            <KeyValue
              label={item.destinationValidatorAddress ? 'From validator' : 'Validator'}
              value={shortAddress(item.validatorAddress, 12, 10)}
              mono
              onPress={() => copy('validator', item.validatorAddress)}
            />
          )}
          {!!item.destinationValidatorAddress && (
            <KeyValue
              label="To validator"
              value={shortAddress(item.destinationValidatorAddress, 12, 10)}
              mono
              onPress={() => copy('destinationValidator', item.destinationValidatorAddress)}
            />
          )}
          {!!item.counterparty && (
            <KeyValue
              label={item.kind === 'receive' ? t('From') : t('To')}
              value={shortAddress(item.counterparty, 12, 10)}
              mono
              onPress={() => copy('counterparty', item.counterparty)}
            />
          )}
          {hasRealHash && (
            <KeyValue
              label={t('Hash')}
              value={shortAddress(item.hash, 12, 10)}
              mono
              onPress={openExplorer}
            />
          )}
          {!!item.height && <KeyValue label={t('Block')} value={String(item.height)} mono />}
          {!!formatTransactionTimestamp(item.timestamp) && (
            <KeyValue label={t('Time')} value={formatTransactionTimestamp(item.timestamp)} />
          )}
          <KeyValue label="Network" value={network.shortName} />
          {hasRealHash && !!item.explorerUrl && (
            <KeyValue
              label="Explorer"
              value={item.explorerUrl}
              mono
              onPress={openExplorer}
            />
          )}
        </View>
      </Card>
    </PushedScreen>
  );
}

export function SendScreen({ wallet, auth, tokens = [], initialToken, selectedNetwork, onDone }: any) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const nav = useNav();
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [memo, setMemo] = useState('');
  const sendableTokens = tokens.filter(isNativeToken);
  const [asset, setAsset] = useState(isNativeToken(initialToken) ? initialToken : sendableTokens[0] || defaultTokens[0]);
  const [assetPickerOpen, setAssetPickerOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(false);
  const amountGlow = useFocusGlow();
  const recipientGlow = useFocusGlow();
  const [error, setError] = useState('');
  const [feeReserve, setFeeReserve] = useState(nativeTransferFeeReserve(selectedNetwork));
  const recipientValue = recipient.trim();
  const recipientUnsupported = Boolean(recipientValue) && !isValidWalletAddress(recipientValue);

  useEffect(() => {
    let active = true;
    transactionFeeReserve(wallet, selectedNetwork, 700000).then((value) => { if (active) setFeeReserve(value); }).catch(() => {});
    return () => { active = false; };
  }, [wallet.mnemonic, wallet.derivationType, wallet.accountIndex, selectedNetwork]);

  const amountNumber = Number.parseFloat(amount || '0');
  const balanceNumber = Number.parseFloat(asset.balance || '0');
  const amountValid = Number.isFinite(amountNumber) && amountNumber > 0;
  const insufficient = amountValid && amountNumber > balanceNumber;
  const maxNativeSendable = asset.denom === 'uqor'
    ? Math.max(0, balanceNumber - Number.parseFloat(feeReserve || '0')).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
    : null;
  const qorForFees = tokens.find((token: any) => token.denom === 'uqor');
  const feeReserveInsufficient = amountValid && (
    asset.denom === 'uqor'
      ? !Number.isFinite(Number.parseFloat(maxNativeSendable || '')) || amountNumber > Number.parseFloat(maxNativeSendable || '0')
      : !qorForFees || Number.parseFloat(String(qorForFees.balance || '0')) < Number.parseFloat(feeReserve)
  );
  const blockedByBalance = insufficient || feeReserveInsufficient;

  const review = () => {
    // Dismiss the keyboard so it doesn't linger over the pushed review screen.
    Keyboard.dismiss();
    setError('');
    if (!amountValid) {
      setError('Enter an amount to send.');
      return;
    }
    if (feeReserveInsufficient) {
      setError(
        asset.denom === 'uqor'
          ? `Insufficient QOR after reserving network fees. Available to send: ${maxNativeSendable} QOR.`
          : `Insufficient QOR for network fees. Required reserve: ${feeReserve} QOR.`,
      );
      return;
    }
    if (insufficient) {
      setError(`Insufficient ${asset.symbol} balance. Available: ${asset.balance} ${asset.symbol}.`);
      return;
    }
    if (!recipient.trim()) {
      setError('Enter a recipient address.');
      return;
    }
    if (!isValidWalletAddress(recipient)) {
      setError('Unsupported address format.');
      return;
    }
    try {
      const preview = composeTokenTransfer({
        wallet,
        token: asset,
        toAddress: recipient,
        amount,
        networkKey: selectedNetwork,
        memo,
      });
      nav.push(
        <SendReviewScreen
          wallet={wallet}
          auth={auth}
          asset={asset}
          amount={amount}
          recipient={recipient}
          memo={memo}
          preview={preview}
          selectedNetwork={selectedNetwork}
          onDone={onDone || nav.popAll}
        />,
      );
    } catch (caught: any) {
      setError(caught?.message || 'Check the recipient and amount.');
    }
  };

  return (
    <PushedScreen
      title={t('Send')}
      onBack={nav.pop}
      footer={
        <Button
          label={feeReserveInsufficient ? 'Insufficient QOR for fees' : insufficient ? `${t('Insufficient balance')} · ${asset.symbol}` : t('Review transaction')}
          onPress={review}
          disabled={blockedByBalance || !amountValid || !recipientValue || recipientUnsupported}
        />
      }
    >
      <Card onPress={() => setAssetPickerOpen(true)}>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 12 }}>
          <TokenIcon symbol={asset.symbol} size={40} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 16 }}>
              {asset.symbol}
            </Text>
            <Text style={{ color: colors.subtle, fontSize: 12.5, marginTop: 3 }}>
              {t('Available')}: {asset.balanceDisplay || formatAmountDisplay(asset.balance)} {asset.symbol}
            </Text>
          </View>
          <Text style={{ color: colors.subtle, fontFamily: fonts.mono, fontSize: 12 }}>{'>'}</Text>
        </View>
      </Card>

      <SectionHeader title={t('Amount')} />
      <Card style={amountGlow.style}>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 12 }}>
          <TextInput
            style={{
              color: blockedByBalance ? colors.negative : colors.text,
              flex: 1,
              fontFamily: fonts.display,
              fontSize: 34,
              letterSpacing: -0.5,
              minHeight: 56,
              padding: 0,
              textAlignVertical: 'center',
            }}
            {...amountGlow.inputProps}
            value={amount}
            onChangeText={(next) => {
              setAmount(next);
              setError('');
            }}
            placeholder="0.00"
            placeholderTextColor={colors.faint}
            keyboardType="decimal-pad"
          />
          <Pressable
            onPress={() => {
              setAmount(asset.denom === 'uqor' ? maxSendableQor(asset.balance || '0', selectedNetwork) : asset.balance || '0');
              setError('');
            }}
            style={({ pressed }) => ({
              backgroundColor: colors.accentSoft,
              borderRadius: 8,
              opacity: pressed ? 0.7 : 1,
              paddingHorizontal: 12,
              paddingVertical: 7,
            })}
          >
            <Text style={{ color: colors.accent, fontFamily: fonts.mono, fontSize: 11, letterSpacing: 1 }}>
              MAX
            </Text>
          </Pressable>
        </View>
        {insufficient && (
          <Text style={{ color: colors.negative, fontSize: 12.5, marginTop: 8 }}>
            {t('Exceeds your balance of')} {asset.balanceDisplay || formatAmountDisplay(asset.balance)} {asset.symbol}.
          </Text>
        )}
        {feeReserveInsufficient && (
          <Text style={{ color: colors.negative, fontSize: 12.5, marginTop: 8 }}>
            {asset.denom === 'uqor'
              ? `Reserve ~${feeReserve} QOR for network fees. Available to send: ${maxNativeSendable} QOR.`
              : `Insufficient QOR for network fees. Required reserve: ${feeReserve} QOR. Available: ${qorForFees?.balanceDisplay || qorForFees?.balance || '0'} QOR.`}
          </Text>
        )}
      </Card>

      <SectionHeader title={t('Recipient')} />
      <Card style={recipientGlow.style}>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 10 }}>
          <TextInput
            style={{
              color: colors.text,
              flex: 1,
              fontFamily: fonts.monoRegular,
              fontSize: 12,
              minHeight: 48,
              padding: 0,
              textAlignVertical: 'center',
            }}
            {...recipientGlow.inputProps}
            value={recipient}
            onChangeText={(next) => {
              setRecipient(next);
              setError('');
            }}
            placeholder="qor1… address"
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <IconBtn size={38} onPress={() => setContactsOpen(true)}>
            <BookUser color={colors.accent} size={18} strokeWidth={2.2} />
          </IconBtn>
          <IconBtn size={38} onPress={() => setScannerOpen(true)}>
            <QrCode color={colors.accent} size={18} strokeWidth={2.2} />
          </IconBtn>
        </View>
      </Card>
      {recipientUnsupported && (
        <Text style={{ color: colors.negative, fontSize: 12.5, marginTop: 8 }}>
          Unsupported address format.
        </Text>
      )}

      <SectionHeader title={`${t('Memo')} (${t('optional')})`} />
      <Card>
        {/* Same TextInput setup as the recipient field — one known-good text
            control, no new keyboard/focus behavior to debug. */}
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 10 }}>
          <TextInput
            style={{
              color: colors.text,
              flex: 1,
              fontFamily: fonts.monoRegular,
              fontSize: 13,
              minHeight: 48,
              padding: 0,
              textAlignVertical: 'center',
            }}
            value={memo}
            onChangeText={(next) => {
              setMemo(next.slice(0, 256));
              setError('');
            }}
            placeholder={t('Add an on-chain note')}
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </View>
      </Card>

      {!!error && (
        <View style={{ marginTop: 14 }}>
          <Notice text={error} tone="error" />
        </View>
      )}

      <TokenSelectSheet
        visible={assetPickerOpen}
        onClose={() => setAssetPickerOpen(false)}
        tokens={sendableTokens}
        onSelect={(next) => {
          setAsset(next);
          setError('');
        }}
      />
      <ScannerModal
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onUse={(value: string) => {
          setRecipient(value);
          setScannerOpen(false);
        }}
      />
      <ContactPickerSheet
        visible={contactsOpen}
        onClose={() => setContactsOpen(false)}
        onSelect={(contact: any) => {
          setRecipient(contact.address);
          setError('');
        }}
      />
    </PushedScreen>
  );
}

export function SendReviewScreen({ wallet, auth, asset, amount, recipient, memo = '', preview, selectedNetwork, onDone }: any) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const nav = useNav();
  const [status, setStatus] = useState<'review' | 'pending' | 'success' | 'failed'>('review');
  const [authOpen, setAuthOpen] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [saveContactOpen, setSaveContactOpen] = useState(false);
  const [isKnownContact, setIsKnownContact] = useState(true);

  // Offer "save to contacts" on success only for addresses we don't know yet.
  useEffect(() => {
    if (!result) return;
    getContacts()
      .then((list) => setIsKnownContact(list.some((contact: any) => contact.address === recipient)))
      .catch(() => {});
  }, [result]);

  const submitTransfer = async () => {
    setError('');
    // Show the pending state immediately after auth; the broadcast waits for
    // the on-chain commit, then flips to success or failed.
    setStatus('pending');
    // Track locally so this send appears in Activity as pending → success/failed
    // even if it fails at broadcast (and so never reaches on-chain history).
    const localId = `local_${Date.now()}`;
    const address = wallet.accounts?.native?.address;
    recordLocalTx(selectedNetwork, address, {
      id: localId,
      kind: 'send',
      title: 'Sent',
      symbol: asset.symbol,
      amount,
      counterparty: recipient,
      status: 'Pending',
    }).catch(() => {});
    // Let the pending panel actually PAINT before the CPU-heavy PQC signing
    // blocks the JS thread — otherwise "pending" only appears seconds later,
    // when signing finishes, and looks like a freeze.
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      const res = await submitTokenTransfer({
        mnemonic: wallet.mnemonic,
        derivationType: wallet.derivationType,
        accountIndex: wallet.accountIndex,
        token: asset,
        toAddress: recipient,
        amount,
        networkKey: selectedNetwork,
        memo,
      });
      setResult(res);
      setStatus('success');
      updateLocalTx(selectedNetwork, address, localId, {
        status: 'Success',
        hash: res?.txHash,
        explorerUrl: res?.explorerUrl,
      }).catch(() => {});
    } catch (caught: any) {
      setError(caught?.message || 'Transfer broadcast failed.');
      setStatus('failed');
      updateLocalTx(selectedNetwork, address, localId, { status: 'Failed' }).catch(() => {});
    }
  };

  const title =
    status === 'success'
      ? t('Transfer sent')
      : status === 'failed'
        ? t('Transfer failed')
        : status === 'pending'
          ? t('Transaction pending')
          : t('Review');

  return (
    <PushedScreen
      title={title}
      onBack={status === 'pending' || status === 'success' ? onDone : nav.pop}
      footer={
        status === 'success' ? (
          <>
            {!isKnownContact && (
              <Button
                label={t('Save recipient to contacts')}
                variant="secondary"
                onPress={() => setSaveContactOpen(true)}
              />
            )}
            <Button label={t('Done')} onPress={onDone} />
          </>
        ) : status === 'pending' ? (
          // The transfer keeps confirming in the background; Done just leaves.
          <Button label={t('Done')} onPress={onDone} />
        ) : status === 'failed' ? (
          <>
            <Button label={t('Try again')} onPress={() => setStatus('review')} />
            <Button label={t('Back')} variant="secondary" onPress={nav.pop} />
          </>
        ) : (
          <Button label={t('Confirm transfer')} onPress={() => setAuthOpen(true)} />
        )
      }
    >
      {status !== 'review' ? (
        <TransferResultPanel
          status={status}
          amount={amount}
          symbol={asset.symbol}
          recipient={recipient}
          errorText={error}
          txHash={result?.txHash}
          explorerUrl={result?.explorerUrl}
          network={result?.network}
        />
      ) : (
        <>
          <Card>
            <View style={{ alignItems: 'center', paddingVertical: 8 }}>
              <TokenIcon symbol={asset.symbol} size={44} />
              <AmountText size={30} style={{ marginTop: 12 }}>
                {`${amount} ${asset.symbol}`}
              </AmountText>
              <Text style={{ color: colors.subtle, fontSize: 13, marginTop: 6 }}>
                to {shortAddress(recipient, 10, 8)}
              </Text>
            </View>
          </Card>

          <SectionHeader title={t('Details')} />
          <Card pad={false}>
            <View style={{ paddingHorizontal: spacing.cardPad }}>
              <KeyValue first label={t('Asset')} value={asset.symbol} />
              <KeyValue label={t('Recipient')} value={recipient} mono />
              <KeyValue label="Lane" value={preview.kind} />
              <KeyValue label="Network" value={getNetworkConfig(selectedNetwork).shortName} />
            </View>
          </Card>
        </>
      )}

      <AuthGateModal
        visible={authOpen}
        auth={auth}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={() => {
          setAuthOpen(false);
          submitTransfer();
        }}
      />
      <SaveContactSheet
        visible={saveContactOpen}
        onClose={() => setSaveContactOpen(false)}
        address={recipient}
        onSaved={() => setIsKnownContact(true)}
      />
    </PushedScreen>
  );
}

export function TransferResultPanel({ status, amount, symbol, recipient, description, errorText, txHash, explorerUrl, network }: any) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const success = status === 'success';
  const pending = status === 'pending';
  return (
    <View>
      <View style={{ alignItems: 'center', marginBottom: 22, marginTop: 24 }}>
        {pending ? (
          <Clock color={colors.warning} size={52} strokeWidth={1.6} />
        ) : success ? (
          <CheckCircle2 color={colors.positive} size={52} strokeWidth={1.6} />
        ) : (
          <XCircle color={colors.negative} size={52} strokeWidth={1.6} />
        )}
        <AmountText size={26} style={{ marginTop: 16 }}>
          {`${amount} ${symbol}`}
        </AmountText>
        <Text style={{ color: colors.subtle, fontSize: 13, lineHeight: 19, marginTop: 8, textAlign: 'center' }}>
          {description || (pending
            ? `Sending to ${shortAddress(recipient, 10, 8)} — confirming on-chain…`
            : success
              ? `Sent to ${shortAddress(recipient, 10, 8)}`
              : errorText || 'The transfer could not be broadcast.')}
        </Text>
      </View>
      {(success || pending) && (
        <Card pad={false}>
          <View style={{ paddingHorizontal: spacing.cardPad }}>
            <KeyValue first label={t('Status')} value={pending ? t('Pending') : t('Confirmed')} />
            {!!network && <KeyValue label="Network" value={network} />}
            {!!txHash && (
              <KeyValue
                label={t('Tx hash')}
                value={shortAddress(txHash, 12, 10)}
                mono
                onPress={() => Clipboard.setStringAsync(txHash)}
              />
            )}
            {!!explorerUrl && (
              <KeyValue
                label="Explorer"
                value={explorerUrl}
                mono
                onPress={() => Clipboard.setStringAsync(explorerUrl)}
              />
            )}
          </View>
        </Card>
      )}
    </View>
  );
}

function NftGrid({ nfts, hydrated, onOpen }: any) {
  const { colors } = useTheme();
  if (nfts.length === 0) {
    return (
      <View style={{ marginTop: 12 }}>
        <Card pad={false}>
          {!hydrated ? (
            <EmptyState title="Loading NFTs…" />
          ) : (
            <EmptyState
              icon={<ImageIcon color={colors.accent} size={22} strokeWidth={2} />}
              title="No NFTs yet"
              body="Collectibles sent to your native address appear here automatically."
            />
          )}
        </Card>
      </View>
    );
  }
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 12 }}>
      {nfts.map((nft: any) => (
        <Pressable
          key={`${nft.classId}-${nft.id}`}
          onPress={() => onOpen(nft)}
          style={({ pressed }) => ({
            backgroundColor: pressed ? colors.cardPressed : colors.card,
            borderColor: colors.border,
            borderRadius: spacing.radiusSm + 2,
            borderWidth: 1,
            overflow: 'hidden',
            width: '47.8%',
          })}
        >
          <NftImage uri={nft.uri} />
          <View style={{ padding: 12 }}>
            <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 13.5 }} numberOfLines={1}>
              {nft.name}
            </Text>
            <Text style={{ color: colors.subtle, fontFamily: fonts.monoRegular, fontSize: 11, marginTop: 3 }} numberOfLines={1}>
              {nft.classId}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}

function NftImage({ uri, height = 140 }: any) {
  const { colors } = useTheme();
  const [failed, setFailed] = useState(false);
  if (!uri || failed) {
    return (
      <View style={{ alignItems: 'center', backgroundColor: colors.surface, height, justifyContent: 'center' }}>
        <ImageIcon color={colors.faint} size={30} strokeWidth={1.6} />
      </View>
    );
  }
  return (
    <Image
      source={{ uri }}
      style={{ backgroundColor: colors.surface, height, width: '100%' }}
      resizeMode="cover"
      onError={() => setFailed(true)}
    />
  );
}

export function NftDetailScreen({ nft, wallet, auth, selectedNetwork, onDone }: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const [recipient, setRecipient] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');

  const submit = async () => {
    setError('');
    setSubmitting(true);
    try {
      setResult(
        await submitNftTransfer({
          mnemonic: wallet.mnemonic,
          derivationType: wallet.derivationType,
          accountIndex: wallet.accountIndex,
          classId: nft.classId,
          id: nft.id,
          toAddress: recipient,
          networkKey: selectedNetwork,
        }),
      );
    } catch (caught: any) {
      setError(caught?.message || 'NFT transfer failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <PushedScreen
      title={result ? 'NFT sent' : nft.name}
      onBack={result ? onDone : nav.pop}
      footer={
        result ? (
          <Button label="Done" onPress={onDone} />
        ) : (
          <Button
            label={submitting ? 'Sending…' : 'Send NFT'}
            onPress={() => setAuthOpen(true)}
            disabled={submitting || !recipient.trim()}
            loading={submitting}
          />
        )
      }
    >
      {result ? (
        <View style={{ alignItems: 'center', marginTop: 24 }}>
          <CheckCircle2 color={colors.positive} size={52} strokeWidth={1.6} />
          <Text style={{ color: colors.text, fontFamily: fonts.display, fontSize: 20, marginTop: 14 }}>
            {nft.name} sent
          </Text>
          <Text style={{ color: colors.subtle, fontSize: 13, marginTop: 6, textAlign: 'center' }}>
            Sent to {shortAddress(recipient, 10, 8)}
          </Text>
          {!!result.txHash && (
            <Pressable
              onPress={() => Clipboard.setStringAsync(result.txHash)}
              style={({ pressed }) => [{ marginTop: 10 }, pressed && { opacity: 0.7 }]}
            >
              <Text style={{ color: colors.accent, fontFamily: fonts.monoRegular, fontSize: 12 }}>
                {shortAddress(result.txHash, 12, 10)}
              </Text>
            </Pressable>
          )}
        </View>
      ) : (
        <>
          <Card pad={false}>
            <NftImage uri={nft.uri} height={220} />
            <View style={{ paddingHorizontal: spacing.cardPad }}>
              <KeyValue first label="Collection" value={nft.classId} mono />
              <KeyValue label="Token ID" value={String(nft.id)} mono />
              {!!nft.uri && (
                <KeyValue label="URI" value={nft.uri} mono onPress={() => Clipboard.setStringAsync(nft.uri)} />
              )}
            </View>
          </Card>

          <SectionHeader title="Send to" />
          <Card>
            <View style={{ alignItems: 'center', flexDirection: 'row', gap: 10 }}>
              <TextInput
                style={{ color: colors.text, flex: 1, fontFamily: fonts.monoRegular, fontSize: 13, padding: 0 }}
                value={recipient}
                onChangeText={setRecipient}
                placeholder="qor1… recipient address"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <IconBtn size={38} onPress={() => setScannerOpen(true)}>
                <QrCode color={colors.accent} size={18} strokeWidth={2.2} />
              </IconBtn>
            </View>
          </Card>

          {!!error && (
            <View style={{ marginTop: 14 }}>
              <Notice text={error} tone="error" />
            </View>
          )}
        </>
      )}

      <ScannerModal
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onUse={(value: string) => {
          setRecipient(value);
          setScannerOpen(false);
        }}
      />
      <AuthGateModal
        visible={authOpen}
        auth={auth}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={() => {
          setAuthOpen(false);
          submit();
        }}
      />
    </PushedScreen>
  );
}

export function ImportTokenScreen({ selectedNetwork, onDone }: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const [denom, setDenom] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [found, setFound] = useState<any>(null);
  const [added, setAdded] = useState(false);

  const lookUp = async () => {
    setError('');
    setFound(null);
    setBusy(true);
    try {
      const token = await lookupDenom(denom, selectedNetwork);
      if (!token.exists) {
        setError(`No token with denom "${token.denom}" was found on this network.`);
      } else {
        setFound(token);
      }
    } catch (caught: any) {
      setError(caught?.message || 'Could not look up that denom.');
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (!found) return;
    setBusy(true);
    try {
      await saveImportedToken(selectedNetwork, {
        symbol: found.symbol,
        name: found.name,
        denom: found.denom,
        decimals: found.decimals,
        vm: 'Native',
        tag: 'Imported',
        addressModes: ['Native'],
        balance: '0',
        priceLabel: 'No price',
        usdValue: '$0.00',
      });
      setAdded(true);
    } catch (caught: any) {
      setError(caught?.message || 'Could not save the token.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <PushedScreen
      title="Import token"
      onBack={added ? onDone : nav.pop}
      footer={
        added ? (
          <Button label="Done" onPress={onDone} />
        ) : found ? (
          <Button label={busy ? 'Adding…' : `Add ${found.symbol}`} onPress={add} disabled={busy} loading={busy} />
        ) : (
          <Button
            label={busy ? 'Looking up…' : 'Look up token'}
            onPress={lookUp}
            disabled={busy || !denom.trim()}
            loading={busy}
          />
        )
      }
    >
      {added ? (
        <View style={{ alignItems: 'center', marginTop: 32 }}>
          <CheckCircle2 color={colors.positive} size={52} strokeWidth={1.6} />
          <Text style={{ color: colors.text, fontFamily: fonts.display, fontSize: 20, marginTop: 14 }}>
            {found.symbol} added
          </Text>
          <Text style={{ color: colors.subtle, fontSize: 13, lineHeight: 19, marginTop: 6, textAlign: 'center' }}>
            {found.name} now appears in your portfolio and send options.
          </Text>
        </View>
      ) : (
        <>
          <Text style={{ color: colors.subtle, fontSize: 13, lineHeight: 19, marginBottom: 14 }}>
            Native tokens you receive are detected automatically. Enter a native denom (for example, "qusdt").
          </Text>
          <Card>
            <TextInput
              style={{ color: colors.text, fontFamily: fonts.monoRegular, fontSize: 14, padding: 0 }}
              value={denom}
              onChangeText={(next) => {
                setDenom(next);
                setFound(null);
                setError('');
              }}
              placeholder="Native denom"
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              onSubmitEditing={lookUp}
              returnKeyType="search"
            />
          </Card>

          {!!error && (
            <View style={{ marginTop: 14 }}>
              <Notice text={error} tone="error" />
            </View>
          )}

          {!!found && (
            <>
              <SectionHeader title="Token found" />
              <Card pad={false}>
                <ListRow
                  first
                  leading={<TokenIcon symbol={found.symbol} />}
                  title={found.symbol}
                  sub={found.name}
                />
                <View style={{ paddingHorizontal: spacing.cardPad }}>
                  <KeyValue
                    label="Denom"
                    value={found.denom}
                    mono
                  />
                  <KeyValue label="Lane" value="Native" />
                  <KeyValue label="Decimals" value={String(found.decimals)} />
                </View>
              </Card>
            </>
          )}
        </>
      )}
    </PushedScreen>
  );
}

export function ReceiveSheet({ visible, onClose, wallet, token }: any) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (visible) {
      setCopied(false);
    }
  }, [visible]);

  const address = wallet.accounts.native.address;

  const copyAddress = async () => {
    await Clipboard.setStringAsync(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 3000);
  };

  return (
    <Sheet visible={visible} onClose={onClose}>
      <View style={{ alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 14 }}>
        <View>
          <Eyebrow>Receive</Eyebrow>
          <Text style={{ color: colors.text, fontFamily: fonts.display, fontSize: 20, marginTop: 3 }}>
            {token.symbol}
          </Text>
        </View>
        <IconBtn onPress={onClose} size={36}>
          <X color={colors.text} size={18} strokeWidth={2.2} />
        </IconBtn>
      </View>

      <View style={{ alignItems: 'center' }}>
        <Eyebrow style={{ marginBottom: 14 }}>QoreChain Native address</Eyebrow>
        <View style={{ backgroundColor: '#FFFFFF', borderRadius: 18, padding: 14 }}>
          <QRCode value={address} size={188} backgroundColor="#FFFFFF" color="#111008" />
        </View>
        <Text
          selectable
          style={{
            color: colors.text,
            fontFamily: fonts.monoRegular,
            fontSize: 12,
            lineHeight: 18,
            marginTop: 16,
            textAlign: 'center',
          }}
        >
          {address}
        </Text>
      </View>

      <View style={{ marginTop: 18 }}>
        <Button label={copied ? t('Copied!') : t('Copy address')} onPress={copyAddress} />
      </View>
    </Sheet>
  );
}

export function ScannerModal({ visible, onClose, onUse }: any) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState('');

  // Opening the scanner and the OS permission dialog can briefly background the
  // app — suppress the auto-lock so the user isn't kicked to the lock screen.
  useEffect(() => {
    if (visible) suppressAutoLock();
    else setScanned('');
  }, [visible]);

  const askPermission = () => {
    suppressAutoLock();
    requestPermission();
  };

  const handleScan = ({ data }: any) => {
    if (!scanned) setScanned(String(data || '').trim());
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={{ backgroundColor: colors.bg, flex: 1 }}>
        <SafeAreaView style={{ flex: 1 }} edges={['top', 'left', 'right']}>
          <View
            style={{
              alignItems: 'center',
              flexDirection: 'row',
              justifyContent: 'space-between',
              paddingHorizontal: spacing.screen,
              paddingVertical: 10,
            }}
          >
            <View>
              <Eyebrow>Scanner</Eyebrow>
              <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 18, marginTop: 2 }}>
                Scan QR code
              </Text>
            </View>
            <IconBtn onPress={onClose}>
              <X color={colors.text} size={20} strokeWidth={2.2} />
            </IconBtn>
          </View>
          {!permission?.granted ? (
            <View style={{ flex: 1, justifyContent: 'center', paddingHorizontal: spacing.screen }}>
              <Notice text="Camera permission is needed to scan wallet addresses." />
              <Button label="Allow camera" onPress={askPermission} />
            </View>
          ) : (
            <CameraView
              style={{ flex: 1 }}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={handleScan}
            />
          )}
          {!!scanned && (
            <View
              style={{
                paddingBottom: insets.bottom + 16,
                paddingHorizontal: spacing.screen,
                paddingTop: 14,
              }}
            >
              <Card eyebrow="Scanned address">
                <Text selectable style={{ color: colors.text, fontFamily: fonts.monoRegular, fontSize: 12.5, lineHeight: 19 }}>
                  {scanned}
                </Text>
              </Card>
              <View style={{ gap: 10, marginTop: 12 }}>
                <Button label="Use address" onPress={() => onUse(scanned)} />
                <Button label="Copy result" variant="secondary" onPress={() => Clipboard.setStringAsync(scanned)} />
              </View>
            </View>
          )}
        </SafeAreaView>
      </View>
    </Modal>
  );
}
