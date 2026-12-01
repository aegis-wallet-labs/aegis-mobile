function sameToken(expected: string, proposal: any) {
  const value = String(expected || '').trim().toLowerCase();
  const candidates = [proposal?.asset, proposal?.denom, proposal?.fromToken, proposal?.denomIn]
    .map((item) => String(item || '').trim().toLowerCase());
  return candidates.includes(value) || candidates.includes(`u${value}`) || (value.startsWith('u') && candidates.includes(value.slice(1)));
}

export function proposalRequestMismatch(candidate: any, request: string) {
  const text = String(request || '');
  if (candidate?.action === 'transfer') {
    const transferMatch = text.match(/\b(?:send|transfer)\s+(?:of\s+)?(\d+(?:\.\d+)?|\.\d+)(?:\s+([a-z][a-z0-9_./-]*))?/i);
    if (!transferMatch) return '';
    const requested = Number(transferMatch[1]);
    const received = Number(candidate.amount);
    if (!Number.isFinite(received) || Math.abs(requested - received) > 0.000000001) {
      return `The returned proposal amount (${candidate.amount || 'unknown'} ${candidate.asset || 'tokens'}) does not match your latest request (${transferMatch[1]}).`;
    }
    const requestedAsset = ['to', 'token', 'tokens'].includes(String(transferMatch[2] || '').toLowerCase()) ? '' : transferMatch[2] || '';
    if (requestedAsset && !sameToken(requestedAsset, candidate)) {
      return `The returned proposal asset (${candidate.asset || 'unknown'}) does not match the token in your latest request (${requestedAsset}).`;
    }
    const requestedRecipient = text.match(/\bqor1[a-z0-9]{8,}\b/i)?.[0];
    if (requestedRecipient && String(candidate.recipient || '').toLowerCase() !== requestedRecipient.toLowerCase()) {
      return 'The returned proposal recipient does not match the address in your latest request.';
    }
    return '';
  }
  if (candidate?.action === 'swap') {
    const swapMatch = text.match(/\bswap\s+(\d+(?:\.\d+)?|\.\d+)\s+([a-z][a-z0-9_./-]*)\s+(?:to|for)\s+([a-z][a-z0-9_./-]*)/i);
    if (!swapMatch) return '';
    if (Math.abs(Number(swapMatch[1]) - Number(candidate.amount)) > 0.000000001 ||
        !sameToken(swapMatch[2], { asset: candidate.fromToken, denom: candidate.denomIn }) ||
        !sameToken(swapMatch[3], { asset: candidate.toToken, denom: candidate.denomOut })) {
      return 'The returned swap proposal does not match your latest amount or token pair.';
    }
  }
  return '';
}
