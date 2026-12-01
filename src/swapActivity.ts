type Unit = { symbol: string; decimals: number };
export type SwapUnits = Map<string, Unit>;

export function swapMessage(tx: any, address: string) {
  return tx?.tx?.body?.messages?.find((message: any) =>
    message['@type'] === '/qorechain.amm.v1.MsgSwapExactIn' && message.sender === address);
}

// Unknown tokens stay in explicitly named base units until bank metadata is available.
function coin(raw: string, denom: string, units: SwapUnits) {
  if (!/^\d+$/.test(raw || '') || !denom) return;
  const unit = units.get(denom);
  const digits = raw.padStart((unit?.decimals ?? 0) + 1, '0');
  const shift = unit?.decimals ?? 0;
  const fraction = shift ? digits.slice(-shift).replace(/0+$/, '') : '';
  const amount = (shift ? digits.slice(0, -shift) : digits) + (fraction ? '.' + fraction : '');
  return { amount, symbol: unit?.symbol || denom };
}

export function swapActivity(tx: any, address: string, units: SwapUnits) {
  const msg = swapMessage(tx, address);
  if (!msg) return;
  const messages = tx.tx.body.messages;
  const index = messages.indexOf(msg);
  const attributes = (tx.events || []).filter((e: any) => e.type === 'amm_swap')
    .map((e: any) => Object.fromEntries(e.attributes.map((a: any) => [a.key, a.value])))
    .find((e: any) => e.sender === address && e.denom_out === msg.denom_out && String(e.pool_id) === String(msg.pool_id)
      && (e.msg_index == null || Number(e.msg_index) === index));
  const input = coin(msg.token_in?.amount, msg.token_in?.denom, units);
  const received = Number(tx.code) === 0 && attributes ? coin(attributes.amount_out, msg.denom_out, units) : undefined;
  const minimum = coin(msg.min_out, msg.denom_out, units);
  // The wallet takes its service fee with a bank send immediately before the AMM message.
  const feeSend = messages[index - 1];
  const feeCoin = feeSend?.['@type'] === '/cosmos.bank.v1beta1.MsgSend' && feeSend.from_address === address
    && feeSend.amount?.length === 1 && feeSend.amount[0].denom === msg.token_in?.denom ? feeSend.amount[0] : null;
  const serviceFee = feeCoin && coin(feeCoin.amount, feeCoin.denom, units);
  const networkFee = tx.tx.auth_info?.fee?.amount?.map((c: any) => coin(c.amount, c.denom, units))
    .filter(Boolean).map((c: any) => c.amount + ' ' + c.symbol).join(' + ');
  return {
    kind: 'swap', title: 'Swap', transactionType: 'Swap', amount: input?.amount, symbol: input?.symbol,
    swap: { outputSymbol: units.get(msg.denom_out)?.symbol || msg.denom_out, received: received?.amount,
      minimum: minimum?.amount, poolId: String(msg.pool_id), serviceFee: serviceFee?.amount, networkFee },
  };
}
