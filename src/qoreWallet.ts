import { swapActivity, swapMessage, type SwapUnits } from './swapActivity';
import { fetchRemoteConfig, requireTestnetSwaps } from './remoteConfig';
import {
  amm,
  bank,
  bridge,
  ibc,
  buildRegisterPqcKeyMsg,
  createClient,
  deriveEvmAccount,
  deriveNativeAccount,
  deriveSvmAccount,
  deriveUnifiedAccount,
  directSignerFromPrivateKey,
  AlgorithmDilithium5,
  buildHybridSignatureExtension,
  encodeHybridExtension,
  EthNativeSigner,
  ETHSECP256K1_PUBKEY_TYPE,
  HYBRID_SIG_TYPE_URL,
  hybridSignBytes,
  resolveSignBytesVersion,
  generateMnemonic,
  generatePqcKeypair,
  getNetwork,
  keccak256,
  msg as qoreMsg,
  isValidBech32,
  isValidEvmAddress,
  isValidSvmAddress,
  qoreAddresses,
  pqcSign,
  qorechainRegistry,
  ripemd160,
  sha256,
  signAndBroadcastHybrid,
  validateMnemonic,
  fromBase,
  formatUnits,
  bech32ToHex,
  bytesToBech32,
  hexToBech32,
  parseUnits,
  toBase,
  type NetworkName,
} from '@qorechain/sdk';
import { shake256 } from '@noble/hashes/sha3';
import { utf8ToBytes } from '@noble/hashes/utils';
import { mnemonicToAccount } from 'viem/accounts';
import { createEvmClient, erc20, evmAccountFromPrivateKey, PRECOMPILE_ADDRESSES } from '@qorechain/evm';
import { formatAmountDisplay, formatUsdDisplay, formatUsdPrice, formatUsdPriceDetail } from './format';
import { getImportedTokens, getLocalTxs, getPriceChange24h, isPqcRegistered, markPqcRegistered, recordPriceSnapshot, updateLocalTx } from './walletStorage';
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createMemoInstruction,
  createSvmClient,
  createTransferTokenInstruction,
  getAssociatedTokenAddress,
} from '@qorechain/svm';
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { secp256k1 } from '@noble/curves/secp256k1';
import { AuthInfo, SignDoc, TxBody } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { PubKey } from 'cosmjs-types/cosmos/crypto/secp256k1/keys';
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx';
import { MsgSend } from 'cosmjs-types/cosmos/bank/v1beta1/tx';
import { isNativeActivity, isNativeToken, NATIVE_ONLY_ERROR, NATIVE_ONLY_LAUNCH } from './launchPolicy';

export { fromBase };

export type WalletDerivationType = 'unified' | 'native118';

export function normalizeDerivationType(value: unknown): WalletDerivationType {
  return value === 'native118' ? 'native118' : 'unified';
}

function normalizeAccountIndex(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function walletDerivationOptions(source: any = {}) {
  if (typeof source === 'string') {
    return { mnemonic: source, derivationType: 'unified' as WalletDerivationType, accountIndex: 0 };
  }
  return {
    mnemonic: String(source?.mnemonic || ''),
    derivationType: normalizeDerivationType(source?.derivationType),
    accountIndex: normalizeAccountIndex(source?.accountIndex),
  };
}

/**
 * Native QOR transfers need one minimum network fee and may need a second one
 * when the wallet registers its PQC key on its first hybrid transaction.
 */
function nativeTransferFeeReserveBase(networkKey = defaultNetworkKey) {
  const gasPrice = Number.parseFloat(getNetworkConfig(networkKey).minGasPrice) || 0.1;
  const feeBase = BigInt(Math.max(100000, Math.ceil(700000 * gasPrice)));
  return feeBase * 2n;
}

export function nativeTransferFeeReserve(networkKey = defaultNetworkKey) {
  return fromBase(nativeTransferFeeReserveBase(networkKey).toString(), { exponent: 6 });
}

export function maxSendableQor(balance = '0', networkKey = defaultNetworkKey) {
  const availableBase = BigInt(toBase(normalizeAmount(balance)));
  const reserveBase = nativeTransferFeeReserveBase(networkKey);
  const sendableBase = availableBase > reserveBase ? availableBase - reserveBase : 0n;
  return fromBase(sendableBase.toString(), { exponent: 6 });
}

// The SDK's isValidSvmAddress requires an on-curve ed25519 point, but
// QoreChain's unified SVM addresses (padded 20-byte accounts) and Solana PDAs
// are off-curve yet valid recipients — accept any 32-byte base58 value.
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function isSvm32ByteAddress(value) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  const bytes = [0];
  for (const char of value) {
    let carry = BASE58_ALPHABET.indexOf(char);
    if (carry === -1) return false;
    for (let index = 0; index < bytes.length; index += 1) {
      carry += bytes[index] * 58;
      bytes[index] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  for (let index = 0; index < value.length && value[index] === '1'; index += 1) bytes.push(0);
  return bytes.length === 32;
}

/** Native-only launch: send surfaces accept QoreChain qor1 addresses. */
export function isValidWalletAddress(address) {
  const value = String(address || '').trim();
  return value.startsWith('qor1') && isValidBech32(value, 'qor');
}

/** QoreChain native and EVM addresses are two encodings of one 20-byte account. */
export function toEvmAddress(address) {
  const value = String(address || '').trim();
  if (isValidEvmAddress(value)) return value;
  if (isValidBech32(value, 'qor')) return qoreAddresses({ cosmos: value }).evm;
  if (isValidSvmAddress(value)) {
    throw new Error("SVM addresses cannot receive EVM-lane transfers. Use the recipient's qor1 or 0x address.");
  }
  throw new Error('Enter a valid qor1 or 0x recipient address.');
}

export function toNativeAddress(address) {
  const value = String(address || '').trim();
  if (isValidBech32(value, 'qor')) return value;
  if (isValidEvmAddress(value)) return qoreAddresses({ evm: value }).cosmos;
  if (isValidSvmAddress(value)) {
    throw new Error("SVM addresses can only receive on the SVM lane. Use the recipient's qor1 or 0x address.");
  }
  throw new Error('Enter a valid qor1 or 0x recipient address.');
}

export function toSvmAddress(address) {
  const value = String(address || '').trim();
  if (isValidBech32(value, 'qor')) return qoreAddresses({ cosmos: value }).svm;
  if (isValidEvmAddress(value)) return qoreAddresses({ evm: value }).svm;
  if (isValidSvmAddress(value) || isSvm32ByteAddress(value)) return value;
  throw new Error('Enter a valid QoreChain or SVM recipient address.');
}

const METADATA_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');

function decodeBase64(value = '') {
  const binary = atob(String(value || ''));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function readU64Le(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index] || 0);
  return value;
}

function readBorshString(bytes, offset) {
  if (offset + 4 > bytes.length) return { value: '', offset: bytes.length };
  const length = (bytes[offset] || 0) | ((bytes[offset + 1] || 0) << 8) | ((bytes[offset + 2] || 0) << 16) | ((bytes[offset + 3] || 0) << 24);
  const start = offset + 4;
  const end = Math.min(start + Math.max(0, length), bytes.length);
  return { value: new TextDecoder().decode(bytes.slice(start, end)).replace(/\0/g, '').trim(), offset: end };
}

async function svmAccountInfo(networkKey, address) {
  const config = getNetworkConfig(networkKey);
  if (!config.endpoints.svmRpc) throw new Error(`${config.shortName} has no SVM endpoint configured.`);
  const response = await fetch(config.endpoints.svmRpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [address.toBase58(), { encoding: 'base64' }] }),
  });
  const payload: any = await response.json();
  if (!response.ok || payload?.error) throw new Error(payload?.error?.message || 'SVM account lookup failed.');
  const value = payload?.result?.value;
  if (!value) return null;
  const encoded = Array.isArray(value.data) ? value.data[0] : '';
  return { owner: String(value.owner || ''), data: decodeBase64(encoded) };
}

async function svmTokenMetadata(networkKey, mint) {
  try {
    const [address] = PublicKey.findProgramAddressSync(
      [new TextEncoder().encode('metadata'), METADATA_PROGRAM_ID.toBytes(), mint.toBytes()],
      METADATA_PROGRAM_ID,
    );
    const account = await svmAccountInfo(networkKey, address);
    if (!account || account.data.length < 69) return null;
    let cursor = 65;
    const name = readBorshString(account.data, cursor); cursor = name.offset;
    const symbol = readBorshString(account.data, cursor);
    return { name: name.value, symbol: symbol.value };
  } catch {
    return null;
  }
}

function decimalToBaseUnits(amount, decimals) {
  const clean = String(amount || '').trim();
  if (!/^\d+(?:\.\d*)?$/.test(clean)) throw new Error('Enter a valid token amount.');
  const [whole, fraction = ''] = clean.split('.');
  if (fraction.length > decimals) throw new Error(`This token supports up to ${decimals} decimal places.`);
  return BigInt(whole || '0') * (10n ** BigInt(decimals)) + BigInt(fraction.padEnd(decimals, '0') || '0');
}

function svmInstructionMessage(sender, instruction: TransactionInstruction) {
  return qoreMsg.svm.executeProgram({
    sender,
    programId: instruction.programId.toBytes(),
    accounts: instruction.keys.map((key) => ({ address: key.pubkey.toBytes(), isSigner: key.isSigner, isWritable: key.isWritable })),
    data: new Uint8Array(instruction.data),
  });
}
type NetworkKey = 'mainnet' | 'testnet';

type WalletNetwork = {
  key: NetworkKey;
  preset: NetworkName;
  name: string;
  shortName: string;
  chainId: string;
  evmChainId: number;
  evmChainHex: string;
  token: string;
  nativeDenom: string;
  decimals: string;
  addressPrefix: string;
  coinType: string;
  minGasPrice: string;
  explorerUrl: string;
  docsUrl: string;
  pqcPolicy: string;
  accountModel: string;
  edgeNote?: string;
  endpoints: {
    rpc: string;
    rest: string;
    grpc: string;
    evmRpc: string;
    svmRpc: string;
    websocket: string;
    evmWs: string;
  };
};

const env = (key: string, fallback: string) => process.env[key] || fallback;

export const qoreNetworks: Record<NetworkKey, WalletNetwork> = {
  mainnet: {
    key: 'mainnet',
    preset: 'mainnet',
    name: 'QoreChain Mainnet',
    shortName: 'Mainnet',
    chainId: 'qorechain-vladi',
    evmChainId: 9801,
    evmChainHex: '0x2649',
    token: 'QOR (uqor)',
    nativeDenom: 'uqor',
    decimals: '6 native / 18 EVM / 9 SVM',
    addressPrefix: 'qor',
    coinType: '118',
    minGasPrice: '0.1uqor',
    explorerUrl: env('EXPO_PUBLIC_QORE_MAINNET_EXPLORER_URL', 'https://explore.qore.network/'),
    docsUrl: 'https://docs.qorechain.io/getting-started/connecting-to-mainnet',
    pqcPolicy: 'Hybrid ML-DSA-87 + secp256k1 signatures enforced by default.',
    accountModel: 'One account and balance across Cosmos, EVM, and SVM address views.',
    edgeNote: 'SVM writes are disabled at the public edge; state changes go through relayed chain transactions.',
    endpoints: {
      rpc: env('EXPO_PUBLIC_QORE_MAINNET_RPC_URL', 'https://rpc.qore.host'),
      rest: env('EXPO_PUBLIC_QORE_MAINNET_REST_URL', 'https://api.qore.host'),
      grpc: env('EXPO_PUBLIC_QORE_MAINNET_GRPC_URL', ''),
      evmRpc: env('EXPO_PUBLIC_QORE_MAINNET_EVM_RPC_URL', 'https://evm.qore.host'),
      svmRpc: env('EXPO_PUBLIC_QORE_MAINNET_SVM_RPC_URL', 'https://svm.qore.host'),
      websocket: env('EXPO_PUBLIC_QORE_MAINNET_WS_URL', 'wss://rpc.qore.host/websocket'),
      evmWs: env('EXPO_PUBLIC_QORE_MAINNET_EVM_WS_URL', ''),
    },
  },
  testnet: {
    key: 'testnet',
    preset: 'testnet',
    name: 'QoreChain Diana Testnet',
    shortName: 'Diana',
    chainId: 'qorechain-diana',
    evmChainId: 9800,
    evmChainHex: '0x2648',
    token: 'QOR (uqor)',
    nativeDenom: 'uqor',
    decimals: '6 native / 18 EVM / 9 SVM',
    addressPrefix: 'qor',
    coinType: '118',
    minGasPrice: '0.1uqor',
    explorerUrl: env('EXPO_PUBLIC_QORE_TESTNET_EXPLORER_URL', 'https://explore.qore.network/'),
    docsUrl: 'https://docs.qorechain.io/getting-started/connecting-to-testnet',
    pqcPolicy: 'Hybrid ML-DSA-87 + secp256k1 signing path available on testnet.',
    accountModel: 'Use Diana for faucet and route testing before mainnet execution.',
    endpoints: {
      rpc: env('EXPO_PUBLIC_QORE_TESTNET_RPC_URL', 'https://rpc-testnet.qore.host'),
      rest: env('EXPO_PUBLIC_QORE_TESTNET_REST_URL', 'https://api-testnet.qore.host'),
      grpc: env('EXPO_PUBLIC_QORE_TESTNET_GRPC_URL', ''),
      evmRpc: env('EXPO_PUBLIC_QORE_TESTNET_EVM_RPC_URL', 'https://evm-testnet.qore.host'),
      svmRpc: env('EXPO_PUBLIC_QORE_TESTNET_SVM_RPC_URL', 'https://svm-testnet.qore.host'),
      websocket: env('EXPO_PUBLIC_QORE_TESTNET_WS_URL', 'wss://rpc-testnet.qore.host/websocket'),
      evmWs: env('EXPO_PUBLIC_QORE_TESTNET_EVM_WS_URL', 'wss://evm-ws-testnet.qore.host'),
    },
  },
};

export const defaultNetworkKey: NetworkKey = process.env.EXPO_PUBLIC_QORE_NETWORK === 'testnet' ? 'testnet' : 'mainnet';
export const networkConfig = qoreNetworks[defaultNetworkKey];

export function resolveNetworkKey(value?: string | null): NetworkKey {
  return value === 'testnet' ? 'testnet' : 'mainnet';
}

export function getNetworkConfig(networkKey?: string | null) {
  return qoreNetworks[resolveNetworkKey(networkKey)];
}

function sdkEndpointOverrides(networkKey?: string | null) {
  const config = getNetworkConfig(networkKey);
  return Object.fromEntries(
    Object.entries({
      rest: config.endpoints.rest,
      grpc: config.endpoints.grpc,
      rpc: config.endpoints.rpc,
      evmRpc: config.endpoints.evmRpc,
      evmWs: config.endpoints.evmWs,
      svmRpc: config.endpoints.svmRpc,
    }).filter(([, value]) => Boolean(value)),
  );
}

export function getRpcStatus(networkKey?: string | null) {
  const config = getNetworkConfig(networkKey);
  return {
    enabled: Boolean(config.endpoints.rpc && config.endpoints.rest),
    label: config.shortName,
    networkKey: config.key,
    rpcUrl: config.endpoints.rpc,
    restUrl: config.endpoints.rest,
    evmRpcUrl: config.endpoints.evmRpc,
    svmRpcUrl: config.endpoints.svmRpc,
  };
}

export const rpcStatus = getRpcStatus(defaultNetworkKey);

// Verified against /cosmos/bank/v1beta1/supply — QOR is currently the only
// on-chain token. New launches (e.g. QUSDT) appear automatically via balance
// auto-discovery or manual import; never list tokens that don't exist yet.
export const defaultTokens = [
  { symbol: 'QOR', name: 'QoreChain', denom: 'uqor', balance: '0', vm: 'Native', decimals: 6, color: '#E8E0C2', tag: 'Native', priceLabel: 'No price', usdValue: '$0.00', addressModes: ['Native'] },
];

export const denomSymbols = { uqor: 'QOR', qusdt: 'QUSDT' };

/**
 * Decode a dapp's SIGN_MODE_DIRECT payload into the coins that would LEAVE the
 * wallet. Without this an approval can only show opaque metadata (chain, byte
 * size) while real funds move — the user has no way to see the spend.
 * Fees are excluded; this is strictly what the messages themselves transfer.
 */
export function summarizeDappSignDoc(bodyB64) {
  const empty = { spends: [], action: 'Native transaction', movesValue: false, messageCount: 0, contract: undefined, decoded: false };
  try {
    const body = TxBody.decode(b64ToBytes(String(bodyB64 || '')));
    const collected = [];
    const actions = [];
    let contract;

    const addCoin = (coin) => {
      const denom = String(coin?.denom || '');
      const amount = String(coin?.amount || '0');
      if (!denom || !/^\d+$/.test(amount) || amount === '0') return;
      collected.push({ denom, amount });
    };

    for (const message of body.messages) {
      const type = String(message.typeUrl || '');
      if (type === '/cosmwasm.wasm.v1.MsgExecuteContract') {
        const decoded = MsgExecuteContract.decode(message.value);
        contract = decoded.contract || contract;
        // `funds` ride along with the call — this is what a dapp top-up
        // spends, and what was previously invisible in the approval.
        (decoded.funds || []).forEach(addCoin);
        actions.push('Contract call');
        continue;
      }
      if (type === '/cosmos.bank.v1beta1.MsgSend') {
        const decoded = MsgSend.decode(message.value);
        (decoded.amount || []).forEach(addCoin);
        actions.push('Send');
        continue;
      }
      if (type.endsWith('MsgExecuteProgram')) { actions.push('SVM transaction'); continue; }
      if (/MsgEthereumTx/.test(type)) { actions.push('EVM transaction'); continue; }
      if (/MsgRegisterAuthenticator/.test(type)) { actions.push('Link signer'); continue; }
      if (/swap/i.test(type)) { actions.push('Swap'); continue; }
      if (/MsgTransfer$/.test(type)) { actions.push('IBC transfer'); continue; }
      actions.push(String(type.split('.').pop() || 'Transaction').replace(/^Msg/, ''));
    }

    // One line per denom, even when several messages spend the same token.
    const merged = new Map();
    for (const coin of collected) {
      const previous = merged.get(coin.denom);
      const total = previous ? (BigInt(previous.amount) + BigInt(coin.amount)).toString() : coin.amount;
      merged.set(coin.denom, { denom: coin.denom, amount: total });
    }

    const spends = [...merged.values()].map((coin) => ({
      denom: coin.denom,
      amount: coin.amount,
      symbol: symbolForDenom(coin.denom),
      // Native denoms are 6dp. Anything else is shown raw rather than guessed
      // at, so a displayed number is never silently wrong by 10^n.
      display: /^u/.test(coin.denom) ? displayNativeBase(coin.amount, 6) : coin.amount,
    }));

    return {
      spends,
      action: actions[0] || 'Native transaction',
      movesValue: spends.length > 0,
      messageCount: body.messages.length,
      contract,
      decoded: true,
    };
  } catch {
    return empty;
  }
}

export function symbolForDenom(denom = '') {
  return denomSymbols[denom] || String(denom).replace(/^u/, '');
}

function metadataDecimals(metadata) {
  const display = metadata?.denom_units?.find((unit) => unit.denom === metadata.display);
  return Number(display?.exponent ?? 6);
}

async function fetchNativeMetadata(client, denom) {
  try {
    const response = await client.rest.get(`/cosmos/bank/v1beta1/denoms_metadata/${encodeURIComponent(denom)}`);
    return response?.metadata || null;
  } catch {
    return null;
  }
}
function normalizeAmount(value) {
  const amount = String(value || '0').trim();
  if (!amount || amount === '.') return '0';
  return amount;
}

function hexFromBytes(value): `0x${string}` {
  if (typeof value === 'string') return (value.startsWith('0x') ? value : `0x${value}`) as `0x${string}`;
  return `0x${Array.from(value || []).map((byte: any) => Number(byte).toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
}

function txExplorerUrl(config, hash) {
  return hash ? `${config.explorerUrl.replace(/\/$/, '')}/tx/${hash}` : '';
}

function displayNativeBase(amount, exponent = 6) {
  try {
    return fromBase(String(amount || '0'), { exponent });
  } catch {
    return '0';
  }
}

function formatTokenBalance(token, amount) {
  if (token.vm === 'Native') return displayNativeBase(amount, token.decimals ?? 6);
  try {
    return formatUnits(BigInt(amount || 0), token.decimals || 18);
  } catch {
    return '0';
  }
}

function tokenBalanceFromMap(token, balances) {
  const found = balances.find((coin) => coin.denom === token.denom);
  return found?.amount || '0';
}

function tokenUsdValue(token, balance, qorPriceUsd = null) {
  const numeric = Number.parseFloat(balance || '0');
  if (!Number.isFinite(numeric)) return '$0.00';
  if (token.symbol === 'QUSDT') return formatUsdDisplay(numeric);
  if (token.symbol === 'QOR' && qorPriceUsd) return formatUsdDisplay(numeric * qorPriceUsd);
  return '$0.00';
}

const MARKET_API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL || 'https://aegis-ai-api.fly.dev';
const COINGECKO_QOR_URL = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=qorechain&price_change_percentage=24h&sparkline=false';
type QorMarketQuote = { price: number | null; change24h: number | null; marketCapUsd: number | null; circulatingSupply: number | null; fullyDilutedValuationUsd: number | null; source: 'coingecko' | 'dex' | 'unavailable' };
const qorMarketCache = new Map();
const qorMarketInflight = new Map();

function positivePrice(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function optionalNumber(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchJsonWithTimeout(url, timeoutMs = 5_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBackendQorMarket() {
  const data = await fetchJsonWithTimeout(`${MARKET_API_BASE_URL}/api/market/qor`);
  const price = positivePrice(data?.priceUsd);
  if (price == null) throw new Error('Invalid backend QOR price');
  return { price, change24h: optionalNumber(data?.change24h), marketCapUsd: optionalNumber(data?.marketCapUsd), circulatingSupply: optionalNumber(data?.circulatingSupply), fullyDilutedValuationUsd: optionalNumber(data?.fullyDilutedValuationUsd), source: 'coingecko' } as QorMarketQuote;
}

async function fetchCoinGeckoQorMarket() {
  const data = await fetchJsonWithTimeout(COINGECKO_QOR_URL);
  const market = Array.isArray(data) ? data[0] : null;
  const price = positivePrice(market?.current_price);
  if (price == null) throw new Error('Invalid CoinGecko QOR price');
  return { price, change24h: optionalNumber(market?.price_change_percentage_24h), marketCapUsd: optionalNumber(market?.market_cap), circulatingSupply: optionalNumber(market?.circulating_supply), fullyDilutedValuationUsd: optionalNumber(market?.fully_diluted_valuation), source: 'coingecko' } as QorMarketQuote;
}

async function fetchDexQorMarket(networkKey) {
  const route = await fetchAmmRouteStatus({ networkKey, denomIn: 'uqor', denomOut: 'qusdt', amountIn: '1' });
  if (!route.available) return { price: null, change24h: null, marketCapUsd: null, circulatingSupply: null, fullyDilutedValuationUsd: null, source: 'unavailable' } as QorMarketQuote;
  const rawOut = route.quote?.amount_out ?? route.quote?.amountOut;
  const price = positivePrice(fromBase(String(rawOut ?? '0'), { exponent: 6 }));
  return { price, change24h: null, marketCapUsd: null, circulatingSupply: null, fullyDilutedValuationUsd: null, source: price == null ? 'unavailable' : 'dex' } as QorMarketQuote;
}

async function fetchQorMarket(networkKey) {
  if (networkKey === 'testnet') {
    if ((await fetchRemoteConfig()).testnetQorPriceEnabled) return fetchQorMarket('mainnet');
    return { price: null, change24h: null, marketCapUsd: null, circulatingSupply: null, fullyDilutedValuationUsd: null, source: 'unavailable' } as QorMarketQuote;
  }
  const cached = qorMarketCache.get(networkKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.quote;
  const pending = qorMarketInflight.get(networkKey);
  if (pending) return pending;

  const request = (async () => {
    let quote: QorMarketQuote | null = null;
    if (networkKey === 'mainnet') {
      try { quote = await fetchBackendQorMarket(); } catch {}
      // Older deployments may expose only price/change. Supplement missing
      // token statistics directly until the updated backend is deployed.
      if (quote && (quote.marketCapUsd == null || quote.circulatingSupply == null || quote.fullyDilutedValuationUsd == null)) {
        try { quote = await fetchCoinGeckoQorMarket(); } catch {}
      }
      if (!quote) {
        try { quote = await fetchCoinGeckoQorMarket(); } catch {}
      }
    }
    if (!quote) {
      try { quote = await fetchDexQorMarket(networkKey); } catch {}
    }
    quote ||= { price: null, change24h: null, marketCapUsd: null, circulatingSupply: null, fullyDilutedValuationUsd: null, source: 'unavailable' };
    qorMarketCache.set(networkKey, { quote, at: Date.now() });
    if (quote.price != null) recordPriceSnapshot(networkKey, quote.price).catch?.(() => {});
    return quote;
  })().finally(() => qorMarketInflight.delete(networkKey));

  qorMarketInflight.set(networkKey, request);
  return request;
}

async function fetchQorPriceUsd(networkKey) {
  return (await fetchQorMarket(networkKey)).price;
}

/** CoinGecko's 24h Mainnet change when available; otherwise the existing
 * locally accrued DEX trend. */
export async function fetchQorChange24h(networkKey = defaultNetworkKey) {
  const quote = await fetchQorMarket(networkKey);
  if (quote.change24h != null) return quote.change24h;
  if (quote.price == null) return null;
  return getPriceChange24h(networkKey === 'testnet' ? 'mainnet' : networkKey, quote.price);
}

export function inferRecipientVm(address = '') {
  const clean = String(address || '').trim();
  if (/^qor1/i.test(clean)) return 'Native';
  if (/^0x[0-9a-fA-F]{40}$/.test(clean)) return 'EVM';
  return 'SVM';
}

export async function fetchQorTransferBalance(wallet, networkKey) {
  const address = wallet?.accounts?.native?.address;
  if (!address) throw new Error('Missing native wallet address.');
  const rest = getNetworkConfig(networkKey).endpoints.rest.replace(/\/$/, '');
  const url = `${rest}/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}/by_denom?denom=uqor`;
  const { balance } = await fetchJsonWithTimeout(url, 10_000);
  if (balance?.denom !== 'uqor' || !/^\d+$/.test(balance.amount)) throw new Error('Invalid QOR balance response.');
  return { ...defaultTokens[0], balance: fromBase(balance.amount, { exponent: 6 }) };
}

export async function fetchWalletAssets(wallet, networkKey = defaultNetworkKey, includeMarket = true) {

  if (!wallet?.accounts) return defaultTokens;

  const config = getNetworkConfig(networkKey);
  const client = createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) });

  let imported = [];
  try {
    imported = await getImportedTokens(config.key);
  } catch {}
  const tokens = [
    ...defaultTokens,
    ...imported.filter((token) => isNativeToken(token) && !defaultTokens.some((known) => known.denom === token.denom)),
  ].map((token) => ({ ...token, network: config.shortName, status: 'pending' }));

  let nativeBalances = [];
let qorPriceUsd = null;
let qorMarket = null;

const [balancesResult, marketResult] = await Promise.allSettled([
  client.rest.getAllBalances(wallet.accounts.native.address),
  includeMarket ? fetchQorMarket(config.key) : Promise.resolve(null),
]);

if (balancesResult.status === 'rejected') {
  throw balancesResult.reason instanceof Error
    ? balancesResult.reason
    : new Error('Unable to refresh wallet balances.');
}

if (balancesResult.status === 'fulfilled') {
  nativeBalances = balancesResult.value?.balances || [];
}

if (marketResult.status === 'fulfilled' && marketResult.value) {
  qorMarket = marketResult.value;
  qorPriceUsd = marketResult.value.price;
}

  const discoveredDenoms = nativeBalances
    .map((coin) => coin?.denom)
    .filter((denom) => denom && !tokens.some((token) => token.denom === denom));
  const metadataEntries = await Promise.all(
    discoveredDenoms.map(async (denom) => [denom, await fetchNativeMetadata(client, denom)] as const),
  );
  const metadataByDenom = new Map(metadataEntries);
  // Auto-discover: any denom the wallet holds but doesn't track yet becomes a
  // token row, so received tokens never need a manual import.
  for (const coin of nativeBalances) {
    if (coin?.denom && !tokens.some((token) => token.denom === coin.denom)) {
      const metadata = metadataByDenom.get(coin.denom);
      tokens.push({
        symbol: metadata?.symbol || symbolForDenom(coin.denom),
        name: metadata?.name || 'QoreChain token',
        denom: coin.denom,
        vm: 'Native',
        decimals: metadataDecimals(metadata),
        tag: 'Native',
        priceLabel: 'No price',
        usdValue: '$0.00',
        addressModes: ['Native'],
        discovered: true,
        network: config.shortName,
        status: 'pending',
      });
    }
  }

  // Imported ERC-20 tokens live on the EVM lane — read balanceOf per token.
  const erc20Balances = new Map();
  const evmTokens = tokens.filter((token) => token.erc20Address);
  if (evmTokens.length && config.endpoints.evmRpc) {
    try {
      const evmClient = await createEvmClient({ rpcUrl: config.endpoints.evmRpc, chainId: config.evmChainId });
      await Promise.all(
        evmTokens.map(async (token) => {
          try {
            const raw = await erc20.balanceOf(evmClient.publicClient, token.erc20Address, wallet.accounts.evm.address);
            erc20Balances.set(token.erc20Address, raw.toString());
          } catch {}
        }),
      );
    } catch {}
  }

  const svmBalances = new Map();
  const svmTokens = tokens.filter((token) => token.svmMint);
  if (svmTokens.length && config.endpoints.svmRpc) {
    await Promise.all(svmTokens.map(async (token) => {
      try {
        const mint = new PublicKey(token.svmMint);
        const owner = new PublicKey(wallet.accounts.svm.address);
        const account = await svmAccountInfo(config.key, getAssociatedTokenAddress(mint, owner));
        if (account && account.data.length >= 72) svmBalances.set(token.svmMint, readU64Le(account.data, 64).toString());
      } catch {}
    }));
  }

  return tokens.map((token) => {
    const raw = token.svmMint
      ? svmBalances.get(token.svmMint) || '0'
      : token.erc20Address
      ? erc20Balances.get(token.erc20Address) || '0'
      : tokenBalanceFromMap(token, nativeBalances);
    const balance = formatTokenBalance(token, raw);
    const priceLabel =
      token.symbol === 'QOR' && qorPriceUsd
        ? formatUsdPrice(qorPriceUsd)
        : token.priceLabel;
    return {
      ...token,
      rawBalance: raw,
      balance,
      // Comma-grouped display string; `balance` stays raw for math.
      balanceDisplay: formatAmountDisplay(balance),
      priceLabel,
      priceDetailLabel: token.symbol === 'QOR' && qorPriceUsd ? formatUsdPriceDetail(qorPriceUsd) : token.priceDetailLabel,
      marketCapUsd: token.symbol === 'QOR' ? qorMarket?.marketCapUsd ?? null : null,
      circulatingSupply: token.symbol === 'QOR' ? qorMarket?.circulatingSupply ?? null : null,
      fullyDilutedValuationUsd: token.symbol === 'QOR' ? qorMarket?.fullyDilutedValuationUsd ?? null : null,
      change24h: token.symbol === 'QOR' ? qorMarket?.change24h ?? null : null,
      usdValue: tokenUsdValue(token, balance, qorPriceUsd),
      status: 'live',
    };
  });
}

/**
 * Validate a token identifier against the chain before importing it.
 * - Native denoms: bank metadata gives symbol/name/decimals; supply confirms existence.
 * - 0x addresses: ERC-20 metadata read on the EVM lane.
 * - SVM base58 addresses: SPL mint data + optional Metaplex metadata.
 */
export async function lookupDenom(denom, networkKey = defaultNetworkKey) {
  const raw = String(denom || '').trim();

  if (/^0x[0-9a-fA-F]{40}$/.test(raw) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) {
    throw new Error('Only native QoreChain denoms are available right now.');
  }

  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    const config = getNetworkConfig(networkKey);
    if (!config.endpoints.evmRpc) throw new Error(`${config.shortName} has no EVM endpoint configured.`);
    const evmClient = await createEvmClient({ rpcUrl: config.endpoints.evmRpc, chainId: config.evmChainId });
    try {
      const meta = await erc20.metadata(evmClient.publicClient, raw as any);
      return {
        exists: true,
        kind: 'erc20',
        denom: raw.toLowerCase(),
        erc20Address: raw,
        symbol: meta.symbol || 'TOKEN',
        name: meta.name || 'EVM token',
        decimals: Number(meta.decimals) || 18,
      };
    } catch {
      throw new Error('No ERC-20 token was found at that address on the QoreChain EVM lane.');
    }
  }

  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) {
    try {
      const mint = new PublicKey(raw);
      const account = await svmAccountInfo(networkKey, mint);
      if (!account || account.owner !== TOKEN_PROGRAM_ID.toBase58() || account.data.length < 46 || account.data[45] !== 1) throw new Error('not-mint');
      const metadata = await svmTokenMetadata(networkKey, mint);
      const mintAddress = mint.toBase58();
      return {
        exists: true,
        kind: 'spl',
        denom: `svm:${mintAddress}`,
        svmMint: mintAddress,
        symbol: (metadata?.symbol || `SVM-${mintAddress.slice(0, 4)}`).toUpperCase(),
        name: metadata?.name || 'SVM token',
        decimals: Number(account.data[44]),
      };
    } catch {
      throw new Error('No SPL token mint was found at that address on the QoreChain SVM lane.');
    }
  }

  const clean = raw.toLowerCase();
  if (!/^[a-z][a-z0-9/:._-]{1,60}$/.test(clean)) {
    throw new Error('Enter a native denom, a 0x ERC-20 contract, or an SVM token mint address.');
  }

  const config = getNetworkConfig(networkKey);
  const client = createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) });

  const metadata = await fetchNativeMetadata(client, clean);

  let supply = null;
  try {
    const response = await client.rest.get('/cosmos/bank/v1beta1/supply/by_denom', { denom: clean });
    supply = response?.amount || null;
  } catch {}

  const exists = Boolean(metadata) || Boolean(supply?.amount && supply.amount !== '0');

  return {
    exists,
    kind: 'native',
    denom: clean,
    symbol: metadata?.symbol || symbolForDenom(clean),
    name: metadata?.name || 'QoreChain token',
    decimals: metadataDecimals(metadata),
  };
}

export async function fetchWalletNfts(wallet, networkKey = defaultNetworkKey) {
  if (!wallet?.accounts) return [];
  const config = getNetworkConfig(networkKey);
  const client = createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) });
  try {
    const response: any = await client.rest.get('/cosmos/nft/v1beta1/nfts', {
      owner: wallet.accounts.native.address,
      'pagination.limit': 50,
    });
    return (response?.nfts || []).map((nft: any) => ({
      classId: nft.class_id,
      id: nft.id,
      uri: nft.uri || '',
      name: `${symbolForDenom(nft.class_id)} #${nft.id}`,
    }));
  } catch {
    return [];
  }
}

export async function submitNftTransfer({ mnemonic, derivationType = 'unified', accountIndex = 0, classId, id, toAddress, networkKey = defaultNetworkKey }) {
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');
  const receiver = String(toAddress || '').trim();
  if (!/^qor1[0-9a-z]{10,}$/i.test(receiver)) {
    throw new Error('NFTs transfer between qor1 native addresses. Enter a valid qor1… recipient.');
  }

  const config = getNetworkConfig(networkKey);
  const status = getRpcStatus(networkKey);
  if (!status.enabled) {
    throw new Error('Network connection is unavailable. Try again later.');
  }

  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  const message = {
    typeUrl: '/cosmos.nft.v1beta1.MsgSend',
    value: { classId: String(classId), id: String(id), sender: account.cosmos, receiver },
  };
  if (!qorechainRegistry().lookupType(message.typeUrl)) {
    throw new Error('NFT transfers are unavailable until QoreChain adds NFT message support to the SDK.');
  }

  const result = await submitHybridMessages({
    mnemonic,
    derivationType,
    accountIndex,
    messages: [message],
    memo: '',
    networkKey: config.key,
  });
  const txHash = result.transactionHash;
  return {
    network: config.shortName,
    txHash,
    quantumSecured: true,
    explorerUrl: txHash ? txExplorerUrl(config, txHash) : '',
  };
}

function transferDetailsFromTx(tx, address, units: SwapUnits) {
  try {
    const messages = tx?.tx?.body?.messages || [];
    const swap = swapActivity(tx, address, units);
    if (swap) return swap;
    const message = messages[0] || {};
    const type = String(message['@type'] || '');
    const messageType = (entry) => String(entry?.['@type'] || '');
    const delegateMessage = messages.find((entry) => /MsgDelegate$/.test(messageType(entry)));
    const undelegateMessage = messages.find((entry) => /MsgUndelegate$/.test(messageType(entry)));
    const redelegateMessage = messages.find((entry) => /MsgBeginRedelegate$/.test(messageType(entry)));
    const rewardMessages = messages.filter((entry) => /MsgWithdrawDelegatorReward$/.test(messageType(entry)));
    const stakingMessage = delegateMessage || undelegateMessage || redelegateMessage;
    const stakingCoin = stakingMessage?.amount || {};
    const stakingAmount = stakingCoin?.amount ? displayNativeBase(stakingCoin.amount, 6) : '';

    // Restaking is one atomic tx: withdraw one or more reward messages, then
    // delegate the claimed amount. Detect the combination before inspecting
    // only the first message so Activity never mislabels it as a plain claim.
    if (rewardMessages.length && delegateMessage) {
      return {
        kind: 'stake',
        title: 'Rewards restaked',
        transactionType: 'Restake rewards',
        symbol: 'QOR',
        amount: stakingAmount,
        validatorAddress: delegateMessage.validator_address,
      };
    }
    if (undelegateMessage) {
      return {
        kind: 'stake',
        title: 'Unstaking started',
        transactionType: 'Unstake',
        symbol: symbolForDenom(stakingCoin.denom || 'uqor'),
        amount: stakingAmount,
        validatorAddress: undelegateMessage.validator_address,
      };
    }
    if (redelegateMessage) {
      return {
        kind: 'stake',
        title: 'Stake moved',
        transactionType: 'Move stake',
        symbol: symbolForDenom(stakingCoin.denom || 'uqor'),
        amount: stakingAmount,
        validatorAddress: redelegateMessage.validator_src_address,
        destinationValidatorAddress: redelegateMessage.validator_dst_address,
      };
    }
    if (delegateMessage) {
      return {
        kind: 'stake',
        title: 'Delegated',
        transactionType: 'Delegate',
        symbol: symbolForDenom(stakingCoin.denom || 'uqor'),
        amount: stakingAmount,
        validatorAddress: delegateMessage.validator_address,
      };
    }
    if (rewardMessages.length) {
      return {
        kind: 'stake',
        title: 'Rewards claimed',
        transactionType: 'Claim rewards',
        symbol: 'QOR',
        validatorAddress: rewardMessages.length === 1 ? rewardMessages[0].validator_address : '',
      };
    }
    if (type.endsWith('MsgSend')) {
      const outgoing = message.from_address === address;
      const coin = (message.amount || [])[0] || {};
      const symbol = symbolForDenom(coin.denom);
      return {
        kind: outgoing ? 'send' : 'receive',
        // No symbol in the title — the amount column already shows "+100 QOR".
        title: outgoing ? 'Sent' : 'Received',
        symbol,
        amount: displayNativeBase(coin.amount, 6),
        counterparty: outgoing ? message.to_address : message.from_address,
      };
    }
    if (/MsgRegisterPQCKey(?:V2)?$/.test(type)) {
      // Keep the real tx status (don't dress a failed duplicate up as done);
      // failed duplicates are filtered out of the feed entirely below.
      return {
        kind: 'security',
        title: 'Quantum security enabled',
        symbol: 'QOR',
        description: 'Your wallet registered its quantum security key before its first protected transaction. This happens once per wallet.',
      };
    }
    if (type.endsWith('MsgExecuteProgram')) return { kind: 'contract', title: 'SVM transaction', symbol: 'QOR' };
    if (type.endsWith('MsgExecuteContract')) return { kind: 'contract', title: 'Contract call', symbol: 'QOR' };
    if (/MsgEthereumTx/.test(type)) return { kind: 'contract', title: 'EVM transaction', symbol: 'QOR' };
    if (/RegisterAuthenticator/i.test(type)) return { kind: 'security', title: 'Signer linked', symbol: 'QOR' };
    if (/RevokeAuthenticator/i.test(type)) return { kind: 'security', title: 'Signer removed', symbol: 'QOR' };
    if (/MsgCrossVMCall/.test(type)) return { kind: 'contract', title: 'Cross-VM call', symbol: 'QOR' };
    if (/MsgStoreCode|MsgInstantiateContract/.test(type)) return { kind: 'contract', title: 'Contract deploy', symbol: 'QOR' };
    if (/MsgVote|MsgSubmitProposal/.test(type)) return { kind: 'gov', title: 'Governance', symbol: 'QOR' };
    if (/MsgTransfer$/.test(type)) return { kind: 'bridge', title: 'IBC transfer', symbol: 'QOR' };
    if (/swap/i.test(type)) {
      const coin = message.token_in || {};
      return {
        kind: 'swap',
        title: 'Swap',
        symbol: symbolForDenom(coin.denom),
        amount: coin.amount ? displayNativeBase(coin.amount, 6) : '',
      };
    }
  } catch {}
  return {};
}

function parseTxResponses(response, config, source, address, units: SwapUnits, fallbackSymbol = 'QOR') {
  return (response?.tx_responses || []).map((tx) => ({
    hash: tx.txhash,
    title: source,
    // QOR unless the parsed message says otherwise: fees are always uqor, so
    // no QoreChain tx is "token-less".
    symbol: fallbackSymbol,
    // Plain "Failed" in lists — "(7)" reads like a count; the numeric code
    // is carried separately for the detail screen.
    status: Number(tx.code || 0) === 0 ? 'Success' : 'Failed',
    errorCode: Number(tx.code || 0) !== 0 ? String(tx.code) : '',
    height: tx.height,
    timestamp: tx.timestamp,
    explorerUrl: txExplorerUrl(config, tx.txhash),
    ...transferDetailsFromTx(tx, address, units),
  }));
}

// Cosmos SDK 0.50+ expects `query`; older REST edges still want `events`.
async function queryNativeTxs(client, filter) {
  try {
    return await client.rest.get('/cosmos/tx/v1beta1/txs', {
      query: filter,
      order_by: 'ORDER_BY_DESC',
      'pagination.limit': 10,
    });
  } catch (caught) {
    return client.rest.get('/cosmos/tx/v1beta1/txs', {
      events: filter,
      order_by: 'ORDER_BY_DESC',
      'pagination.limit': 10,
    });
  }
}

export async function fetchWalletActivity(wallet, networkKey = defaultNetworkKey) {
  if (!wallet?.accounts) return [];

  const config = getNetworkConfig(networkKey);
  const client = createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) });
  const address = wallet.accounts.native.address;
  const rows = [];

  const history = await Promise.all([
    queryNativeTxs(client, `message.sender='${address}'`).catch(() => null),
    queryNativeTxs(client, `transfer.recipient='${address}'`).catch(() => null),
  ]);
  const units: SwapUnits = new Map([['uqor', { symbol: 'QOR', decimals: 6 }]]);
  const metadataRequests = new Map<string, Promise<void>>();
  const loadUnit = (denom: string) => {
    if (!denom || units.has(denom)) return;
    if (!metadataRequests.has(denom)) {
      metadataRequests.set(denom, fetchNativeMetadata(client, denom).then(meta => {
        const unit = meta?.denom_units?.find(u => u.denom === meta.display);
        if (meta?.base === denom && unit && Number.isInteger(unit.exponent) && unit.exponent >= 0 && unit.exponent <= 255) {
          units.set(denom, { symbol: meta.symbol || denom, decimals: unit.exponent });
        }
      }));
    }
    return metadataRequests.get(denom);
  };
  const loadSwapUnits = async tx => {
    const msg = swapMessage(tx, address);
    if (msg) await Promise.all([loadUnit(msg.token_in?.denom), loadUnit(msg.denom_out)]);
  };
  for (const page of history) {
    await Promise.all((page?.tx_responses || []).map(loadSwapUnits));
    rows.push(...parseTxResponses(page, config, 'Transaction', address, units));
  }

  // Merge locally-tracked sends (pending / failed / just-confirmed) so they
  // always appear — even before, or when they never reach, on-chain history.
  // Pushed AFTER the on-chain rows so a confirmed on-chain entry wins the
  // dedup for a matching hash; failed/pending locals keep their own row.
  try {
    const local = await getLocalTxs(networkKey, address);
    const timestampedLocal = await Promise.all(local.map(async (entry) => {
      if (entry.kind === 'swap' && entry.hash) {
        let receipt = rows.find(row => row.hash?.toUpperCase() === entry.hash.toUpperCase() && row.swap);
        const needsDetails = !entry.swap?.outputSymbol || (entry.status === 'Success' && !entry.swap?.received);
        if (!receipt && (needsDetails || entry.status === 'Pending')) {
          // A saved swap can be older than both pages of recent account history.
          try {
            const data = await client.rest.get<{ tx_response?: { txhash?: string } }>('/cosmos/tx/v1beta1/txs/' + entry.hash);
            if (data?.tx_response?.txhash?.toUpperCase() === entry.hash.toUpperCase()) {
              await loadSwapUnits(data.tx_response);
              [receipt] = parseTxResponses({ tx_responses: [data.tx_response] }, config, 'Transaction', address, units);
            }
          } catch {}
        }
        if (receipt?.swap) {
          const patch = { status: receipt.status, height: receipt.height, timestamp: receipt.timestamp,
            errorCode: receipt.errorCode, amount: receipt.amount, symbol: receipt.symbol, swap: receipt.swap };
          if (entry.status !== receipt.status || entry.timestamp !== receipt.timestamp ||
              JSON.stringify(entry.swap) !== JSON.stringify(receipt.swap)) {
            await updateLocalTx(networkKey, address, entry.id, patch).catch(() => {});
          }
          return { ...entry, ...patch };
        }
      }
      if (!entry.timestamp && entry.hash && !/^pending$/i.test(entry.status || '') && !entry.hash.startsWith('0x')) {
        try {
          const response: any = await client.rest.get(`/cosmos/tx/v1beta1/txs/${entry.hash}`);
          const chainTimestamp = String(response?.tx_response?.timestamp || '');
          if (chainTimestamp) {
            updateLocalTx(networkKey, address, entry.id, { timestamp: chainTimestamp }).catch(() => {});
            return { ...entry, timestamp: chainTimestamp };
          }
        } catch {}
      }
      return entry;
    }));
    rows.push(
      ...timestampedLocal.map((entry) => ({
        id: entry.id,
        swap: entry.swap,
        hash: entry.hash || entry.id,
        title: entry.title || 'Transaction',
        errorCode: entry.errorCode || '',
        status: entry.status || 'Pending',
        kind: entry.kind,
        transactionType: entry.transactionType,
        symbol: entry.symbol,
        amount: entry.amount,
        counterparty: entry.counterparty,
        validatorAddress: entry.validatorAddress,
        destinationValidatorAddress: entry.destinationValidatorAddress,
        explorerUrl: entry.explorerUrl || (entry.hash ? txExplorerUrl(config, entry.hash) : ''),
        height: entry.height || '',
        // Pending entries may show submission time. Settled entries only show
        // a chain timestamp resolved above, never the local button-tap time.
        timestamp: entry.timestamp || (/^pending$/i.test(entry.status || '') ? new Date(entry.at || Date.now()).toISOString() : undefined),
      })),
    );
  } catch (caught) {}

  // Chain rows are pushed first. Merge matching local rows by canonical hash
  // so the chain status, height and timestamp always win while richer local
  // transfer labels can fill any generic fields.
  const byHash = new Map<string, any>();
  for (const row of rows) {
    if (!row.hash || !isNativeActivity(row)) continue;
    // Failed duplicate key registrations are protocol noise (the key was
    // already registered) — confusing in a user's history, so drop them.
    if (row.kind === 'security' && /fail/i.test(row.status || '')) continue;
    const key = String(row.hash).startsWith('local_') ? String(row.hash) : String(row.hash).trim().toUpperCase();
    const existing = byHash.get(key);
    if (!existing) {
      byHash.set(key, row);
      continue;
    }
    byHash.set(key, {
      ...row,
      ...existing,
      title: existing.title === 'Transaction' && row.title && row.title !== 'Transaction' ? row.title : existing.title,
      kind: existing.kind || row.kind,
      transactionType: existing.transactionType || row.transactionType,
      symbol: existing.symbol || row.symbol,
      amount: existing.amount || row.amount,
      counterparty: existing.counterparty || row.counterparty,
      validatorAddress: existing.validatorAddress || row.validatorAddress,
      destinationValidatorAddress: existing.destinationValidatorAddress || row.destinationValidatorAddress,
    });
  }
  const unique = [...byHash.values()];
  unique.sort((a, b) => {
    if (a.timestamp && b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
    return Number(b.height || 0) - Number(a.height || 0);
  });
  return unique.slice(0, 12);
}

type AmmPool = { id: string; token_a: string; token_b: string; status: string; reserve_a: string; reserve_b: string };

async function activeAmmPools(client): Promise<AmmPool[]> {
  const [settings, markets] = await Promise.all([
    client.rest.get('/qorechain/amm/v1/params'),
    client.rest.get('/qorechain/amm/v1/pools'),
  ]);
  if (settings?.params?.enabled !== true) throw new Error('The AMM is disabled.');
  return markets.pools.filter((p: AmmPool) => p.status === 'active' && BigInt(p.reserve_a) > 0n && BigInt(p.reserve_b) > 0n);
}

export async function fetchSwapAssets(networkKey) {
  if (networkKey !== 'testnet') return [];
  const client = createClient({ network: 'testnet', endpoints: sdkEndpointOverrides('testnet') });
  const pools = await activeAmmPools(client);
  const denoms = [...new Set(pools.flatMap(p => [p.token_a, p.token_b]))];
  const assets = await Promise.all(denoms.map(async denom => {
    if (denom === 'uqor') return defaultTokens[0];
    const meta = await fetchNativeMetadata(client, denom);
    const unit = meta?.denom_units?.find(u => u.denom === meta.display);
    if (meta?.base !== denom || !unit || !Number.isInteger(unit.exponent) || unit.exponent < 0 || unit.exponent > 255) return null;
    return { denom, decimals: unit.exponent, symbol: meta.symbol || denom, name: meta.display, vm: 'Native', balance: '0' };
  }));
  return assets.filter(Boolean);
}

export async function fetchAmmRouteStatus({ networkKey = defaultNetworkKey, poolId = '', denomIn = 'uqor', denomOut = 'uusdc', amountIn = '0', amountOut = '0', mode = 'exact-in', inputDecimals = 6, outputDecimals = 6 } = {}) {
  try {
    const config = getNetworkConfig(networkKey);
    const client = createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) });
    const pools = await activeAmmPools(client);
    const pool = pools.find(p => (p.token_a === denomIn && p.token_b === denomOut) || (p.token_b === denomIn && p.token_a === denomOut));
    if (!pool || denomIn === denomOut) throw new Error('No active pool for this pair.');
    const exactIn = mode === 'exact-in';
    const side = exactIn ? 'in' : 'out';
    const amount = decimalToBaseUnits(exactIn ? amountIn : amountOut, exactIn ? inputDecimals : outputDecimals);
    if (amount <= 0n) throw new Error('Enter a positive amount.');
    const denom = encodeURIComponent(exactIn ? denomIn : denomOut);
    const path = `/qorechain/amm/v1/quote/exact_${side}?pool_id=${encodeURIComponent(pool.id)}&denom_${side}=${denom}&amount_${side}=${amount}`;
    const quote: any = await client.rest.get(path);
    const result = exactIn ? quote.amount_out : quote.amount_in;
    if (!/^[1-9]\d*$/.test(String(result))) throw new Error('The chain returned no executable quote.');
    return { available: true, poolId: pool.id, denomIn, denomOut, quote, detail: 'Live QoreChain quote.' };
  } catch (error) {
    return { available: false, poolId, denomIn, denomOut, quote: null, detail: error.message || 'Quote unavailable.' };
  }
}
export function shortAddress(address, head = 8, tail = 6) {
  if (!address) return 'Not derived';
  if (address.length <= head + tail + 3) return address;
  return `${address.slice(0, head)}...${address.slice(-tail)}`;
}

// â”€â”€ Backend auth â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The backend requires proof of address ownership: an EIP-191 signature over
// "AEGIS Auth v1\n{address}\n{timestamp}" made with the wallet's EVM key.
// Only the signature travels — no key material ever leaves the device.
let cachedAuthAccount: { cacheKey: string; account: any } | null = null;

// Single-flight: key derivation (PBKDF2) blocks the JS thread for ~1s, so
// concurrent callers must share one in-flight derivation instead of each
// missing the cache and deriving again.
let pendingAuthAccount: { cacheKey: string; promise: Promise<any> } | null = null;

async function getEvmViemAccount(source) {
  const { mnemonic, accountIndex } = walletDerivationOptions(source);
  const cacheKey = `${accountIndex}.${mnemonic}`;
  if (cachedAuthAccount?.cacheKey === cacheKey) return cachedAuthAccount.account;
  if (pendingAuthAccount?.cacheKey === cacheKey) return pendingAuthAccount.promise;
  const promise = (async () => {
    const derived = await deriveEvmAccount(mnemonic, { accountIndex });
    const { privateKeyToAccount } = await import('viem/accounts');
    cachedAuthAccount = { cacheKey, account: privateKeyToAccount(hexFromBytes(derived.privateKey)) };
    return cachedAuthAccount.account;
  })();
  pendingAuthAccount = { cacheKey, promise };
  try {
    return await promise;
  } finally {
    pendingAuthAccount = null;
  }
}

// Pre-derive the auth signing key off the critical path (fire-and-forget
// after unlock) so the first authed request doesn't stall the UI.
export function warmAuthAccount(source) {
  return getEvmViemAccount(source).catch(() => {});
}

export async function getAuthHeaders(source) {
  await getEvmViemAccount(source);
  const address = cachedAuthAccount.account.address.toLowerCase();
  const timestamp = String(Date.now());
  const signature = await cachedAuthAccount.account.signMessage({
    message: `AEGIS Auth v1\n${address}\n${timestamp}`,
  });
  return {
    'x-aegis-address': address,
    'x-aegis-timestamp': timestamp,
    'x-aegis-signature': signature,
  };
}

// â”€â”€ Dapp browser (EIP-1193 bridge) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The dapp browser injects a MetaMask-compatible provider; these helpers do
// the native-side work. QoreChain's EVM lane is PQC-exempt, so standard EVM
// signing is exactly what the chain expects for dapp interactions.

export async function dappSignMessage(walletSource, data) {
  const account = await getEvmViemAccount(walletSource);
  const message =
    typeof data === 'string' && data.startsWith('0x') ? { raw: data } : String(data ?? '');
  return account.signMessage({ message });
}

export async function dappSignRawHash(walletSource, hash) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(hash))) {
    const error: any = new Error('eth_sign requires a 32-byte 0x-prefixed hash.');
    error.code = 4200;
    throw error;
  }
  const account = await getEvmViemAccount(walletSource);
  return account.sign({ hash: hash as `0x${string}` });
}

export async function dappSignTypedData(walletSource, typedDataJson) {
  const account = await getEvmViemAccount(walletSource);
  const typed = typeof typedDataJson === 'string' ? JSON.parse(typedDataJson) : typedDataJson;
  return account.signTypedData(typed);
}

export async function dappSendTransaction(walletSource, tx, networkKey = defaultNetworkKey) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  const config = getNetworkConfig(networkKey);
  if (!config.endpoints.evmRpc) throw new Error(`${config.shortName} EVM JSON-RPC endpoint is unavailable.`);
  const account = await getEvmViemAccount(walletSource);
  const evmClient = await createEvmClient({ rpcUrl: config.endpoints.evmRpc, chainId: config.evmChainId });
  const walletClient = evmClient.getWalletClient(account);
  const request: any = { account, chain: evmClient.chain, to: tx.to ? toEvmAddress(tx.to) : tx.to };
  if (tx.value) request.value = BigInt(tx.value);
  if (tx.data && tx.data !== '0x') request.data = tx.data;
  if (tx.gas) request.gas = BigInt(tx.gas);
  if (tx.nonce !== undefined) request.nonce = Number(tx.nonce);
  if (tx.maxFeePerGas) request.maxFeePerGas = BigInt(tx.maxFeePerGas);
  if (tx.maxPriorityFeePerGas) request.maxPriorityFeePerGas = BigInt(tx.maxPriorityFeePerGas);
  return (walletClient as any).sendTransaction(request);
}

// eth_signTransaction: sign but do NOT broadcast — returns the raw signed tx
// hex. Missing fields (nonce/gas/fees/chainId) are filled from the network.
export async function dappSignTransaction(walletSource, tx, networkKey = defaultNetworkKey) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  const config = getNetworkConfig(networkKey);
  if (!config.endpoints.evmRpc) throw new Error(`${config.shortName} EVM JSON-RPC endpoint is unavailable.`);
  const account = await getEvmViemAccount(walletSource);
  const evmClient = await createEvmClient({ rpcUrl: config.endpoints.evmRpc, chainId: config.evmChainId });
  const walletClient = evmClient.getWalletClient(account);
  const request: any = { account, chain: evmClient.chain, to: tx.to ? toEvmAddress(tx.to) : tx.to };
  if (tx.value) request.value = BigInt(tx.value);
  if (tx.data && tx.data !== '0x') request.data = tx.data;
  if (tx.gas) request.gas = BigInt(tx.gas);
  if (tx.nonce !== undefined) request.nonce = Number(tx.nonce);
  if (tx.maxFeePerGas) request.maxFeePerGas = BigInt(tx.maxFeePerGas);
  if (tx.maxPriorityFeePerGas) request.maxPriorityFeePerGas = BigInt(tx.maxPriorityFeePerGas);
  const prepared = await (walletClient as any).prepareTransactionRequest(request);
  return (walletClient as any).signTransaction(prepared);
}

const bytesToB64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const b64ToBytes = (b64) => {
  const binary = atob(String(b64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

// â”€â”€ Cosmos (Keplr-compatible) dapp handlers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// QoreChain dapps use @qorechain/connect / wallet-adapter, which bakes the
// ML-DSA-87 extension into the tx body BEFORE calling the wallet's standard
// signDirect — so behaving exactly like Keplr here is the protocol-correct
// wallet role; the quantum layer is applied dapp-side per the SDK's design.

export async function dappCosmosGetKey(walletSource, networkKey = defaultNetworkKey) {
  const account = await getWalletAccount(walletSource);
  return {
    name: 'AEGIS Wallet',
    algo: 'secp256k1',
    bech32Address: account.cosmos,
    pubKeyB64: bytesToB64(accountPublicKeyBytes(account)),
  };
}

export async function dappCosmosExecuteContract(walletSource, networkKey, request) {
  const config = getNetworkConfig(networkKey);
  if (request?.chainId && request.chainId !== config.chainId) {
    throw new Error(`AEGIS is connected to ${config.chainId}; the dapp requested ${request.chainId}.`);
  }
  const walletOptions = walletDerivationOptions(walletSource);
  const account = await getWalletAccount(walletOptions);
  const contract = String(request?.contract || '').trim();
  const msg = request?.message;
  if (!isValidBech32(contract, 'qor')) throw new Error('The contract address is invalid.');
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('The contract message is invalid.');
  const funds = Array.isArray(request?.funds) ? request.funds.map((coin) => {
    const denom = String(coin?.denom || '');
    const amount = String(coin?.amount || '');
    if (!/^[a-z][a-z0-9/._-]{1,127}$/.test(denom) || !/^\d+$/.test(amount) || BigInt(amount) <= 0n) {
      throw new Error('The contract funds are invalid.');
    }
    return { denom, amount };
  }) : [];
  if (funds.length > 8) throw new Error('Too many contract funds were requested.');
  const result = await submitHybridMessages({
    ...walletOptions,
    networkKey,
    memo: String(request?.memo || '').slice(0, 256),
    gasFloor: 800000,
    registryTypes: [['/cosmwasm.wasm.v1.MsgExecuteContract', MsgExecuteContract]],
    messages: [{
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: MsgExecuteContract.fromPartial({
        sender: account.cosmos,
        contract,
        msg: new TextEncoder().encode(JSON.stringify(msg)),
        funds,
      }),
    }],
  });
  return result.transactionHash;
}

export async function dappCosmosSignDirect(walletSource, networkKey, { signerAddress, bodyB64, authB64, chainId, accountNumber }) {
  const config = getNetworkConfig(networkKey);
  if (chainId && chainId !== config.chainId) {
    throw new Error(`AEGIS is connected to ${config.chainId}; the dapp requested ${chainId}.`);
  }
  const account = await getWalletAccount(walletSource);
  if (signerAddress && signerAddress !== account.cosmos) {
    throw new Error('The requested Native signer does not match this wallet.');
  }

  // Dapp-relayed transactions (Keplr/CosmJS: connect, THEN later call
  // execute()) never send a registration message of their own — so unlike an
  // app-initiated send, nothing here would otherwise register the PQC key
  // before this tx's hybrid extension is checked. The chain then rejects with
  // "account has no PQC key" (code 8, codespace pqc). Register first, exactly
  // like an app-initiated broadcast does.
  const freshSequence = await ensurePqcRegistered(config, account);

  // Convert a normal Keplr/CosmJS request to QoreChain's eth-native hybrid form
  // so dapps do not need any Aegis-specific transaction integration.
  const incomingBody = TxBody.decode(b64ToBytes(bodyB64));
  if (NATIVE_ONLY_LAUNCH && incomingBody.messages.some((message) =>
    /MsgExecuteProgram$|MsgEthereumTx/.test(String(message.typeUrl || ''))
  )) {
    throw new Error(NATIVE_ONLY_ERROR);
  }
  const baseBody = TxBody.fromPartial({
    messages: incomingBody.messages,
    memo: incomingBody.memo,
    timeoutHeight: incomingBody.timeoutHeight,
    extensionOptions: incomingBody.extensionOptions.filter((option) => option.typeUrl !== HYBRID_SIG_TYPE_URL),
    nonCriticalExtensionOptions: incomingBody.nonCriticalExtensionOptions,
  });
  const b0 = TxBody.encode(baseBody).finish();
  const authInfo = AuthInfo.decode(b64ToBytes(authB64));
  if (authInfo.signerInfos.length !== 1) throw new Error('AEGIS supports one Native signer per transaction.');
  const native118 = account.derivationType === 'native118';
  const publicKeyType = native118 ? '/cosmos.crypto.secp256k1.PubKey' : ETHSECP256K1_PUBKEY_TYPE;
  const publicKeyBytes = accountPublicKeyBytes(account);
  authInfo.signerInfos[0].publicKey = {
    typeUrl: publicKeyType,
    value: PubKey.encode(PubKey.fromPartial({ key: publicKeyBytes })).finish(),
  };
  // The dapp fetched its sequence BEFORE calling in here — if registration
  // just ran, that captured value is now stale by exactly one (the
  // registration tx consumed it), so the corrected next sequence replaces it.
  if (freshSequence !== undefined) authInfo.signerInfos[0].sequence = freshSequence;
  const canonicalAuthInfo = AuthInfo.encode(authInfo).finish();
  const resolvedChainId = config.chainId;
  const version = await resolveSignBytesVersion({ chainId: resolvedChainId, rest: config.endpoints.rest });
  const framed = hybridSignBytes(version, resolvedChainId, b0, canonicalAuthInfo);
  // Standard Keplr dapps do not send a separate key-registration message.
  // Carry the key in the first hybrid signature so QoreChain auto-registers it
  // atomically with the protected dapp transaction.
  const hybrid = encodeHybridExtension(buildHybridSignatureExtension({
    algorithmId: AlgorithmDilithium5,
    signature: pqcSign(account.pqc.secretKey, framed),
    publicKey: account.pqc.publicKey,
  }));
  const finalBody = TxBody.encode(TxBody.fromPartial({
    messages: baseBody.messages,
    memo: baseBody.memo,
    timeoutHeight: baseBody.timeoutHeight,
    extensionOptions: [...baseBody.extensionOptions, hybrid],
    nonCriticalExtensionOptions: baseBody.nonCriticalExtensionOptions,
  })).finish();
  const acctNumber = BigInt(String(accountNumber ?? '0'));
  const signDocBytes = SignDoc.encode(SignDoc.fromPartial({ bodyBytes: finalBody, authInfoBytes: canonicalAuthInfo, chainId: resolvedChainId, accountNumber: acctNumber })).finish();
  const signatureHash = native118 ? sha256(signDocBytes) : keccak256(signDocBytes);
  const signature = secp256k1.sign(signatureHash, accountPrivateKeyBytes(account)).toCompactRawBytes();
  return {
    signed: { bodyB64: bytesToB64(finalBody), authB64: bytesToB64(canonicalAuthInfo), chainId: resolvedChainId, accountNumber: String(acctNumber) },
    signature: { pub_key: { type: publicKeyType, value: bytesToB64(publicKeyBytes) }, signature: bytesToB64(signature) },
  };
}
export async function dappCosmosSignArbitrary(walletSource, networkKey, { chainId, signerAddress, data, dataB64 }) {
  const config = getNetworkConfig(networkKey);
  if (chainId && chainId !== config.chainId) {
    throw new Error(`AEGIS is connected to ${config.chainId}; the dapp requested ${chainId}.`);
  }
  const account = await getWalletAccount(walletSource);
  if (signerAddress && signerAddress !== account.cosmos) {
    throw new Error('The requested Native signer does not match this wallet.');
  }
  const messageBytes = dataB64 ? b64ToBytes(dataB64) : new TextEncoder().encode(String(data || ''));
  const signDoc = {
    account_number: '0',
    chain_id: '',
    fee: { amount: [], gas: '0' },
    memo: '',
    msgs: [{
      type: 'sign/MsgSignData',
      value: { data: bytesToB64(messageBytes), signer: account.cosmos },
    }],
    sequence: '0',
  };
  // This is the canonical Amino JSON layout emitted by CosmJS serializeSignDoc.
  const signBytes = new TextEncoder().encode(JSON.stringify(signDoc));
  const native118 = account.derivationType === 'native118';
  const signature = secp256k1.sign(
    native118 ? sha256(signBytes) : keccak256(signBytes),
    accountPrivateKeyBytes(account),
  ).toCompactRawBytes();
  return {
    signature: bytesToB64(signature),
    pub_key: {
      type: native118 ? 'tendermint/PubKeySecp256k1' : ETHSECP256K1_PUBKEY_TYPE,
      value: bytesToB64(accountPublicKeyBytes(account)),
    },
  };
}

export async function dappCosmosBroadcast(txB64, networkKey = defaultNetworkKey) {
  const config = getNetworkConfig(networkKey);
  const result = await hybridTransport(config).broadcastTx(b64ToBytes(txB64));
  if (result.code !== 0) throw new Error(result.rawLog || `Transaction failed (code ${result.code}).`);
  return result.transactionHash;
}

// â”€â”€ SVM (Phantom-compatible) dapp handlers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// Public SVM RPC is read-only on QoreChain; SVM writes execute via
// MsgExecuteProgram on the cosmos lane. With no `auth` field the Cosmos
// sender's canonical account IS the effective SVM signer — AEGIS holds the
// primary key, so no authenticator/relayer is needed (verified live on Diana).

function svmSignOnlyUnavailable(): never {
  const error: any = new Error('AEGIS executes QoreChain SVM actions through signAndSendTransaction; sign-only operations are not available yet.');
  error.code = 4200;
  throw error;
}

export async function dappSvmSignMessage(_mnemonic, _messageB64) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  return svmSignOnlyUnavailable();
}

export async function dappSvmSignTransaction(_mnemonic, _txB64, _versioned = false) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  return svmSignOnlyUnavailable();
}

/** Decode a serialized Solana transaction into MsgExecuteProgram messages. */
async function svmMessagesFromTxBytes(sender, txB64, versioned) {
  const { Transaction, VersionedTransaction } = await import('@solana/web3.js');
  const bytes = b64ToBytes(txB64);
  let instructions;
  try {
    if (versioned) {
      const tx = VersionedTransaction.deserialize(bytes);
      const message = tx.message;
      const keys = message.staticAccountKeys;
      if (message.addressTableLookups?.length) throw new Error('Address-table lookups are not supported on the QoreChain SVM relay yet.');
      instructions = message.compiledInstructions.map((ix) => ({
        programId: keys[ix.programIdIndex].toBytes(),
        keys: ix.accountKeyIndexes.map((index) => ({ address: keys[index].toBytes(), isSigner: message.isAccountSigner(index), isWritable: message.isAccountWritable(index) })),
        data: ix.data,
      }));
    } else {
      const tx = Transaction.from(bytes);
      instructions = tx.instructions.map((ix) => ({
        programId: ix.programId.toBytes(),
        keys: ix.keys.map((key) => ({ address: key.pubkey.toBytes(), isSigner: key.isSigner, isWritable: key.isWritable })),
        data: new Uint8Array(ix.data),
      }));
    }
  } catch (caught: any) {
    throw new Error(caught?.message || 'That input is not a valid serialized SVM transaction.');
  }
  return instructions.map((ix) => qoreMsg.svm.executeProgram({
    sender,
    programId: ix.programId,
    accounts: ix.keys.map((key) => ({ address: key.address, isSigner: key.isSigner, isWritable: key.isWritable })),
    data: ix.data,
  }));
}

/** Phantom-style signAndSendTransaction: relay the tx's instructions on-chain
 * (atomic — one tx body) with the hybrid PQC signature. Returns the hash. */
export async function dappSvmSignAndSend(walletSource, txB64, versioned = false, networkKey = defaultNetworkKey) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  const walletOptions = walletDerivationOptions(walletSource);
  const account = await getWalletAccount(walletOptions);
  const messages = await svmMessagesFromTxBytes(account.cosmos, txB64, versioned);
  if (!messages.length) throw new Error('The SVM transaction contains no instructions.');
  const result = await submitHybridMessages({
    ...walletOptions,
    messages,
    memo: '',
    networkKey,
    gasFloor: 900000,
  });
  return result.transactionHash;
}

/** Read-only JSON-RPC passthrough for the injected provider. */
export async function dappRpcRequest(method, params = [], networkKey = defaultNetworkKey) {
  const config = getNetworkConfig(networkKey);
  if (!config.endpoints.evmRpc) throw new Error('EVM endpoint unavailable.');
  const response = await fetch(config.endpoints.evmRpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await response.json();
  if (data.error) {
    const error: any = new Error(data.error.message || 'RPC error');
    error.code = data.error.code;
    throw error;
  }
  return data.result;
}

export async function createWallet() {
  return restoreWallet(generateMnemonic(128), { derivationType: 'unified', accountIndex: 0 });
}

export async function restoreWallet(rawMnemonic, options: any = {}) {
  const mnemonic = rawMnemonic.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!validateMnemonic(mnemonic)) {
    throw new Error('Enter a valid 12 or 24 word recovery phrase.');
  }
  const derivationType = normalizeDerivationType(options.derivationType);
  const accountIndex = normalizeAccountIndex(options.accountIndex);

  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });

  return {
    mnemonic,
    derivationType,
    accountIndex,
    accounts: {
      native: { label: 'Native', address: account.cosmos },
      // QoreX/Keplr imports use separate standard HD keys for the EVM and SVM
      // accounts. They remain internal during the native-only launch and must
      // never be presented as alternate encodings of the coin-118 address.
      evm: { label: 'EVM', address: account.evm },
      svm: { label: 'SVM', address: account.svm },
    },
    createdAt: new Date().toISOString(),
  };
}

export const RECOVERY_ACCOUNT_SCAN_LIMIT = 20;

function recoveryAccountPreviews(mnemonic: string, derivationType: WalletDerivationType, limit: number) {
  // `deriveNativeAccount` / `deriveEvmAccount` each convert the mnemonic into a
  // BIP-39 seed. Calling either helper twenty times repeats the expensive seed
  // work twenty times on mobile. Build the HD root once, then derive the exact
  // same documented paths for indexes 0..19.
  const root = mnemonicToAccount(mnemonic, { path: 'm' as any }).getHdKey();
  return Array.from({ length: limit }, (_, accountIndex) => {
    const coinType = derivationType === 'native118' ? 118 : 60;
    const node = root.derive(`m/44'/${coinType}'/0'/0/${accountIndex}`);
    if (!node.publicKey) throw new Error(`Could not derive account ${accountIndex + 1}.`);

    if (derivationType === 'native118') {
      return {
        accountIndex,
        address: bytesToBech32(ripemd160(sha256(node.publicKey)), 'qor'),
      };
    }

    const uncompressed = secp256k1.ProjectivePoint.fromHex(node.publicKey).toRawBytes(false);
    const addressBytes = keccak256(uncompressed.slice(1)).slice(-20);
    const evmAddress = `0x${Array.from(addressBytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    return { accountIndex, address: qoreAddresses({ evm: evmAddress }).cosmos };
  });
}

async function recoveryAccountState(address: string, networkKey: string) {
  const rest = getNetworkConfig(networkKey).endpoints.rest.replace(/\/$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${rest}/cosmos/auth/v1beta1/accounts/${encodeURIComponent(address)}`, {
      signal: controller.signal,
    });
    if (response.ok) {
      let balance = '0';
      try {
        const balanceResponse = await fetch(`${rest}/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}/by_denom?denom=uqor`, {
          signal: controller.signal,
        });
        if (balanceResponse.ok) {
          const data = await balanceResponse.json();
          balance = fromBase(String(data?.balance?.amount || '0'), { exponent: 6 });
        }
      } catch {}
      return { networkKey: getNetworkConfig(networkKey).key, used: true, balance };
    }
    if (response.status === 400 || response.status === 404) {
      return { networkKey: getNetworkConfig(networkKey).key, used: false, balance: '0' };
    }
    throw new Error(`Account lookup failed (${response.status}).`);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Derives address-only previews for indexes 0..19, then checks both QoreChain
 * networks for account existence. It deliberately avoids PQC key generation;
 * the expensive full account is derived only after the user selects an index.
 */
export async function discoverRecoveryAccounts(
  rawMnemonic: string,
  options: { derivationType?: unknown; limit?: number } = {},
) {
  const mnemonic = String(rawMnemonic || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!validateMnemonic(mnemonic)) throw new Error('Enter a valid 12 or 24 word recovery phrase.');
  const derivationType = normalizeDerivationType(options.derivationType);
  const limit = Math.min(RECOVERY_ACCOUNT_SCAN_LIMIT, Math.max(1, normalizeAccountIndex(options.limit || RECOVERY_ACCOUNT_SCAN_LIMIT)));
  const previews = recoveryAccountPreviews(mnemonic, derivationType, limit);

  // Both networks still have to be checked: activity on either one makes the
  // account recoverable. Keep request concurrency bounded so neither public
  // endpoint is flooded while the expensive seed conversion remains one-time.
  const results: any[] = [];
  for (let offset = 0; offset < previews.length; offset += 10) {
    const batch = previews.slice(offset, offset + 10);
    const checked = await Promise.all(batch.map(async (preview) => {
      const networkResults = await Promise.allSettled([
        recoveryAccountState(preview.address, 'mainnet'),
        recoveryAccountState(preview.address, 'testnet'),
      ]);
      const states = networkResults
        .filter((result): result is PromiseFulfilledResult<any> => result.status === 'fulfilled')
        .map((result) => result.value);
      return {
        ...preview,
        derivationType,
        used: states.some((state) => state.used),
        unknown: states.length < 2,
        networks: states,
      };
    }));
    results.push(...checked);
  }
  return results;
}

export function getNetworkSummary(networkKey?: string | null) {
  const config = getNetworkConfig(networkKey);
  const preset = getNetwork(config.preset);
  const overrides = sdkEndpointOverrides(config.key);
  const client = createClient({ network: config.preset, endpoints: overrides });
  const endpoints = { ...preset.endpoints, ...overrides };
  return {
    chainId: client.network.chainId,
    evmChainId: config.evmChainId,
    evmChainHex: config.evmChainHex,
    displayCoin: client.network.coin.display,
    baseCoin: client.network.coin.base,
    endpoints,
    websocket: config.endpoints.websocket,
    svmRpc: endpoints.svmRpc || '',
    evmBridge: PRECOMPILE_ADDRESSES.crossVmBridge,
  };
}

export function composeNativeTransfer({ fromAddress, toAddress, amount = '0', denom = 'uqor', decimals = 6, memo = '', networkKey = defaultNetworkKey }) {
  if (!fromAddress) throw new Error('Create or import a wallet first.');
  if (!toAddress?.trim()) throw new Error('Recipient address is required.');

  return {
    kind: 'Native transfer',
    broadcastEnabled: getRpcStatus(networkKey).enabled,
    rpcStatus: getRpcStatus(networkKey),
    memo,
    message: bank.send({
      fromAddress,
      toAddress: toNativeAddress(toAddress),
      amount: [{ denom, amount: parseUnits(normalizeAmount(amount), decimals).toString() }],
    }),
  };
}

// â”€â”€ Quantum-secured (hybrid ML-DSA-87 + secp256k1) signing â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// QoreChain requires hybrid signatures on cosmos transactions
// (hybrid_signature_mode = required). Every native broadcast below goes
// through the SDK's hybrid path: register the PQC key once (idempotent,
// registration messages are classical-exempt), then sign each tx with BOTH
// the classical key and the ML-DSA-87 key via signAndBroadcastHybrid.

// Derivation is CPU-heavy. Include scheme and index in the cache key because
// the same phrase intentionally produces different AEGIS and QoreX identities.
const walletAccountCache = new Map<string, any>();

async function getWalletAccount(source: any) {
  const { mnemonic, derivationType, accountIndex } = walletDerivationOptions(source);
  if (!mnemonic.trim()) throw new Error('Create or import a wallet first.');
  const cacheKey = `${derivationType}.${accountIndex}.${mnemonic}`;
  let account = walletAccountCache.get(cacheKey);
  if (account) return account;

  if (derivationType === 'native118') {
    const [native, evm, svm] = await Promise.all([
      deriveNativeAccount(mnemonic, { accountIndex }),
      deriveEvmAccount(mnemonic, { accountIndex }),
      deriveSvmAccount(mnemonic, { accountIndex }),
    ]);
    // Ecosystem-standard, address-bound PQC recovery used by current
    // QoreChain tooling: SHAKE-256("qorechain:pqc:v1|address|mnemonic").
    const pqcSeed = shake256(utf8ToBytes(`qorechain:pqc:v1|${native.address}|${mnemonic}`), { dkLen: 32 });
    account = {
      derivationType,
      accountIndex,
      cosmos: native.address,
      evm: evm.address,
      svm: svm.address,
      privateKey: native.privateKey,
      publicKey: native.publicKey,
      pqc: generatePqcKeypair(pqcSeed),
    };
  } else {
    account = await deriveUnifiedAccount(mnemonic, accountIndex);
    account = { ...account, derivationType, accountIndex };
  }
  walletAccountCache.set(cacheKey, account);
  return account;
}

const stakingRestBase = (networkKey = defaultNetworkKey) =>
  getNetworkConfig(networkKey).endpoints.rest.replace(/\/$/, '');

async function stakingRestJson(url: string) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error: any = new Error(data?.message || data?.error || 'QoreChain staking query failed.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function baseAmountInteger(value: unknown) {
  const integer = String(value ?? '0').split('.')[0] || '0';
  return /^-?\d+$/.test(integer) ? integer : '0';
}

function qorFromBaseAmount(value: unknown) {
  return fromBase(baseAmountInteger(value), { exponent: 6 });
}

function addBaseAmounts(values: unknown[]) {
  return values.reduce((sum: bigint, value) => sum + BigInt(baseAmountInteger(value)), 0n);
}

/**
 * Reads staking state exclusively from the chain. Nothing is cached as wallet
 * metadata, so a restored wallet immediately recovers its delegations/rewards.
 */
export async function fetchStakingOverview(wallet: any, networkKey = defaultNetworkKey) {
  const delegatorAddress = String(wallet?.accounts?.native?.address || '');
  if (!delegatorAddress) throw new Error('Create or import a wallet first.');
  const rest = stakingRestBase(networkKey);

  const validators: any[] = [];
  let nextKey = '';
  // The chain currently has a small validator set, but follow pagination so a
  // growing set never silently disappears from the wallet.
  for (let page = 0; page < 10; page += 1) {
    const pageKey = nextKey ? `&pagination.key=${encodeURIComponent(nextKey)}` : '';
    const data = await stakingRestJson(`${rest}/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED&pagination.limit=200${pageKey}`);
    validators.push(...(Array.isArray(data?.validators) ? data.validators : []));
    nextKey = String(data?.pagination?.next_key || '');
    if (!nextKey) break;
  }

  const encodedAddress = encodeURIComponent(delegatorAddress);
  const [delegationData, rewardData, unbondingData] = await Promise.all([
    stakingRestJson(`${rest}/cosmos/staking/v1beta1/delegations/${encodedAddress}?pagination.limit=200`),
    stakingRestJson(`${rest}/cosmos/distribution/v1beta1/delegators/${encodedAddress}/rewards`),
    stakingRestJson(`${rest}/cosmos/staking/v1beta1/delegators/${encodedAddress}/unbonding_delegations?pagination.limit=200`),
  ]);

  const normalizedValidators = validators
    .filter((validator) => !validator?.jailed)
    .map((validator) => {
      const address = String(validator.operator_address || '');
      const moniker = String(validator?.description?.moniker || '').trim();
      return {
        address,
        name: moniker || shortAddress(address, 10, 8),
        avatarLabel: moniker ? moniker.slice(0, 1).toUpperCase() : address.slice(0, 4).toUpperCase(),
        commissionRate: Number.parseFloat(String(validator?.commission?.commission_rates?.rate || '0')) || 0,
        maxCommissionRate: Number.parseFloat(String(validator?.commission?.commission_rates?.max_rate || '0')) || 0,
        maxCommissionChangeRate: Number.parseFloat(String(validator?.commission?.commission_rates?.max_change_rate || '0')) || 0,
        votingPower: qorFromBaseAmount(validator.tokens),
        website: String(validator?.description?.website || ''),
        identity: String(validator?.description?.identity || ''),
        details: String(validator?.description?.details || ''),
        minSelfDelegation: qorFromBaseAmount(validator.min_self_delegation || '0'),
        consensusPubkey: String(validator?.consensus_pubkey?.key || ''),
        status: String(validator.status || 'BOND_STATUS_BONDED'),
      };
    })
    .filter((validator) => validator.address)
    .sort((left, right) => Number.parseFloat(right.votingPower) - Number.parseFloat(left.votingPower));

  const validatorByAddress = new Map(normalizedValidators.map((validator) => [validator.address, validator]));
  const rewardByValidator = new Map(
    (Array.isArray(rewardData?.rewards) ? rewardData.rewards : []).map((entry) => {
      const reward = (entry?.reward || []).find((coin) => coin?.denom === 'uqor');
      return [String(entry?.validator_address || ''), qorFromBaseAmount(reward?.amount || '0')];
    }),
  );

  const delegations = (Array.isArray(delegationData?.delegation_responses) ? delegationData.delegation_responses : [])
    .filter((entry) => entry?.balance?.denom === 'uqor')
    .map((entry) => {
      const validatorAddress = String(entry?.delegation?.validator_address || '');
      const validator = validatorByAddress.get(validatorAddress);
      return {
        validatorAddress,
        validatorName: validator?.name || shortAddress(validatorAddress, 10, 8),
        avatarLabel: validator?.avatarLabel || validatorAddress.slice(0, 4).toUpperCase(),
        amount: qorFromBaseAmount(entry?.balance?.amount),
        reward: rewardByValidator.get(validatorAddress) || '0',
        commissionRate: validator?.commissionRate || 0,
      };
    })
    .filter((entry) => entry.validatorAddress && Number.parseFloat(entry.amount) > 0);

  const unbondings = (Array.isArray(unbondingData?.unbonding_responses) ? unbondingData.unbonding_responses : [])
    .flatMap((response) => (response?.entries || []).map((entry) => ({
      validatorAddress: String(response?.validator_address || ''),
      amount: qorFromBaseAmount(entry?.balance || entry?.initial_balance),
      completionTime: String(entry?.completion_time || ''),
    })));

  const totalRewardCoin = (rewardData?.total || []).find((coin) => coin?.denom === 'uqor');
  const totalStakedBase = addBaseAmounts(
    (delegationData?.delegation_responses || [])
      .filter((entry) => entry?.balance?.denom === 'uqor')
      .map((entry) => entry?.balance?.amount),
  );
  const totalUnbondingBase = addBaseAmounts(unbondings.map((entry) => toBase(entry.amount, { exponent: 6 })));

  return {
    networkKey: getNetworkConfig(networkKey).key,
    delegatorAddress,
    validators: normalizedValidators,
    delegations,
    unbondings,
    rewardValidatorAddresses: [...rewardByValidator.keys()].filter(Boolean),
    totalStaked: fromBase(totalStakedBase.toString(), { exponent: 6 }),
    totalRewards: qorFromBaseAmount(totalRewardCoin?.amount || '0'),
    totalUnbonding: fromBase(totalUnbondingBase.toString(), { exponent: 6 }),
  };
}

/**
 * Fetches the slower per-validator metrics only when someone opens the details
 * sheet. Keeping these out of the validator-list request avoids two extra
 * network calls for every validator on every staking-screen refresh.
 */
export async function fetchValidatorMetrics(validator: any, networkKey = defaultNetworkKey) {
  const operatorAddress = String(validator?.address || '').trim();
  if (!operatorAddress) throw new Error('Validator address is required.');

  const rest = stakingRestBase(networkKey);
  const ownerAddress = hexToBech32(bech32ToHex(operatorAddress), 'qor');
  const consensusPubkey = String(validator?.consensusPubkey || '');
  const consensusAddress = consensusPubkey
    ? bytesToBech32(sha256(decodeBase64(consensusPubkey)).slice(0, 20), 'qorvalcons')
    : '';

  const [selfDelegationResult, signingInfoResult] = await Promise.allSettled([
    stakingRestJson(
      `${rest}/cosmos/staking/v1beta1/validators/${encodeURIComponent(operatorAddress)}/delegations/${encodeURIComponent(ownerAddress)}`,
    ),
    consensusAddress
      ? stakingRestJson(`${rest}/cosmos/slashing/v1beta1/signing_infos/${encodeURIComponent(consensusAddress)}`)
      : Promise.reject(new Error('Validator consensus key is unavailable.')),
  ]);

  const selfDelegation = selfDelegationResult.status === 'fulfilled'
    ? qorFromBaseAmount(selfDelegationResult.value?.delegation_response?.balance?.amount || '0')
    : null;
  const signingInfo = signingInfoResult.status === 'fulfilled'
    ? signingInfoResult.value?.val_signing_info
    : null;

  return {
    selfDelegation,
    missedBlocks: signingInfo ? baseAmountInteger(signingInfo.missed_blocks_counter) : null,
    signingSinceBlock: signingInfo ? baseAmountInteger(signingInfo.start_height) : null,
    tombstoned: signingInfo ? Boolean(signingInfo.tombstoned) : null,
  };
}

const bytesFromHex = (hex) => {
  const clean = String(hex || '').replace(/^0x/, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const accountPrivateKeyBytes = (account) => (
  account.privateKey instanceof Uint8Array ? account.privateKey : bytesFromHex(account.privateKey)
);

const accountPublicKeyBytes = (account) => (
  account.publicKey instanceof Uint8Array ? account.publicKey : bytesFromHex(account.publicKey)
);

const pqcRegisteredAddresses = new Set();

async function fetchAccountMeta(config, address) {
  const response = await fetch(`${config.endpoints.rest.replace(/\/$/, '')}/cosmos/auth/v1beta1/accounts/${address}`);
  if (!response.ok) {
    throw new Error('This account is not on-chain yet. It needs to hold QOR before it can transact.');
  }
  const data = await response.json();
  const account = data?.account?.base_account || data?.account?.base_vesting_account?.base_account || data?.account;
  return {
    accountNumber: BigInt(account?.account_number ?? 0),
    sequence: BigInt(account?.sequence ?? 0),
  };
}

// Minimal HybridBroadcaster over the standard Cosmos REST tx endpoints.
function hybridTransport(config, onBroadcast?: (hash: string) => Promise<void>) {
  const restBase = config.endpoints.rest.replace(/\/$/, '');
  const toBase64 = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  };
  const broadcastTxSync = async (txBytes) => {
    let data;
    try {
      const response = await fetch(`${restBase}/cosmos/tx/v1beta1/txs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tx_bytes: toBase64(txBytes), mode: 'BROADCAST_MODE_SYNC' }),
      });
      data = await response.json();
      if (onBroadcast && response.status >= 500) throw new Error('No broadcast acknowledgement.');
    } catch (error) {
      // A lost acknowledgement can still mean the signed swap landed. Its hash
      // is deterministic, so follow the receipt without sending it a second time.
      if (!onBroadcast) throw error;
      const pendingHash = hexFromBytes(sha256(txBytes)).slice(2).toUpperCase();
      await onBroadcast(pendingHash);
      throw Object.assign(new Error('Waiting for the node to confirm the swap.'), { pendingHash });
    }
    const txResponse = data?.tx_response;
    if (!txResponse?.txhash) throw new Error(data?.message || 'Broadcast failed.');
    if (Number(txResponse.code || 0) !== 0) {
      throw new Error(txResponse.raw_log || `Broadcast rejected (code ${txResponse.code}).`);
    }
    return txResponse.txhash;
  };
  return {
    broadcastTxSync,
    broadcastTx: async (txBytes, timeoutMs = 45000, pollIntervalMs = 1500) => {
      const hash = await broadcastTxSync(txBytes);
      await onBroadcast?.(hash);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        try {
          const response = await fetch(`${restBase}/cosmos/tx/v1beta1/txs/${hash}`);
          if (response.ok) {
            const data = await response.json();
            const txResponse = data?.tx_response;
            if (txResponse) {
              return {
                code: Number(txResponse.code || 0),
                transactionHash: hash,
                height: Number(txResponse.height || 0),
                rawLog: txResponse.raw_log,
              };
            }
          }
        } catch {}
      }
      const error = new Error(`Transaction ${hash} was not confirmed within ${Math.round(timeoutMs / 1000)}s.`);
      throw onBroadcast ? Object.assign(error, { pendingHash: hash }) : error;
    },
  };
}

/**
 * Sign and broadcast native (cosmos) messages from the UNIFIED eth-native
 * account, with the mandatory hybrid ML-DSA-87 signature.
 *
 * Uses the SDK's `EthNativeSigner` (keccak address + eth_secp256k1 pubkey +
 * PQC), NOT cosmjs's `DirectSecp256k1Wallet` — that was the coin-118 signer,
 * which produced a DIFFERENT (ripemd160) cosmos account. The account's own PQC
 * keypair is carried by the unified account, and the chain requires it be
 * registered before the first hybrid tx (the registration message itself is
 * classical-exempt, so it bootstraps without a PQC signature).
 */
// NOTE: `memo` defaults to EMPTY on purpose. A memo is the user's data — on
// exchange deposits it routes the funds — so the wallet must never invent one
// or substitute its own label. Internal operations that want a descriptive
// memo pass it explicitly.
/**
 * One-time PQC key registration, shared by every broadcast path — app-
 * initiated (Send, Swap, Contract call) AND dapp-initiated (signDirect via
 * the in-app browser's injected Keplr-compatible provider).
 *
 * Returns the sequence the NEXT transaction must use, but ONLY when this call
 * just performed a live registration — undefined means nothing was broadcast
 * and any sequence the caller already holds is still fresh. A caller that
 * captured its sequence BEFORE this resolves (e.g. a dapp's CosmJS client,
 * which fetches sequence before calling into the wallet) must overwrite that
 * stale value with the returned one, or its own broadcast will fail with a
 * sequence mismatch — the registration tx that just ran consumed the slot it
 * was holding.
 */
async function detectPqcRegistered(config, account) {
  const pqcKey = `${config.key}.${account.cosmos}`;
  if (!pqcRegisteredAddresses.has(pqcKey) && await isPqcRegistered(config.key, account.cosmos)) {
    pqcRegisteredAddresses.add(pqcKey);
  }
  // A wallet restored on a new device has no local flag but may already be
  // registered on-chain. Hybrid signatures are mandatory, so ANY successful
  // past tx from this address proves the key is registered — one free history
  // read instead of a duplicate registration that burns its fee as Failed(7).
  if (!pqcRegisteredAddresses.has(pqcKey)) {
    try {
      const restBase = config.endpoints.rest.replace(/\/$/, '');
      const filter = encodeURIComponent(`message.sender='${account.cosmos}'`);
      let data: any = null;
      // Cosmos SDK 0.50+ expects `query`; older REST edges still want `events`.
      for (const param of ['query', 'events']) {
        const response = await fetch(`${restBase}/cosmos/tx/v1beta1/txs?${param}=${filter}&pagination.limit=10`);
        if (response.ok) { data = await response.json(); break; }
      }
      if ((data?.tx_responses || []).some((tx) => Number(tx.code || 0) === 0)) {
        pqcRegisteredAddresses.add(pqcKey);
        markPqcRegistered(config.key, account.cosmos).catch(() => {});
      }
    } catch {}
  }
  return pqcRegisteredAddresses.has(pqcKey);
}

export async function transactionFeeReserve(walletSource, networkKey = defaultNetworkKey, gasFloor = 700000) {
  const config = getNetworkConfig(networkKey);
  const account = await getWalletAccount(walletSource);
  const gasPrice = Number.parseFloat(config.minGasPrice) || 0.1;
  const txFee = BigInt(Math.max(100000, Math.ceil(gasFloor * gasPrice)));
  const registrationFee = await detectPqcRegistered(config, account) ? 0n : 100000n;
  return fromBase((txFee + registrationFee).toString(), { exponent: 6 });
}

async function ensurePqcRegistered(config, account) {
  if (await detectPqcRegistered(config, account)) return undefined;
  const pqcKey = `${config.key}.${account.cosmos}`;

  const registry = qorechainRegistry();
  const transport = hybridTransport(config);
  const gasPrice = Number.parseFloat(config.minGasPrice) || 0.1;
  const fee = { amount: [{ denom: 'uqor', amount: String(Math.max(100000, Math.ceil(700000 * gasPrice))) }], gas: '700000' };
  const registerMsg = buildRegisterPqcKeyMsg(account.cosmos, {
    pqcKeypair: account.pqc,
    ecdsaPubkey: accountPublicKeyBytes(account),
    keyType: 'hybrid',
  });
  const meta = await fetchAccountMeta(config, account.cosmos);
  try {
    const result = account.derivationType === 'native118'
      ? await (await createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) })
        .connectTx(await directSignerFromPrivateKey(accountPrivateKeyBytes(account), 'qor')))
        .signAndBroadcast([registerMsg], fee, 'Register quantum key')
      : await new EthNativeSigner(account, { registry, signMode: 'classical' }).signAndBroadcast(transport, {
        chainId: config.chainId,
        messages: [registerMsg],
        fee,
        accountNumber: meta.accountNumber,
        sequence: meta.sequence,
        memo: 'Register quantum key',
      });
    // Delivered code 0 = registered now; a duplicate attempt is delivered
    // with a non-zero code whose log says the key already exists — both
    // mean this address is registered on this chain.
    if (Number(result.code || 0) !== 0 && !/already registered|already exists|duplicate|key exists|pqc key/i.test(String(result.rawLog || ''))) {
      throw new Error(result.rawLog || `PQC registration failed (code ${result.code}).`);
    }
  } catch (caught: any) {
    const message = String(caught?.message || caught || '');
    if (!/already registered|already exists|duplicate|key exists|pqc key/i.test(message)) throw caught;
  }
  pqcRegisteredAddresses.add(pqcKey);
  markPqcRegistered(config.key, account.cosmos).catch(() => {});
  return meta.sequence + 1n;
}

async function submitHybridMessages({ mnemonic, derivationType = 'unified', accountIndex = 0, messages, memo = '', networkKey = defaultNetworkKey, gasFloor = 700000, registryTypes = [], onBroadcast = undefined as ((hash: string) => Promise<void>) | undefined }) {
  const config = getNetworkConfig(networkKey);
  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  const transport = hybridTransport(config, onBroadcast);
  const registry = qorechainRegistry();
  for (const [typeUrl, type] of registryTypes) registry.register(typeUrl, type);
  const gasPrice = Number.parseFloat(config.minGasPrice) || 0.1;
  const feeFor = (gas = gasFloor) => ({
    // Diana currently rejects fees below 100,000 uqor regardless of gas
    // limit. Keep app-originated transfers and contract calls above it.
    amount: [{ denom: 'uqor', amount: String(Math.max(100000, Math.ceil(gas * gasPrice))) }],
    gas: String(gas),
  });

  await ensurePqcRegistered(config, account);

  // Sign + broadcast the actual messages with the hybrid (ML-DSA-87) signature.
  const { accountNumber, sequence } = await fetchAccountMeta(config, account.cosmos);
  const result = account.derivationType === 'native118'
    ? await signAndBroadcastHybrid({
      transport,
      rest: config.endpoints.rest,
      registry,
      signer: await directSignerFromPrivateKey(accountPrivateKeyBytes(account), 'qor'),
      pqcKeypair: account.pqc,
      messages,
      fee: feeFor(),
      chainId: config.chainId,
      accountNumber,
      sequence,
      memo,
    })
    : await new EthNativeSigner(account, { registry, signMode: 'hybrid', rest: config.endpoints.rest }).signAndBroadcast(transport, {
      chainId: config.chainId,
      messages,
      fee: feeFor(),
      accountNumber,
      sequence,
      memo,
    });
  if (Number(result.code || 0) !== 0) {
    throw Object.assign(new Error(result.rawLog || 'On-chain transaction failed.'), { txHash: result.transactionHash, errorCode: result.code });
  }
  return result;
}

export type StakingTransactionAction = 'delegate' | 'undelegate' | 'redelegate' | 'claim' | 'restake';

export async function submitStakingTransaction({
  wallet,
  action,
  validatorAddress,
  destinationValidatorAddress = '',
  validatorAddresses = [],
  amount = '0',
  networkKey = defaultNetworkKey,
}: {
  wallet: any;
  action: StakingTransactionAction;
  validatorAddress?: string;
  destinationValidatorAddress?: string;
  validatorAddresses?: string[];
  amount?: string;
  networkKey?: string;
}) {
  const source = walletDerivationOptions(wallet);
  if (!source.mnemonic.trim()) throw new Error('Create or import a wallet first.');
  const account = await getWalletAccount(source);
  const config = getNetworkConfig(networkKey);
  const coin = { denom: 'uqor', amount: parseUnits(normalizeAmount(amount), 6).toString() };
  let messages: any[] = [];

  if (action === 'delegate') {
    if (!validatorAddress) throw new Error('Select a validator.');
    messages = [qoreMsg.staking.delegate({
      delegatorAddress: account.cosmos,
      validatorAddress,
      amount: coin,
    })];
  } else if (action === 'undelegate') {
    if (!validatorAddress) throw new Error('Select a delegation.');
    messages = [qoreMsg.staking.undelegate({
      delegatorAddress: account.cosmos,
      validatorAddress,
      amount: coin,
    })];
  } else if (action === 'redelegate') {
    if (!validatorAddress || !destinationValidatorAddress) throw new Error('Select source and destination validators.');
    if (validatorAddress === destinationValidatorAddress) throw new Error('Choose a different destination validator.');
    messages = [qoreMsg.staking.redelegate({
      delegatorAddress: account.cosmos,
      validatorSrcAddress: validatorAddress,
      validatorDstAddress: destinationValidatorAddress,
      amount: coin,
    })];
  } else if (action === 'claim') {
    const uniqueValidators = [...new Set((validatorAddresses.length ? validatorAddresses : [validatorAddress]).filter(Boolean))];
    if (!uniqueValidators.length) throw new Error('There are no staking rewards to claim.');
    messages = uniqueValidators.map((address) => qoreMsg.distribution.withdrawDelegatorReward({
      delegatorAddress: account.cosmos,
      validatorAddress: address,
    }));
  } else {
    const uniqueValidators = [...new Set((validatorAddresses.length ? validatorAddresses : [validatorAddress]).filter(Boolean))];
    if (!validatorAddress || !uniqueValidators.length) throw new Error('Select a validator for restaking.');
    if (BigInt(coin.amount) <= 0n) throw new Error('There are no staking rewards to restake.');
    messages = [
      ...uniqueValidators.map((address) => qoreMsg.distribution.withdrawDelegatorReward({
        delegatorAddress: account.cosmos,
        validatorAddress: address,
      })),
      qoreMsg.staking.delegate({
        delegatorAddress: account.cosmos,
        validatorAddress,
        amount: coin,
      }),
    ];
  }

  const result = await submitHybridMessages({
    ...source,
    messages,
    networkKey: config.key,
    gasFloor: action === 'claim' || action === 'restake'
      ? Math.max(700000, 450000 + messages.length * 220000)
      : 800000,
  });
  const txHash = result.transactionHash;
  return {
    action,
    network: config.shortName,
    result,
    txHash,
    quantumSecured: true,
    explorerUrl: txHash ? `${config.explorerUrl.replace(/\/$/, '')}/tx/${txHash}` : '',
  };
}

export async function submitNativeTransfer({ mnemonic, derivationType = 'unified', accountIndex = 0, toAddress, amount = '0', denom = 'uqor', decimals = 6, memo = '', networkKey = defaultNetworkKey }) {
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');

  const config = getNetworkConfig(networkKey);
  const status = getRpcStatus(networkKey);
  if (!status.enabled) {
    throw new Error(`${config.shortName} RPC and REST endpoints are required before broadcasting.`);
  }

  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  const preview = composeNativeTransfer({
    fromAddress: account.cosmos,
    toAddress,
    amount,
    denom,
    decimals,
    memo,
    networkKey: config.key,
  });

  const result = await submitHybridMessages({
    mnemonic,
    derivationType,
    accountIndex,
    messages: [preview.message],
    memo: preview.memo,
    networkKey: config.key,
  });
  const txHash = result.transactionHash;

  return {
    kind: preview.kind,
    network: config.shortName,
    message: preview.message,
    result,
    txHash,
    quantumSecured: true,
    explorerUrl: txHash ? `${config.explorerUrl.replace(/\/$/, '')}/tx/${txHash}` : '',
  };
}

export function composeTokenTransfer({ wallet, token, toAddress, amount = '0', networkKey = defaultNetworkKey, memo = '' }) {
  if (!wallet?.accounts) throw new Error('Create or import a wallet first.');
  if (!toAddress?.trim()) throw new Error('Recipient address is required.');
  if (NATIVE_ONLY_LAUNCH && (!isNativeToken(token) || !isValidWalletAddress(toAddress))) {
    throw new Error(NATIVE_ONLY_ERROR);
  }

  // Imported ERC-20 tokens transfer on the EVM lane via the token contract.
  if (token?.erc20Address) {
    return {
      kind: 'ERC-20 transfer',
      broadcastEnabled: Boolean(getNetworkConfig(networkKey).endpoints.evmRpc),
      rpcStatus: getRpcStatus(networkKey),
      message: {
        typeUrl: 'erc20.transfer',
        value: {
          token: token.erc20Address,
          fromAddress: wallet.accounts.evm.address,
          toAddress: toEvmAddress(toAddress),
          amount: parseUnits(normalizeAmount(amount), token.decimals || 18).toString(),
        },
      },
    };
  }

  if (token?.svmMint) {
    return {
      kind: 'SPL token transfer',
      broadcastEnabled: getRpcStatus(networkKey).enabled,
      rpcStatus: getRpcStatus(networkKey),
      message: {
        typeUrl: 'svm.spl.transfer',
        value: {
          mint: token.svmMint,
          fromAddress: wallet.accounts.svm.address,
          toAddress: toSvmAddress(toAddress),
          amount: decimalToBaseUnits(normalizeAmount(amount), token.decimals).toString(),
        },
      },
    };
  }

  // Non-QOR native tokens move via bank transfers between qor1 addresses.
  if (token?.denom !== 'uqor') {
    return composeNativeTransfer({
      fromAddress: wallet.accounts.native.address,
      toAddress: toNativeAddress(toAddress),
      amount,
      denom: token.denom,
      decimals: token.decimals || 6,
      memo,
      networkKey,
    });
  }

  // Native QOR always moves through the cosmos bank module (see
  // submitTokenTransfer). Convert qor1/0x recipients to their qor1 encoding —
  // the same 20-byte account. Only a foreign 32-byte SVM account can't be
  // re-encoded, so it falls through to the SVM lane below.
  let nativeRecipient: string | null = null;
  try {
    nativeRecipient = toNativeAddress(toAddress);
  } catch {}
  if (nativeRecipient) {
    return composeNativeTransfer({
      fromAddress: wallet.accounts.native.address,
      toAddress: nativeRecipient,
      amount,
      denom: token.denom,
      decimals: token.decimals || 6,
      memo,
      networkKey,
    });
  }

  const config = getNetworkConfig(networkKey);
  return {
    kind: 'SVM transfer',
    // Relayed through the chain (MsgExecuteProgram) — needs the cosmos
    // endpoints, not SVM RPC write access.
    broadcastEnabled: getRpcStatus(networkKey).enabled,
    rpcStatus: getRpcStatus(networkKey),
    message: {
      typeUrl: 'svm.system.transfer',
      value: {
        fromAddress: wallet.accounts.svm.address,
        toAddress: toAddress.trim(),
        amount: parseUnits(normalizeAmount(amount), 9).toString(),
        denom: 'lamports',
      },
    },
    edgeNote: config.edgeNote,
  };
}

export async function submitEvmTransfer({ mnemonic, toAddress, amount = '0', networkKey = defaultNetworkKey }) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');
  if (!toAddress?.trim()) throw new Error('Recipient address is required.');

  const config = getNetworkConfig(networkKey);
  if (!config.endpoints.evmRpc) throw new Error(`${config.shortName} EVM JSON-RPC endpoint is required before broadcasting.`);

  const account = await deriveEvmAccount(mnemonic);
  const evmAccount = evmAccountFromPrivateKey(hexFromBytes(account.privateKey));
  const evmClient = await createEvmClient({ rpcUrl: config.endpoints.evmRpc, chainId: config.evmChainId });
  const walletClient = evmClient.getWalletClient(evmAccount);
  const value = parseUnits(normalizeAmount(amount), 18);
  const txHash = await (walletClient as any).sendTransaction({ account: evmAccount, chain: evmClient.chain, to: toEvmAddress(toAddress), value });

  return {
    kind: 'EVM transfer',
    network: config.shortName,
    txHash,
    explorerUrl: txExplorerUrl(config, txHash),
  };
}

export async function submitSvmTransfer({ mnemonic, derivationType = 'unified', accountIndex = 0, toAddress, amount = '0', networkKey = defaultNetworkKey, memo = '' }) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');
  if (!toAddress?.trim()) throw new Error('Recipient address is required.');

  const config = getNetworkConfig(networkKey);
  // SVM transfers relay through the chain: a system-program transfer
  // instruction wrapped in MsgExecuteProgram, signed by the primary key.
  const { SystemProgram } = await import('@solana/web3.js');
  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  const instruction = SystemProgram.transfer({
    fromPubkey: new PublicKey(account.svm),
    toPubkey: new PublicKey(toAddress.trim()),
    lamports: BigInt(parseUnits(normalizeAmount(amount), 9).toString()),
  });
  const message = qoreMsg.svm.executeProgram({
    sender: account.cosmos,
    programId: instruction.programId.toBytes(),
    accounts: instruction.keys.map((key) => ({ address: key.pubkey.toBytes(), isSigner: key.isSigner, isWritable: key.isWritable })),
    data: new Uint8Array(instruction.data),
  });
  const result = await submitHybridMessages({
    mnemonic,
    derivationType,
    accountIndex,
    messages: [message],
    // The user's memo, verbatim — never a wallet-authored label.
    memo,
    networkKey: config.key,
    gasFloor: 900000,
  });
  const txHash = result.transactionHash;
  return {
    kind: 'SVM transfer',
    network: config.shortName,
    txHash,
    quantumSecured: true,
    explorerUrl: txHash ? txExplorerUrl(config, txHash) : '',
  };
}

export async function submitTokenTransfer({ mnemonic, derivationType = 'unified', accountIndex = 0, token, toAddress, amount = '0', networkKey = defaultNetworkKey, memo = '' }) {
  if (NATIVE_ONLY_LAUNCH && (!isNativeToken(token) || !isValidWalletAddress(toAddress))) {
    throw new Error(NATIVE_ONLY_ERROR);
  }
  // Cosmos memos cap at 256 chars. Trim only — NEVER substitute. Exchanges
  // route deposits by memo, so a wallet-authored fallback could misdirect
  // funds; an empty memo must stay empty.
  const cleanMemo = String(memo || '').trim().slice(0, 256);
  if (token?.erc20Address) {
    return submitErc20Transfer({ mnemonic, token, toAddress, amount, networkKey });
  }
  if (token?.svmMint) {
    return submitSvmTokenTransfer({ mnemonic, derivationType, accountIndex, token, toAddress, amount, networkKey, memo: cleanMemo });
  }
  if (token?.denom !== 'uqor') {
    return submitNativeTransfer({ mnemonic, derivationType, accountIndex, toAddress: toNativeAddress(toAddress), amount, denom: token.denom, decimals: token.decimals || 6, memo: cleanMemo, networkKey });
  }
  // Native QOR lives in the cosmos bank module — that's the balance the wallet
  // shows. Deliver via a bank transfer to the recipient's qor1 encoding; for a
  // 0x/EVM address that's the SAME 20-byte account. (Routing through the EVM
  // lane failed with "insufficient funds" because that lane's balance is a
  // separate pool the user hasn't funded.) Only a foreign 32-byte SVM account
  // can't be re-encoded, so it still uses the SVM lane.
  let nativeRecipient: string | null = null;
  try {
    nativeRecipient = toNativeAddress(toAddress);
  } catch {}
  if (nativeRecipient) {
    return submitNativeTransfer({ mnemonic, derivationType, accountIndex, toAddress: nativeRecipient, amount, denom: 'uqor', decimals: 6, memo: cleanMemo, networkKey });
  }
  return submitSvmTransfer({ mnemonic, derivationType, accountIndex, toAddress, amount, networkKey, memo: cleanMemo });
}

export async function submitSvmTokenTransfer({ mnemonic, derivationType = 'unified', accountIndex = 0, token, toAddress, amount = '0', networkKey = defaultNetworkKey, memo = '' }) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');
  if (!token?.svmMint) throw new Error('This token is missing its SVM mint address.');
  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  const mint = new PublicKey(token.svmMint);
  const owner = new PublicKey(account.svm);
  const recipient = new PublicKey(toSvmAddress(toAddress));
  const source = getAssociatedTokenAddress(mint, owner);
  const destination = getAssociatedTokenAddress(mint, recipient);
  if (!await svmAccountInfo(networkKey, source)) throw new Error('The source token account does not exist.');
  const instructions: TransactionInstruction[] = [];
  if (!await svmAccountInfo(networkKey, destination)) {
    instructions.push(createAssociatedTokenAccountInstruction({ payer: owner, owner: recipient, mint }));
  }
  instructions.push(createTransferTokenInstruction({
    source,
    destination,
    owner,
    amount: decimalToBaseUnits(normalizeAmount(amount), token.decimals),
  }));
  const result = await submitHybridMessages({
    mnemonic,
    derivationType,
    accountIndex,
    messages: instructions.map((instruction) => svmInstructionMessage(account.cosmos, instruction)),
    memo,
    networkKey,
    gasFloor: 1200000,
  });
  const txHash = result.transactionHash;
  return {
    kind: 'SPL token transfer',
    network: getNetworkConfig(networkKey).shortName,
    txHash,
    quantumSecured: true,
    explorerUrl: txHash ? txExplorerUrl(getNetworkConfig(networkKey), txHash) : '',
  };
}

export async function submitErc20Transfer({ mnemonic, token, toAddress, amount = '0', networkKey = defaultNetworkKey }) {
  if (NATIVE_ONLY_LAUNCH) throw new Error(NATIVE_ONLY_ERROR);
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');
  const evmRecipient = toEvmAddress(toAddress);

  const config = getNetworkConfig(networkKey);
  if (!config.endpoints.evmRpc) throw new Error(`${config.shortName} EVM JSON-RPC endpoint is required before broadcasting.`);

  const account = await deriveEvmAccount(mnemonic);
  const evmAccount = evmAccountFromPrivateKey(hexFromBytes(account.privateKey));
  const evmClient = await createEvmClient({ rpcUrl: config.endpoints.evmRpc, chainId: config.evmChainId });
  const walletClient = evmClient.getWalletClient(evmAccount);
  const value = parseUnits(normalizeAmount(amount), token.decimals || 18);
  const txHash = await erc20.transfer(walletClient, token.erc20Address, evmRecipient as any, value);

  return {
    kind: 'ERC-20 transfer',
    network: config.shortName,
    txHash,
    explorerUrl: txExplorerUrl(config, txHash),
  };
}
export function composeAmmSwap({ sender, poolId = '1', amountIn = '0', inputDecimals = 6, denomIn = 'uqor', denomOut = 'uusdc', minOut = '', networkKey = defaultNetworkKey }) {
  if (!sender) throw new Error('Create or import a wallet first.');

  if (networkKey !== 'testnet') throw new Error('Swaps are available on Diana testnet only.');
  if (!/^[1-9]\d*$/.test(minOut)) throw new Error('Refresh the swap quote.');
  const message = amm.swapExactIn({
    sender,
    poolId: String(poolId || '1'),
    tokenIn: { denom: denomIn, amount: decimalToBaseUnits(amountIn, inputDecimals).toString() },
    denomOut,
    minOut: String(minOut || '1'),
  });

  return {
    kind: 'AMM swap exact in',
    broadcastEnabled: getRpcStatus(networkKey).enabled,
    rpcStatus: getRpcStatus(networkKey),
    message,
    registryReady: Boolean(qorechainRegistry().lookupType(message.typeUrl)),
  };
}


/**
 * The AEGIS wallet fee on a swap: `feeBps` of the input amount, paid to the
 * treasury. Returns decimal strings at the input token precision. Zero/invalid config → no fee.
 */
export function computeSwapFee(amount, feeBps = 0, treasuryAddress = '', decimals = 6) {
  const bps = Math.trunc(Number(feeBps) || 0);
  if (bps <= 0) return { feeAmount: '0', netAmount: String(amount || '0'), applied: false, configError: false };
  if (bps >= 10000 || !isValidBech32(String(treasuryAddress || ''), 'qor')) return { feeAmount: '0', netAmount: String(amount || '0'), applied: false, configError: true };
  const grossBase = decimalToBaseUnits(normalizeAmount(amount), decimals);
  const feeBase = grossBase * BigInt(bps) / 10000n;
  const netBase = grossBase - feeBase;
  if (feeBase <= 0n || netBase <= 0n) return { feeAmount: '0', netAmount: String(amount || '0'), applied: false, configError: false };
  return {
    feeAmount: fromBase(feeBase.toString(), { exponent: decimals }),
    netAmount: fromBase(netBase.toString(), { exponent: decimals }),
    applied: true,
    configError: false,
  };
}

export function grossUpSwapInput(netAmount, feeBps = 0, treasuryAddress = '', decimals = 6) {
  const bps = Math.trunc(Number(feeBps) || 0);
  if (bps <= 0) return String(netAmount || '0');
  if (bps >= 10000 || !isValidBech32(String(treasuryAddress || ''), 'qor')) throw new Error('Swap fee configuration is unavailable.');
  const netBase = decimalToBaseUnits(normalizeAmount(netAmount), decimals);
  const denominator = BigInt(10000 - bps);
  // The wallet fee rounds down. Find the smallest gross amount that nets the quoted input.
  const gross = netBase > 0n ? (netBase - 1n) * 10000n / denominator + 1n : 0n;
  return fromBase(gross.toString(), { exponent: decimals });
}

export async function fetchSwapReceipt(networkKey: string, hash: string) {
  const config = getNetworkConfig(networkKey);
  const data = await fetchJsonWithTimeout(config.endpoints.rest + '/cosmos/tx/v1beta1/txs/' + encodeURIComponent(hash));
  const tx = data?.tx_response;
  if (!tx || tx.txhash?.toUpperCase() !== hash.toUpperCase() || Number(tx.height) <= 0 || tx.code == null) return null;
  return { status: Number(tx.code) === 0 ? 'Success' : 'Failed', timestamp: tx.timestamp, height: tx.height,
    errorCode: Number(tx.code) || '', errorText: tx.raw_log };
}

export async function submitAmmSwap({ mnemonic, derivationType = 'unified', accountIndex = 0, amountIn = '0', inputDecimals = 6, denomIn = 'uqor', denomOut = 'uusdc', minOut = '', poolId = '1', networkKey = defaultNetworkKey, feeBps = 0, treasuryAddress = '', onBroadcast = undefined as ((hash: string) => Promise<void>) | undefined }) {
  const policy = await requireTestnetSwaps(networkKey);
  if (policy.swapFeeBps !== feeBps || policy.treasuryAddress !== treasuryAddress) throw new Error('Fees changed. Review the swap again.');
  if (!/^[1-9]\d*$/.test(minOut)) throw new Error('Refresh the swap quote.');
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');

  const config = getNetworkConfig(networkKey);
  const status = getRpcStatus(networkKey);
  if (!status.enabled) {
    throw new Error(`${config.shortName} RPC and REST endpoints are required before broadcasting.`);
  }

  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  // Wallet fee is deducted from the input and paid to the treasury inside the
  // SAME transaction as the swap — atomic: either both land or neither does.
  const { feeAmount, netAmount, applied, configError } = computeSwapFee(amountIn, feeBps, treasuryAddress, inputDecimals);
  if (configError) throw new Error('Swap fee configuration is unavailable.');
  const preview = composeAmmSwap({
    sender: account.cosmos,
    poolId,
    amountIn: netAmount,
    inputDecimals,
    denomIn,
    denomOut,
    minOut,
    networkKey: config.key,
  });

  const messages: any[] = [];
  if (applied) {
    messages.push(bank.send({
      fromAddress: account.cosmos,
      toAddress: toNativeAddress(treasuryAddress),
      amount: [{ denom: denomIn, amount: decimalToBaseUnits(feeAmount, inputDecimals).toString() }],
    }));
  }
  messages.push(preview.message);

  const result = await submitHybridMessages({
    mnemonic,
    derivationType,
    accountIndex,
    messages,
    memo: '',
    networkKey: config.key,
    gasFloor: 900000,
    onBroadcast,
  });
  const txHash = result.transactionHash;

  return {
    kind: preview.kind,
    network: config.shortName,
    message: preview.message,
    result,
    txHash,
    quantumSecured: true,
    aegisFee: applied ? feeAmount : '0',
    netAmountIn: netAmount,
    explorerUrl: txHash ? `${config.explorerUrl.replace(/\/$/, '')}/tx/${txHash}` : '',
  };
}
const zeroAddress = '0x0000000000000000000000000000000000000000';

function normalizeBridgeChain(chain: any) {
  if (!chain) return null;
  return {
    chainId: String(chain.chain_id ?? chain.chainId ?? '').trim(),
    name: String(chain.name ?? chain.chain_id ?? chain.chainId ?? 'Unknown chain'),
    chainType: String(chain.chain_type ?? chain.chainType ?? '').trim(),
    status: String(chain.status ?? '').trim().toLowerCase(),
    bridgeContract: String(chain.bridge_contract ?? chain.bridgeContract ?? '').trim(),
    minConfirmations: Number(chain.min_confirmations ?? chain.minConfirmations ?? 0) || 0,
    architecture: String(chain.architecture ?? '').trim(),
    ibcChannelId: String(chain.ibc_channel_id ?? chain.ibcChannelId ?? '').trim(),
    ibcPortId: String(chain.ibc_port_id ?? chain.ibcPortId ?? '').trim(),
  };
}

const activeBridgeStatuses = new Set(['active', 'enabled', 'live', 'ready']);

function bridgeRouteDetail(chain: any) {
  if (!chain) return 'Transfers to this network are not available yet.';
  if (!activeBridgeStatuses.has(chain.status)) {
    return `Transfers to ${chain.name} are coming soon.`;
  }
  if (chain.chainType === 'ibc') {
    if (!chain.ibcChannelId) return `Transfers to ${chain.name} are coming soon.`;
    return `Transfers to ${chain.name} are available.`;
  }
  if (!chain.bridgeContract || chain.bridgeContract === zeroAddress) {
    return `Transfers to ${chain.name} are coming soon.`;
  }
  return `Transfers to ${chain.name} are available.`;
}

export async function fetchBridgeChains({ networkKey = defaultNetworkKey } = {}) {
  const config = getNetworkConfig(networkKey);
  const client = createClient({ network: config.preset, endpoints: sdkEndpointOverrides(config.key) });
  const data: any = await client.rest.getBridgeChains();
  const chains = Array.isArray(data?.chains) ? data.chains : [];
  return chains.map(normalizeBridgeChain).filter(Boolean);
}

export async function fetchBridgeRouteStatus({ networkKey = defaultNetworkKey, destinationChain = 'ethereum' } = {}) {
  const chainId = String(destinationChain || '').trim().toLowerCase();
  try {
    const chains = await fetchBridgeChains({ networkKey });
    const chain = chains.find((item: any) => item.chainId.toLowerCase() === chainId)
      || normalizeBridgeChain({ chain_id: chainId, name: chainId, status: 'unknown' });
    const isIbc = chain?.chainType === 'ibc';
    const hasQcbTarget = Boolean(chain?.bridgeContract && chain.bridgeContract !== zeroAddress);
    const hasIbcChannel = Boolean(chain?.ibcChannelId);
    const available = Boolean(
      chain
        && activeBridgeStatuses.has(chain.status)
        && (isIbc ? hasIbcChannel : hasQcbTarget),
    );
    return {
      available,
      mode: isIbc ? 'ibc' : 'qcb',
      chain,
      chains,
      source: '/qorechain/bridge/v1/chains',
      detail: bridgeRouteDetail(chain),
    };
  } catch (caught: any) {
    return {
      available: false,
      mode: 'qcb',
      chain: normalizeBridgeChain({ chain_id: chainId, name: chainId, status: 'unknown' }),
      chains: [],
      source: '/qorechain/bridge/v1/chains',
      detail: 'Bridge availability could not be checked. Try again later.',
      error: caught?.message || String(caught),
    };
  }
}

export function composeIbcTransfer({ sender, receiver, sourceChannel, sourcePort = 'transfer', denom = 'uqor', amount = '0', memo = '' }) {
  if (!sender) throw new Error('Create or import a wallet first.');
  if (!receiver?.trim()) throw new Error('Destination address is required.');
  if (!sourceChannel?.trim()) throw new Error('IBC channel is required.');
  return {
    kind: 'IBC transfer',
    message: ibc.transfer({
      sourcePort,
      sourceChannel,
      token: { denom, amount: toBase(String(amount || '0')) },
      sender,
      receiver: receiver.trim(),
      timeoutHeight: { revisionNumber: BigInt(0), revisionHeight: BigInt(0) },
      timeoutTimestamp: BigInt(Date.now() + 60 * 60 * 1000) * BigInt(1000000),
      memo,
    }),
  };
}
export function composeBridgeWithdraw({ sender, destinationChain = 'ethereum', destinationAddress, asset = 'uqor', amount = '0', networkKey = defaultNetworkKey }) {
  if (!sender) throw new Error('Create or import a wallet first.');
  if (!destinationAddress?.trim()) throw new Error('Destination address is required.');

  const message = bridge.bridgeWithdraw({
    sender,
    destinationChain,
    destinationAddress: destinationAddress.trim(),
    asset,
    amount: toBase(String(amount || '0')),
  });

  return {
    kind: 'Bridge withdrawal',
    broadcastEnabled: getRpcStatus(networkKey).enabled,
    rpcStatus: getRpcStatus(networkKey),
    message,
    registryReady: Boolean(qorechainRegistry().lookupType(message.typeUrl)),
  };
}

export async function submitBridgeTransfer({ mnemonic, derivationType = 'unified', accountIndex = 0, amount = '0', asset = 'uqor', destinationChain = 'ethereum', destinationAddress = '', networkKey = defaultNetworkKey, routeStatus }: any = {}) {
  if (!mnemonic?.trim()) throw new Error('Create or import a wallet first.');

  const config = getNetworkConfig(networkKey);
  const status = getRpcStatus(networkKey);
  if (!status.enabled) {
    throw new Error(`${config.shortName} RPC and REST endpoints are required before broadcasting.`);
  }

  const route = routeStatus || await fetchBridgeRouteStatus({ networkKey: config.key, destinationChain });
  if (!route.available) {
    throw new Error(route.detail || 'Transfers to this network are coming soon.');
  }

  const account = await getWalletAccount({ mnemonic, derivationType, accountIndex });
  const chain = route.chain || {};
  const isIbc = route.mode === 'ibc';
  const preview = isIbc
    ? composeIbcTransfer({
        sender: account.cosmos,
        receiver: destinationAddress,
        sourceChannel: chain.ibcChannelId,
        sourcePort: chain.ibcPortId || 'transfer',
        denom: asset,
        amount,
        memo: '',
      })
    : composeBridgeWithdraw({
        sender: account.cosmos,
        destinationChain: chain.chainId || destinationChain,
        destinationAddress,
        asset,
        amount,
        networkKey: config.key,
      });

  const result = await submitHybridMessages({
    mnemonic,
    derivationType,
    accountIndex,
    messages: [preview.message],
    memo: '',
    networkKey: config.key,
    gasFloor: isIbc ? 650000 : 850000,
  });
  const txHash = result.transactionHash;

  return {
    kind: preview.kind,
    network: config.shortName,
    mode: route.mode,
    chain,
    message: preview.message,
    result,
    txHash,
    quantumSecured: true,
    explorerUrl: txHash ? `${config.explorerUrl.replace(/\/$/, '')}/tx/${txHash}` : '',
  };
}
export function composeSvmMemo(text = 'Aegis AI', networkKey = defaultNetworkKey) {
  const instruction = createMemoInstruction(text);
  return {
    kind: 'SVM memo instruction',
    broadcastEnabled: getRpcStatus(networkKey).enabled,
    rpcStatus: getRpcStatus(networkKey),
    programId: instruction.programId.toBase58(),
    keyCount: instruction.keys.length,
  };
}
