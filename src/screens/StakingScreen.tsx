import * as Clipboard from 'expo-clipboard';
import { CheckCircle2, Clock, ShieldCheck, XCircle } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { Animated, Keyboard, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { formatAmountDisplay } from '../format';
import { useWalletAssets } from '../hooks';
import { useNav } from '../nav';
import {
  fetchStakingOverview,
  fetchValidatorMetrics,
  shortAddress,
  submitStakingTransaction,
  transactionFeeReserve,
  type StakingTransactionAction,
} from '../qoreWallet';
import { useTheme } from '../ThemeContext';
import { fonts, spacing } from '../theme';
import {
  AmountText,
  Button,
  Card,
  EmptyState,
  Eyebrow,
  KeyValue,
  Notice,
  Pill,
  PushedScreen,
  Screen,
  SectionHeader,
  Sheet,
  TokenIcon,
  useFocusGlow,
  usePullRefresh,
} from '../ui';
import { recordLocalTx, updateLocalTx } from '../walletStorage';
import { AuthGateModal } from './AuthScreens';

const positiveAmount = (value: unknown) => Number.parseFloat(String(value || '0')) > 0;
const formatQorAmount = (value: unknown) => formatAmountDisplay(value as any).replace(/\.00$/, '');
const commissionLabel = (rate: number) => `${(rate * 100).toFixed(rate * 100 % 1 === 0 ? 0 : 2)}% commission`;
const minimumQorAmount = 0.000001;

function unstakeCompletionLabel(value: unknown) {
  const date = new Date(String(value || ''));
  if (Number.isNaN(date.getTime())) return 'Completion date unavailable';
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function unstakeCountdownLabel(value: unknown, now: number) {
  const completion = new Date(String(value || '')).getTime();
  if (!Number.isFinite(completion)) return 'Pending';
  const remaining = completion - now;
  if (remaining <= 0) return 'Ready to complete';
  const totalMinutes = Math.ceil(remaining / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h remaining`;
  if (hours > 0) return `${hours}h ${minutes}m remaining`;
  return `${minutes}m remaining`;
}

const transactionTitles: Record<StakingTransactionAction, string> = {
  delegate: 'Delegate QOR',
  undelegate: 'Unstake QOR',
  redelegate: 'Move stake',
  claim: 'Claim rewards',
  restake: 'Restake rewards',
};

const transactionTypeLabels: Record<StakingTransactionAction, string> = {
  delegate: 'Delegate',
  undelegate: 'Unstake',
  redelegate: 'Move stake',
  claim: 'Claim rewards',
  restake: 'Restake rewards',
};

const activityTitles: Record<StakingTransactionAction, string> = {
  delegate: 'Delegated',
  undelegate: 'Unstaking started',
  redelegate: 'Stake moved',
  claim: 'Rewards claimed',
  restake: 'Rewards restaked',
};

function stakingLoadError(caught: any) {
  const status = Number(caught?.status || 0);
  return status > 0
    ? `Unable to load staking data. Error code ${status}.`
    : 'Unable to load staking data. Check your connection and try again.';
}

function stakingTransactionError(caught: any) {
  const raw = String(caught?.message || caught || '');
  const code = Number(caught?.code || caught?.status || raw.match(/(?:code|status)\s*(\d+)/i)?.[1] || 0);
  if (/insufficient funds|insufficient balance/i.test(raw)) {
    return 'Insufficient QOR for this transaction and its network fee.';
  }
  if (/network|fetch|connection|timeout|timed out/i.test(raw)) {
    return code > 0
      ? `Transaction could not be submitted. Error code ${code}.`
      : 'Transaction could not be submitted. Check your connection and try again.';
  }
  return code > 0 ? `Transaction failed. Error code ${code}.` : 'Transaction failed. Please try again.';
}

export function StakingScreen({ wallet, auth, selectedNetwork }: any) {
  const nav = useNav();
  return (
    <StakeDashboard
      wallet={wallet}
      auth={auth}
      selectedNetwork={selectedNetwork}
      standalone
      onBack={nav.pop}
    />
  );
}

export function StakeDashboard({ wallet, auth, selectedNetwork, standalone = false, onBack }: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const [overview, setOverview] = useState<any>(null);
  const [error, setError] = useState('');
  const [errorIdentity, setErrorIdentity] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const [selectedValidator, setSelectedValidator] = useState<any>(null);
  const walletAddress = String(wallet?.accounts?.native?.address || '');
  const stakingIdentity = `${selectedNetwork}.${walletAddress}`;
  // Never render the previous wallet's staking state during the effect between
  // a wallet switch and its fresh chain response.
  const visibleOverview = overview?.delegatorAddress === walletAddress && overview?.networkKey === selectedNetwork
    ? overview
    : null;
  const visibleError = errorIdentity === stakingIdentity ? error : '';

  useEffect(() => {
    let active = true;
    setError('');
    setErrorIdentity('');
    fetchStakingOverview(wallet, selectedNetwork)
      .then((next) => { if (active) setOverview(next); })
      .catch((caught) => {
        if (active) {
          setError(stakingLoadError(caught));
          setErrorIdentity(stakingIdentity);
        }
      });
    return () => { active = false; };
  }, [wallet?.accounts?.native?.address, selectedNetwork, refreshKey]);

  const refresh = () => setRefreshKey((key) => key + 1);
  const refreshControl = usePullRefresh(refresh);
  const validators = visibleOverview?.validators || [];
  const delegations = visibleOverview?.delegations || [];
  const hasRewards = positiveAmount(visibleOverview?.totalRewards);
  const hasStake = positiveAmount(visibleOverview?.totalStaked) || positiveAmount(visibleOverview?.totalUnbonding) || hasRewards;
  const rewardValidatorAddresses = visibleOverview?.rewardValidatorAddresses || [];
  const unbondings = [...(visibleOverview?.unbondings || [])].sort((left: any, right: any) => {
    const leftTime = new Date(String(left?.completionTime || '')).getTime();
    const rightTime = new Date(String(right?.completionTime || '')).getTime();
    return (Number.isFinite(leftTime) ? leftTime : Number.MAX_SAFE_INTEGER)
      - (Number.isFinite(rightTime) ? rightTime : Number.MAX_SAFE_INTEGER);
  });

  useEffect(() => {
    if (!unbondings.length) return undefined;
    setCountdownNow(Date.now());
    const timer = setInterval(() => setCountdownNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [stakingIdentity, unbondings.length]);

  const openTransaction = (options: any) => {
    nav.push(
      <StakeTransactionScreen
        wallet={wallet}
        auth={auth}
        selectedNetwork={selectedNetwork}
        validators={validators}
        rewardValidatorAddresses={rewardValidatorAddresses}
        onCompleted={refresh}
        {...options}
      />,
    );
  };

  const content = (
    <>
      {!visibleOverview && !visibleError ? <StakingSkeleton /> : null}

      {!!visibleError && (
        <>
          <Notice text={visibleError} tone="error" />
          <View style={{ marginTop: 12 }}>
            <Button label="Try again" variant="secondary" onPress={refresh} />
          </View>
        </>
      )}

      {!!visibleOverview && hasStake && (
        <>
          <Card eyebrow="Total delegated" eyebrowRight={<Pill label="Earning" tone="positive" />}>
            <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
              <TokenIcon symbol="QOR" size={48} />
              <View style={{ flex: 1 }}>
                <AmountText size={30}>{formatQorAmount(visibleOverview.totalStaked)} QOR</AmountText>
                <Text style={{ color: colors.subtle, fontSize: 12.5, marginTop: 4 }}>
                  Across {delegations.length} {delegations.length === 1 ? 'validator' : 'validators'} ·{' '}
                  <Text style={{ color: colors.positive, fontFamily: fonts.displaySemi }}>
                    {formatQorAmount(visibleOverview.totalRewards)} QOR rewards
                  </Text>
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 18 }}>
              <View style={{ flex: 1 }}>
                <Button
                  label="Claim all"
                  small
                  disabled={!hasRewards}
                  onPress={() => openTransaction({
                    action: 'claim',
                    amount: visibleOverview.totalRewards,
                  })}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Button
                  label="Manage"
                  small
                  variant="secondary"
                  disabled={!delegations.length}
                  onPress={() => nav.push(
                    <ManageStakePortfolioScreen
                      wallet={wallet}
                      auth={auth}
                      selectedNetwork={selectedNetwork}
                      overview={visibleOverview}
                      validators={validators}
                      onCompleted={refresh}
                    />,
                  )}
                />
              </View>
            </View>
          </Card>

          {!!delegations.length && (
          <>
            <SectionHeader title="Your delegations" />
            <Card pad={false}>
              {delegations.map((delegation: any, index: number) => (
              <DelegationRow
                key={delegation.validatorAddress}
                first={index === 0}
                delegation={delegation}
                onManage={() => nav.push(
                  <ManageDelegationScreen
                    wallet={wallet}
                    auth={auth}
                    selectedNetwork={selectedNetwork}
                    delegation={delegation}
                    validators={validators}
                    rewardValidatorAddresses={rewardValidatorAddresses}
                    onCompleted={refresh}
                  />,
                )}
              />
              ))}
            </Card>
          </>
          )}
        </>
      )}

      {!!visibleOverview && !hasStake && (
        <StakeEmptyPrompt />
      )}

      {!!visibleOverview && (
        <>
          <SectionHeader title={hasStake ? 'Validators' : 'Choose a validator'} />
          {validators.length ? (
            <Card pad={false}>
              {validators.map((validator: any, index: number) => (
                <ValidatorRow
                  key={validator.address}
                  first={index === 0}
                  validator={validator}
                  onStake={() => openTransaction({
                    action: 'delegate',
                    validator,
                    delegation: delegations.find((item: any) => item.validatorAddress === validator.address),
                  })}
                  onOpen={() => setSelectedValidator(validator)}
                />
              ))}
            </Card>
          ) : (
            <EmptyState title="No active validators" body="Pull to refresh after the validator set becomes available." />
          )}

          {!!unbondings.length && (
            <>
              <SectionHeader title="Pending unstakes" />
              <Card pad={false}>
                {unbondings.map((unstake: any, index: number) => {
                  const validator = validators.find((item: any) => item.address === unstake.validatorAddress);
                  return (
                    <PendingUnstakeRow
                      key={`${unstake.validatorAddress}.${unstake.completionTime}.${index}`}
                      first={index === 0}
                      unstake={unstake}
                      validator={validator}
                      now={countdownNow}
                    />
                  );
                })}
              </Card>
            </>
          )}
        </>
      )}

      <ValidatorDetailsSheet
        validator={selectedValidator}
        selectedNetwork={selectedNetwork}
        visible={Boolean(selectedValidator)}
        onClose={() => setSelectedValidator(null)}
      />
    </>
  );

  if (standalone) {
    return (
      <PushedScreen
        title="Stake QOR"
        onBack={onBack}
        refreshControl={refreshControl}
      >
        {content}
      </PushedScreen>
    );
  }

  return <Screen refreshControl={refreshControl}>{content}</Screen>;
}

function StakeEmptyPrompt() {
  const { colors } = useTheme();
  return (
    <View style={{ alignItems: 'center', paddingBottom: 2, paddingTop: 4 }}>
      <View
        style={{
          alignItems: 'center',
          backgroundColor: colors.accentSoft,
          borderColor: colors.border,
          borderRadius: 24,
          borderWidth: 1,
          height: 48,
          justifyContent: 'center',
          width: 48,
        }}
      >
        <ShieldCheck color={colors.accent} size={24} strokeWidth={2} />
      </View>
      <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 18, marginTop: 12 }}>
        Start earning with QOR
      </Text>
      <Text style={{ color: colors.subtle, fontSize: 13, lineHeight: 19, marginTop: 5, textAlign: 'center' }}>
        Choose a validator and delegate QOR.
      </Text>
    </View>
  );
}

function ValidatorAvatar({ validator, size = 40 }: { validator: any; size?: number }) {
  const { colors } = useTheme();
  const label = String(
    validator?.avatarLabel
      || validator?.validatorName?.trim()?.slice(0, 1)
      || validator?.address?.slice(0, 4)
      || validator?.validatorAddress?.slice(0, 4)
      || 'VAL',
  ).toUpperCase();
  const compact = label.length > 1;
  return (
    <View
      style={{
        alignItems: 'center',
        backgroundColor: colors.accentSoft,
        borderColor: colors.border,
        borderRadius: size / 2,
        borderWidth: 1,
        height: size,
        justifyContent: 'center',
        width: size,
      }}
    >
      <Text style={{ color: colors.accent, fontFamily: fonts.mono, fontSize: compact ? size * 0.22 : size * 0.38 }}>
        {label}
      </Text>
    </View>
  );
}

function ValidatorDetailsSheet({ validator, selectedNetwork, visible, onClose }: any) {
  const { colors } = useTheme();
  const [copied, setCopied] = useState(false);
  const [metrics, setMetrics] = useState<any>(null);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!visible) setCopied(false);
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, [visible]);

  useEffect(() => {
    let active = true;
    if (!visible || !validator?.address) {
      setMetrics(null);
      setMetricsLoading(false);
      return () => { active = false; };
    }
    setMetrics(null);
    setMetricsLoading(true);
    fetchValidatorMetrics(validator, selectedNetwork)
      .then((next) => { if (active) setMetrics(next); })
      .catch(() => { if (active) setMetrics(null); })
      .finally(() => { if (active) setMetricsLoading(false); });
    return () => { active = false; };
  }, [selectedNetwork, validator?.address, visible]);

  if (!validator) return null;
  const copyAddress = async () => {
    await Clipboard.setStringAsync(validator.address);
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 3000);
  };

  return (
    <Sheet visible={visible} onClose={onClose}>
      <ScrollView style={{ maxHeight: 560 }} showsVerticalScrollIndicator={false}>
        <View style={{ alignItems: 'center', paddingBottom: 18, paddingTop: 4 }}>
          <ValidatorAvatar validator={validator} size={56} />
          <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 20, marginTop: 12 }}>
            {validator.name}
          </Text>
          <Text style={{ color: colors.positive, fontFamily: fonts.monoRegular, fontSize: 12, marginTop: 5 }}>
            {commissionLabel(validator.commissionRate)}
          </Text>
        </View>

        <Eyebrow style={{ marginBottom: 9 }}>Validator address</Eyebrow>
        <Pressable
          onPress={copyAddress}
          style={({ pressed }) => ({
            backgroundColor: pressed ? colors.cardPressed : colors.card,
            borderColor: copied ? colors.positive : colors.border,
            borderRadius: spacing.radiusSm,
            borderWidth: 1,
            padding: 14,
          })}
        >
          <Text selectable style={{ color: colors.text, fontFamily: fonts.monoRegular, fontSize: 12, lineHeight: 18 }}>
            {validator.address}
          </Text>
          <Text style={{ color: copied ? colors.positive : colors.subtle, fontSize: 11.5, marginTop: 7 }}>
            {copied ? 'Copied!' : 'Tap to copy'}
          </Text>
        </Pressable>

        <View style={{ marginTop: 14 }}>
          <Card pad={false}>
            <View style={{ paddingHorizontal: spacing.cardPad }}>
              <KeyValue first label="Status" value={validator.status === 'BOND_STATUS_BONDED' ? 'Active' : validator.status} />
              <KeyValue label="Total delegated" value={`${formatQorAmount(validator.votingPower)} QOR`} />
              <KeyValue
                label="Validator self-stake"
                value={metricsLoading ? 'Loading…' : metrics?.selfDelegation != null ? `${formatQorAmount(metrics.selfDelegation)} QOR` : 'Unavailable'}
              />
              <KeyValue
                label="Missed blocks"
                value={metricsLoading ? 'Loading…' : metrics?.missedBlocks != null ? formatQorAmount(metrics.missedBlocks) : 'Unavailable'}
              />
              <KeyValue label="Commission" value={`${(validator.commissionRate * 100).toFixed(2).replace(/\.00$/, '')}%`} />
              <KeyValue label="Maximum commission" value={`${(validator.maxCommissionRate * 100).toFixed(2).replace(/\.00$/, '')}%`} />
              <KeyValue label="Maximum daily change" value={`${(validator.maxCommissionChangeRate * 100).toFixed(2).replace(/\.00$/, '')}%`} />
              <KeyValue label="Minimum self-delegation" value={`${formatQorAmount(validator.minSelfDelegation)} QOR`} />
              {!!validator.identity && <KeyValue label="Identity" value={validator.identity} mono />}
              {!!validator.website && <KeyValue label="Website" value={validator.website} />}
            </View>
          </Card>
        </View>

        {!!validator.details && (
          <View style={{ marginTop: 14 }}>
            <Card eyebrow="About">
              <Text style={{ color: colors.subtle, fontSize: 13, lineHeight: 20 }}>{validator.details}</Text>
            </Card>
          </View>
        )}
        <View style={{ marginTop: 14 }}><Button label="Done" variant="secondary" onPress={onClose} /></View>
      </ScrollView>
    </Sheet>
  );
}

function StakingSkeleton() {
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

  const block = (width: number | `${number}%`, height: number, radius = 7) => (
    <Animated.View
      style={{
        backgroundColor: colors.borderSoft,
        borderRadius: radius,
        height,
        opacity,
        width,
      }}
    />
  );

  return (
    <>
      <Card>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
          {block(48, 48, 24)}
          <View style={{ flex: 1, gap: 9 }}>
            {block('64%', 24)}
            {block('46%', 12)}
          </View>
        </View>
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 18 }}>
          <View style={{ flex: 1 }}>{block('100%', 38, 9)}</View>
          <View style={{ flex: 1 }}>{block('100%', 38, 9)}</View>
        </View>
      </Card>
      <SectionHeader title="Validators" />
      <Card pad={false}>
        {[0, 1, 2, 3].map((index) => (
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
            {block(40, 40, 20)}
            <View style={{ flex: 1, gap: 7 }}>
              {block('58%', 14)}
              {block('38%', 11)}
            </View>
            {block(76, 34, 9)}
          </View>
        ))}
      </Card>
    </>
  );
}

function ValidatorRow({ validator, first, onStake, onOpen }: any) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        alignItems: 'center',
        borderTopColor: colors.borderSoft,
        borderTopWidth: first ? 0 : 1,
        flexDirection: 'row',
        gap: 12,
        paddingHorizontal: spacing.cardPad,
        paddingVertical: 14,
      }}
    >
      <Pressable
        onPress={onOpen}
        style={({ pressed }) => ({ alignItems: 'center', flex: 1, flexDirection: 'row', gap: 12, opacity: pressed ? 0.7 : 1 })}
      >
        <ValidatorAvatar validator={validator} size={40} />
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14.5 }} numberOfLines={1}>
            {validator.name}
          </Text>
          <Text style={{ color: colors.positive, fontFamily: fonts.monoRegular, fontSize: 11.5, marginTop: 4 }}>
            {commissionLabel(validator.commissionRate)}
          </Text>
        </View>
      </Pressable>
      <View style={{ minWidth: 76 }}>
        <Button label="Stake" small onPress={onStake} />
      </View>
    </View>
  );
}

function DelegationRow({ delegation, first, onManage }: any) {
  const { colors } = useTheme();
  return (
    <View style={{ borderTopColor: colors.borderSoft, borderTopWidth: first ? 0 : 1, padding: spacing.cardPad }}>
      <View style={{ alignItems: 'center', flexDirection: 'row', gap: 12 }}>
        <ValidatorAvatar validator={delegation} size={40} />
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14.5 }} numberOfLines={1}>
            {delegation.validatorName}
          </Text>
          <Text style={{ color: colors.positive, fontSize: 11.5, marginTop: 3 }}>
            {commissionLabel(delegation.commissionRate)}
          </Text>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14 }}>
            {formatQorAmount(delegation.amount)} QOR
          </Text>
          <Text style={{ color: colors.positive, fontFamily: fonts.displaySemi, fontSize: 11.5, marginTop: 3 }}>
            +{formatQorAmount(delegation.reward)} rewards
          </Text>
        </View>
      </View>
      <View style={{ marginTop: 14 }}>
        <Button label="Manage" small variant="secondary" onPress={onManage} />
      </View>
    </View>
  );
}

function PendingUnstakeRow({ unstake, validator, first, now }: any) {
  const { colors } = useTheme();
  const validatorLabel = validator?.name || shortAddress(unstake.validatorAddress, 10, 8);
  return (
    <View
      style={{
        alignItems: 'center',
        borderTopColor: colors.borderSoft,
        borderTopWidth: first ? 0 : 1,
        flexDirection: 'row',
        gap: 12,
        paddingHorizontal: spacing.cardPad,
        paddingVertical: 14,
      }}
    >
      <ValidatorAvatar
        validator={{
          address: unstake.validatorAddress,
          avatarLabel: validator?.avatarLabel,
          validatorName: validatorLabel,
        }}
        size={40}
      />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14 }} numberOfLines={1}>
          {validatorLabel}
        </Text>
        <Text style={{ color: colors.subtle, fontSize: 10.5, marginTop: 4 }} numberOfLines={1}>
          Unlocks {unstakeCompletionLabel(unstake.completionTime)}
        </Text>
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 13.5 }}>
          {formatQorAmount(unstake.amount)} QOR
        </Text>
        <Text style={{ color: colors.positive, fontSize: 10.5, marginTop: 4 }}>
          {unstakeCountdownLabel(unstake.completionTime, now)}
        </Text>
      </View>
    </View>
  );
}

function ManageStakePortfolioScreen({ wallet, auth, selectedNetwork, overview, validators, onCompleted }: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const delegations = overview?.delegations || [];
  const rewardValidatorAddresses = overview?.rewardValidatorAddresses || [];
  const [reinvestValidator, setReinvestValidator] = useState<any>(() => {
    const first = delegations[0];
    return validators.find((item: any) => item.address === first?.validatorAddress) || (first ? {
      address: first.validatorAddress,
      name: first.validatorName,
      avatarLabel: first.avatarLabel,
    } : null);
  });
  const [destinationOpen, setDestinationOpen] = useState(false);
  const hasRewards = positiveAmount(overview?.totalRewards);

  const openTransaction = (options: any) => nav.push(
    <StakeTransactionScreen
      wallet={wallet}
      auth={auth}
      selectedNetwork={selectedNetwork}
      validators={validators}
      rewardValidatorAddresses={rewardValidatorAddresses}
      onCompleted={onCompleted}
      {...options}
    />,
  );

  const manageDelegation = (delegation: any) => nav.push(
    <ManageDelegationScreen
      wallet={wallet}
      auth={auth}
      selectedNetwork={selectedNetwork}
      delegation={delegation}
      validators={validators}
      rewardValidatorAddresses={rewardValidatorAddresses}
      onCompleted={onCompleted}
    />,
  );

  return (
    <PushedScreen title="Manage stake" onBack={nav.pop}>
      <Card eyebrow="Total across validators" eyebrowRight={<Pill label={`${delegations.length} ${delegations.length === 1 ? 'validator' : 'validators'}`} />}>
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
          <TokenIcon symbol="QOR" size={48} />
          <View style={{ flex: 1 }}>
            <AmountText size={29}>{formatQorAmount(overview.totalStaked)} QOR</AmountText>
            <Text style={{ color: colors.positive, fontFamily: fonts.displaySemi, fontSize: 12.5, marginTop: 4 }}>
              {formatQorAmount(overview.totalRewards)} QOR available in rewards
            </Text>
          </View>
        </View>
      </Card>

      <SectionHeader title="Rewards" />
      <Card pad={false}>
        <View style={{ padding: spacing.cardPad }}>
          <Text style={{ color: colors.subtle, fontSize: 12 }}>Restake with</Text>
          <Pressable
            onPress={() => setDestinationOpen(true)}
            style={({ pressed }) => ({ alignItems: 'center', flexDirection: 'row', gap: 10, marginTop: 9, opacity: pressed ? 0.7 : 1 })}
          >
            <ValidatorAvatar validator={reinvestValidator} size={36} />
            <Text style={{ color: colors.text, flex: 1, fontFamily: fonts.displaySemi, fontSize: 14 }}>
              {reinvestValidator?.name || 'Choose validator'}
            </Text>
            <Text style={{ color: colors.accent, fontSize: 12 }}>Change</Text>
          </Pressable>
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
            <View style={{ flex: 1 }}>
              <Button
                label="Claim all"
                small
                disabled={!hasRewards}
                onPress={() => openTransaction({ action: 'claim', amount: overview.totalRewards })}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Button
                label="Restake rewards"
                small
                variant="secondary"
                disabled={!hasRewards || !reinvestValidator}
                onPress={() => openTransaction({ action: 'restake', amount: overview.totalRewards, validator: reinvestValidator })}
              />
            </View>
          </View>
        </View>
      </Card>

      <SectionHeader title="Delegations" />
      <Card pad={false}>
        {delegations.map((delegation: any, index: number) => (
          <DelegationRow
            key={delegation.validatorAddress}
            first={index === 0}
            delegation={delegation}
            onManage={() => manageDelegation(delegation)}
          />
        ))}
      </Card>

      <Sheet visible={destinationOpen} onClose={() => setDestinationOpen(false)}>
        <Eyebrow style={{ marginBottom: 10 }}>Restake with</Eyebrow>
        <Card pad={false}>
          {delegations.map((delegation: any, index: number) => {
            const validator = validators.find((item: any) => item.address === delegation.validatorAddress) || {
              address: delegation.validatorAddress,
              name: delegation.validatorName,
              avatarLabel: delegation.avatarLabel,
            };
            return (
              <Pressable
                key={delegation.validatorAddress}
                onPress={() => { setReinvestValidator(validator); setDestinationOpen(false); }}
                style={{ alignItems: 'center', borderTopColor: colors.borderSoft, borderTopWidth: index ? 1 : 0, flexDirection: 'row', gap: 12, padding: 14 }}
              >
                <ValidatorAvatar validator={validator} size={38} />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14 }}>{validator.name}</Text>
                  <Text style={{ color: colors.subtle, fontSize: 11.5, marginTop: 3 }}>{formatQorAmount(delegation.amount)} QOR delegated</Text>
                </View>
              </Pressable>
            );
          })}
        </Card>
      </Sheet>
    </PushedScreen>
  );
}

function ManageDelegationScreen({ wallet, auth, selectedNetwork, delegation, validators, rewardValidatorAddresses, onCompleted }: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const validator = validators.find((item: any) => item.address === delegation.validatorAddress) || {
    address: delegation.validatorAddress,
    name: delegation.validatorName,
  };
  const open = (action: StakingTransactionAction) => nav.push(
    <StakeTransactionScreen
      wallet={wallet}
      auth={auth}
      selectedNetwork={selectedNetwork}
      action={action}
      validator={validator}
      delegation={delegation}
      validators={validators}
      rewardValidatorAddresses={rewardValidatorAddresses}
      amount={action === 'claim' ? delegation.reward : ''}
      onCompleted={onCompleted}
    />,
  );

  return (
    <PushedScreen title="Manage stake" onBack={nav.pop}>
      <Card eyebrow="Delegated to">
        <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
          <ValidatorAvatar validator={delegation} size={48} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 17 }}>{delegation.validatorName}</Text>
            <AmountText size={26} style={{ marginTop: 5 }}>{formatQorAmount(delegation.amount)} QOR</AmountText>
          </View>
        </View>
      </Card>
      <SectionHeader title="Actions" />
      <View style={{ gap: 10 }}>
        <Button label="Delegate more" onPress={() => open('delegate')} />
        <Button label="Move stake" variant="secondary" onPress={() => open('redelegate')} />
        <Button label="Claim reward" variant="secondary" disabled={!positiveAmount(delegation.reward)} onPress={() => open('claim')} />
        <Button label="Unstake" variant="danger" onPress={() => open('undelegate')} />
      </View>
      <View style={{ marginTop: 16 }}>
        <Notice text="Move stake transfers delegated QOR to another validator without the 21-day unstaking wait. Unstaking returns QOR to your available balance after 21 days." />
      </View>
    </PushedScreen>
  );
}

function StakeTransactionScreen({
  wallet,
  auth,
  selectedNetwork,
  action,
  validator,
  delegation,
  validators,
  rewardValidatorAddresses,
  amount: initialAmount = '',
  onCompleted,
}: any) {
  const { colors } = useTheme();
  const nav = useNav();
  const amountGlow = useFocusGlow();
  const [amount, setAmount] = useState(String(initialAmount || ''));
  const [destination, setDestination] = useState<any>(
    validators.find((item: any) => item.address !== validator?.address) || null,
  );
  const [destinationOpen, setDestinationOpen] = useState(false);
  const [reviewing, setReviewing] = useState(action === 'claim' || action === 'restake');
  const [authOpen, setAuthOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [result, setResult] = useState<any>(null);
  const [feeQor, setFeeQor] = useState('0.2');
  const { tokens } = useWalletAssets(wallet, selectedNetwork, 0);
  const qorBalance = tokens.find((token: any) => token.denom === 'uqor')?.balance || '0';
  const rewardMessageCount = action === 'claim' && delegation ? 1 : rewardValidatorAddresses.length;
  const stakingGasFloor = action === 'claim' || action === 'restake'
    ? Math.max(700000, 450000 + (rewardMessageCount + (action === 'restake' ? 1 : 0)) * 220000)
    : 800000;

  useEffect(() => {
    let active = true;
    transactionFeeReserve(wallet, selectedNetwork, stakingGasFloor)
      .then((value) => { if (active) setFeeQor(value); })
      .catch(() => {});
    return () => { active = false; };
  }, [wallet.mnemonic, wallet.derivationType, wallet.accountIndex, selectedNetwork, stakingGasFloor]);

  const limit = action === 'delegate'
    ? Math.max(0, Number.parseFloat(qorBalance) - Number.parseFloat(feeQor || '0'))
    : Number.parseFloat(delegation?.amount || '0');
  const normalizedAmount = amount.replace(/,/g, '').trim();
  const parsedAmount = Number.parseFloat(normalizedAmount || '0');
  const requiresAmount = action !== 'claim';
  const amountSyntaxValid = /^\d*(?:\.\d*)?$/.test(normalizedAmount) && normalizedAmount !== '.';
  const amountDecimals = normalizedAmount.includes('.') ? normalizedAmount.split('.')[1].length : 0;
  const amountValidationMessage = !requiresAmount
    ? ''
    : !normalizedAmount
      ? 'Enter an amount.'
      : !amountSyntaxValid || !Number.isFinite(parsedAmount)
        ? 'Enter a valid QOR amount.'
        : amountDecimals > 6
          ? 'QOR supports up to 6 decimal places.'
          : parsedAmount < minimumQorAmount
            ? 'Minimum amount is 0.000001 QOR.'
            : action !== 'restake' && parsedAmount > limit
              ? `Enter an amount up to ${formatQorAmount(limit)} QOR.`
              : '';
  const invalidAmount = Boolean(amountValidationMessage);
  const label = transactionTitles[action as StakingTransactionAction];
  const actionExplanation = action === 'delegate'
    ? delegation
      ? `This adds QOR from your available balance to your existing delegation with ${validator?.name || 'this validator'}.`
      : `This delegates QOR from your available balance to ${validator?.name || 'this validator'} so it can earn staking rewards.`
    : action === 'redelegate'
      ? `This moves delegated QOR from ${validator?.name || 'the current validator'} to ${destination?.name || 'another validator'}. It stays staked and does not enter the 21-day unstaking period.`
      : '';

  const review = () => {
    Keyboard.dismiss();
    setError('');
    if (invalidAmount) {
      setError(amountValidationMessage);
      return;
    }
    if (action === 'redelegate' && !destination) {
      setError('Choose a destination validator.');
      return;
    }
    setReviewing(true);
  };

  const submit = async () => {
    setSubmitting(true);
    setError('');
    setSubmitError('');
    const localId = `local_${Date.now()}`;
    const address = wallet.accounts.native.address;
    await recordLocalTx(selectedNetwork, address, {
      id: localId,
      kind: 'stake',
      title: activityTitles[action as StakingTransactionAction],
      transactionType: transactionTypeLabels[action as StakingTransactionAction],
      symbol: 'QOR',
      amount: requiresAmount ? amount : initialAmount,
      validatorAddress: validator?.address,
      destinationValidatorAddress: action === 'redelegate' ? destination?.address : undefined,
      status: 'Pending',
    }).catch(() => {});
    // Give React Native a frame to paint the pending state before PQC signing
    // performs CPU-heavy work on the JavaScript thread.
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      const next = await submitStakingTransaction({
        wallet,
        action,
        validatorAddress: validator?.address,
        destinationValidatorAddress: destination?.address,
        validatorAddresses: action === 'claim' && delegation
          ? [delegation.validatorAddress]
          : rewardValidatorAddresses,
        amount: requiresAmount ? amount : '0',
        networkKey: selectedNetwork,
      });
      setResult(next);
      updateLocalTx(selectedNetwork, address, localId, {
        status: 'Success',
        hash: next.txHash,
        explorerUrl: next.explorerUrl,
      }).catch(() => {});
      onCompleted?.();
    } catch (caught: any) {
      const message = stakingTransactionError(caught);
      setSubmitError(message);
      updateLocalTx(selectedNetwork, address, localId, { status: 'Failed' }).catch(() => {});
    } finally {
      setSubmitting(false);
    }
  };

  if (result) {
    return (
      <PushedScreen title="Transaction submitted" onBack={nav.pop} footer={<Button label="Done" onPress={nav.popAll} />}>
        <TransactionResult
          status="success"
          amount={action === 'claim' ? initialAmount : amount}
          rewardAmount={action === 'claim' || action === 'restake'}
          title="Transaction submitted"
          body={`${transactionTypeLabels[action as StakingTransactionAction]} was confirmed by QoreChain.`}
          txHash={result.txHash}
        />
      </PushedScreen>
    );
  }

  if (submitting) {
    return (
      <PushedScreen title="Transaction pending" onBack={nav.popAll} footer={<Button label="Done" onPress={nav.popAll} />}>
        <TransactionResult
          status="pending"
          amount={action === 'claim' ? initialAmount : amount}
          rewardAmount={action === 'claim' || action === 'restake'}
          title="Transaction pending"
          body={`${transactionTypeLabels[action as StakingTransactionAction]} is being confirmed by QoreChain…`}
        />
      </PushedScreen>
    );
  }

  if (submitError) {
    return (
      <PushedScreen
        title="Transaction failed"
        onBack={() => setSubmitError('')}
        footer={(
          <>
            <Button label="Try again" onPress={() => setSubmitError('')} />
            <Button label="Back" variant="secondary" onPress={nav.pop} />
          </>
        )}
      >
        <TransactionResult
          status="failed"
          amount={action === 'claim' ? initialAmount : amount}
          rewardAmount={action === 'claim' || action === 'restake'}
          title="Transaction failed"
          body={submitError}
        />
      </PushedScreen>
    );
  }

  return (
    <PushedScreen
      title={reviewing ? `Confirm ${label.toLowerCase()}` : label}
      onBack={() => reviewing ? setReviewing(false) : nav.pop()}
      footer={reviewing ? (
        <Button label={`Confirm ${label.toLowerCase()}`} onPress={() => setAuthOpen(true)} />
      ) : (
        <Button label="Review transaction" onPress={review} disabled={invalidAmount} />
      )}
    >
      {reviewing ? (
        <>
          <Card
            eyebrow="Transaction review"
            eyebrowRight={<Pill label={transactionTypeLabels[action as StakingTransactionAction]} />}
          >
            <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
              <TokenIcon symbol="QOR" size={48} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.subtle, fontSize: 12.5 }}>{label}</Text>
                <AmountText color={action === 'claim' || action === 'restake' ? colors.positive : undefined} size={28} style={{ marginTop: 4 }}>
                  {formatQorAmount(action === 'claim' ? initialAmount : amount)} QOR
                </AmountText>
              </View>
            </View>
          </Card>
          <SectionHeader title="Details" />
          <Card pad={false}>
            <View style={{ paddingHorizontal: spacing.cardPad }}>
              <KeyValue first label="Transaction type" value={transactionTypeLabels[action as StakingTransactionAction]} />
              {!!validator && <KeyValue label={action === 'redelegate' ? 'From validator' : 'Validator'} value={validator.name} />}
              {action === 'redelegate' && <KeyValue label="To validator" value={destination?.name || 'Not selected'} />}
              {(action === 'claim' || action === 'restake') && (
                <KeyValue label="Rewards from" value={`${rewardMessageCount} ${rewardMessageCount === 1 ? 'validator' : 'validators'} · one transaction`} />
              )}
              <KeyValue label="Network fee (estimated)" value={`~${formatQorAmount(feeQor)} QOR`} />
              <KeyValue label="Security" value="Quantum-secured" />
              {action === 'undelegate' && <KeyValue label="Unbonding" value="21 days" />}
            </View>
          </Card>
          {action === 'restake' && <View style={{ marginTop: 14 }}><Notice text="Rewards will be claimed and delegated to this validator in one transaction." /></View>}
{action === 'delegate' && !!delegation && (
  <View style={{ marginTop: 14 }}>
    <Notice text="QoreChain will claim this validator's current rewards to your available balance in the same transaction. No separate claim transaction will appear." />
  </View>
)}
          {action === 'undelegate' && <View style={{ marginTop: 14 }}><Notice text="Unstaked QOR will stop earning rewards and becomes transferable after the 21-day unbonding period." /></View>}
        </>
      ) : (
        <>
           <Card eyebrow={action === 'delegate' ? 'Available balance' : 'Delegated balance'} eyebrowRight={<Pill label="QOR" />}>
            <View style={{ alignItems: 'center', flexDirection: 'row', gap: 14 }}>
              <TokenIcon symbol="QOR" size={46} />
              <AmountText size={29}>{formatQorAmount(limit)} QOR</AmountText>
            </View>
           </Card>

          {!!actionExplanation && (
            <View style={{ marginTop: 12 }}>
              <Notice text={actionExplanation} />
            </View>
          )}

          {action === 'redelegate' && (
            <>
              <SectionHeader title="Destination validator" />
              <Pressable onPress={() => setDestinationOpen((open) => !open)}>
                <Card>
                  <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 15 }}>{destination?.name || 'Choose validator'}</Text>
                  {!!destination && <Text style={{ color: colors.positive, fontSize: 12, marginTop: 4 }}>{commissionLabel(destination.commissionRate)}</Text>}
                </Card>
              </Pressable>
              {destinationOpen && (
                <View style={{ marginTop: 8 }}>
                  <Card pad={false}>
                    {validators.filter((item: any) => item.address !== validator.address).map((item: any, index: number) => (
                      <Pressable
                        key={item.address}
                        onPress={() => { setDestination(item); setDestinationOpen(false); }}
                        style={{ borderTopColor: colors.borderSoft, borderTopWidth: index ? 1 : 0, padding: 14 }}
                      >
                        <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 14 }}>{item.name}</Text>
                        <Text style={{ color: colors.positive, fontSize: 11.5, marginTop: 3 }}>{commissionLabel(item.commissionRate)}</Text>
                      </Pressable>
                    ))}
                  </Card>
                </View>
              )}
            </>
          )}

          <SectionHeader title="Amount" />
          <Card pad={false} style={amountGlow.style}>
            <View style={{ alignItems: 'center', flexDirection: 'row', gap: 10, padding: spacing.cardPad }}>
              <TextInput
                {...amountGlow.inputProps}
                value={amount}
                onChangeText={(next) => { setAmount(next.replace(/,/g, '')); setError(''); }}
                placeholder="0.00"
                placeholderTextColor={colors.faint}
                keyboardType="decimal-pad"
                style={{ color: invalidAmount && amount ? colors.negative : colors.text, flex: 1, fontFamily: fonts.display, fontSize: 28, padding: 0, textAlign: 'right' }}
              />
              <Text style={{ color: colors.subtle, fontFamily: fonts.mono, fontSize: 12 }}>QOR</Text>
              <Pressable onPress={() => setAmount(String(limit))} style={{ backgroundColor: colors.accentSoft, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7 }}>
                <Text style={{ color: colors.accent, fontFamily: fonts.mono, fontSize: 10.5 }}>MAX</Text>
              </Pressable>
            </View>
          </Card>
          {!!normalizedAmount && !!amountValidationMessage && (
            <Text style={{ color: colors.negative, fontSize: 12, marginTop: 8 }}>{amountValidationMessage}</Text>
          )}
        </>
      )}

      {!!error && <View style={{ marginTop: 14 }}><Notice text={error} tone="error" /></View>}

      <AuthGateModal
        visible={authOpen}
        auth={auth}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={() => { setAuthOpen(false); submit(); }}
      />
    </PushedScreen>
  );
}

function TransactionResult({ status, amount, rewardAmount, title, body, txHash }: any) {
  const { colors } = useTheme();
  const pending = status === 'pending';
  const success = status === 'success';
  return (
    <View style={{ alignItems: 'center', paddingTop: 36 }}>
      <View style={{ alignItems: 'center', backgroundColor: pending ? `${colors.warning}1A` : success ? `${colors.positive}1A` : `${colors.negative}1A`, borderRadius: 38, height: 76, justifyContent: 'center', width: 76 }}>
        {pending
          ? <Clock color={colors.warning} size={38} />
          : success
            ? <CheckCircle2 color={colors.positive} size={38} />
            : <XCircle color={colors.negative} size={38} />}
      </View>
      <Text style={{ color: colors.text, fontFamily: fonts.displaySemi, fontSize: 22, marginTop: 20, textAlign: 'center' }}>{title}</Text>
      {!!amount && <AmountText color={rewardAmount ? colors.positive : undefined} size={26} style={{ marginTop: 10 }}>{formatQorAmount(amount)} QOR</AmountText>}
      <Text style={{ color: colors.subtle, fontSize: 13.5, lineHeight: 20, marginTop: 8, textAlign: 'center' }}>{body}</Text>
      {(pending || !!txHash) && (
        <View style={{ marginTop: 22, width: '100%' }}>
          <Card pad={false}>
            <View style={{ paddingHorizontal: spacing.cardPad }}>
              <KeyValue first label="Status" value={pending ? 'Pending' : 'Confirmed'} />
              {!!txHash && <KeyValue label="Transaction hash" value={shortAddress(txHash, 12, 10)} mono />}
            </View>
          </Card>
        </View>
      )}
    </View>
  );
}
