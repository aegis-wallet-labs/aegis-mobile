export const NATIVE_ONLY_LAUNCH = true;

export const NATIVE_ONLY_ERROR =
  'AEGIS currently supports QoreChain Native transactions only. Use a qor1 address.';

export function isNativeToken(token: any) {
  return Boolean(token)
    && !token?.erc20Address
    && !token?.svmMint
    && (!token?.vm || token.vm === 'Native');
}

export function isNativeActivity(item: any) {
  return !/(?:\bEVM\b|\bSVM\b|Cross-VM)/i.test(String(item?.title || ''));
}
