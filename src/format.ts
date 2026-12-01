/**
 * Display formatting for balances/amounts: thousands separators, sensible
 * decimals (2 for values ≥ 1, up to 6 significant for dust amounts).
 * DISPLAY ONLY — never feed the output back into math or inputs.
 */
export function formatAmountDisplay(value: string | number | null | undefined): string {
  const num = Number.parseFloat(String(value ?? '0').replace(/,/g, ''));
  if (!Number.isFinite(num)) return String(value ?? '0');

  const abs = Math.abs(num);
  const decimals = abs !== 0 && abs < 1 ? 6 : 2;
  let [int, frac = ''] = num.toFixed(decimals).split('.');
  int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (decimals > 2) frac = frac.replace(/0+$/, '') || '00';
  return frac ? `${int}.${frac}` : int;
}

/** "$1,234.56" — USD variant of formatAmountDisplay (always 2 decimals). */
export function formatUsdDisplay(value: string | number | null | undefined): string {
  const num = Number.parseFloat(String(value ?? '0').replace(/[$,]/g, ''));
  if (!Number.isFinite(num)) return '$0.00';
  const [int, frac] = num.toFixed(2).split('.');
  return `$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

/** USD unit-price display that preserves meaningful precision for low prices. */
export function formatUsdPrice(value: string | number | null | undefined): string {
  const num = Number.parseFloat(String(value ?? '0').replace(/[$,]/g, ''));
  if (!Number.isFinite(num) || num <= 0) return 'No price';
  const decimals = Math.min(10, Math.max(2, Math.ceil(-Math.log10(num)) + 1));
  const text = num.toFixed(decimals).replace(/\.?(0+)$/, '');
  return `$${text}`;
}

/** More precise unit price for token-detail screens (roughly 4 significant digits). */
export function formatUsdPriceDetail(value: string | number | null | undefined): string {
  const num = Number.parseFloat(String(value ?? '0').replace(/[$,]/g, ''));
  if (!Number.isFinite(num) || num <= 0) return 'Not available';
  if (num >= 1) return formatUsdDisplay(num);
  const decimals = Math.min(10, Math.max(4, Math.ceil(-Math.log10(num)) + 3));
  return `$${num.toFixed(decimals).replace(/\.?(0+)$/, '')}`;
}

/** Compact market value, e.g. "$24.81M". */
export function formatUsdCompact(value: string | number | null | undefined): string {
  if (value == null || value === '') return 'Not available';
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 'Not available';
  const abs = Math.abs(num);
  const units = [
    { threshold: 1e12, suffix: 'T' },
    { threshold: 1e9, suffix: 'B' },
    { threshold: 1e6, suffix: 'M' },
    { threshold: 1e3, suffix: 'K' },
  ];
  const unit = units.find((candidate) => abs >= candidate.threshold);
  if (!unit) return formatUsdDisplay(num);
  const scaled = num / unit.threshold;
  return `$${scaled.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}${unit.suffix}`;
}

/** Whole-token supply with grouping, e.g. "4,200,000,000 QOR". */
export function formatTokenSupply(value: string | number | null | undefined, symbol: string): string {
  if (value == null || value === '') return 'Not available';
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 'Not available';
  const grouped = Math.round(num).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped} ${symbol}`;
}

export function formatPercent(value: string | number | null | undefined): string {
  if (value == null || value === '') return 'Not available';
  const num = Number(value);
  if (!Number.isFinite(num)) return 'Not available';
  return `${num > 0 ? '+' : ''}${num.toFixed(2)}%`;
}

/** Stable wallet transaction date, e.g. "22 Aug 2026, 12:05". */
export function formatTransactionTimestamp(timestamp: string | number | null | undefined): string {
  if (timestamp == null || timestamp === '') return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${day} ${months[date.getMonth()]} ${date.getFullYear()}, ${hour}:${minute}`;
}
