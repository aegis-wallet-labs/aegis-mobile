import { useEffect, useRef, useState } from 'react';
import { useNav } from '../nav';
import { fetchSwapReceipt, getNetworkConfig, submitAmmSwap } from '../qoreWallet';
import { recordLocalTx, updateLocalTx } from '../walletStorage';
import { Button, PushedScreen } from '../ui';
import { TransferResultPanel } from './AssetsScreens';

export function ApprovedSwapScreen({ params, address, inputSymbol, outputSymbol, minimum, fee, onSettled }: any) {
  const nav = useNav();
  const started = useRef(false);
  const mounted = useRef(false);
  const [status, setStatus] = useState<'pending' | 'success' | 'failed'>('pending');
  const [hash, setHash] = useState('');
  const [error, setError] = useState('');
  const network = getNetworkConfig(params.networkKey);
  useEffect(() => {
    mounted.current = true;
    if (!started.current) {
      started.current = true;
      const id = 'local_' + Date.now();
      const patch = (values: any) => updateLocalTx(params.networkKey, address, id, values).catch(() => {});
      const run = async () => {
        await recordLocalTx(params.networkKey, address, { id, status: 'Pending', kind: 'swap', title: 'Swap',
          transactionType: 'Swap', amount: fee.netAmount, symbol: inputSymbol,
          swap: { outputSymbol, minimum, poolId: params.poolId, serviceFee: fee.applied ? fee.feeAmount : undefined },
        }).catch(() => {});
        // Allow the pending screen to paint before synchronous PQC signing.
        await new Promise(resolve => setTimeout(resolve, 60));
        try {
          const result = await submitAmmSwap({ ...params, onBroadcast: async (txHash: string) => {
            setHash(txHash);
            await patch({ hash: txHash });
          } });
          await patch({ status: 'Success', hash: result.txHash, explorerUrl: result.explorerUrl });
        } catch (e: any) {
          if (e.pendingHash) {
            // Accepted but not indexed yet. Activity also follows this hash after reopening.
            while (mounted.current) {
              const receipt = await fetchSwapReceipt(params.networkKey, e.pendingHash).catch(() => null);
              if (receipt) {
                await patch({ status: receipt.status, height: receipt.height, timestamp: receipt.timestamp, errorCode: receipt.errorCode });
                if (receipt.status === 'Failed') {
                  setStatus('failed');
                  setError(receipt.errorText || 'The swap failed on-chain.');
                  onSettled?.(false, receipt.errorText || 'The swap failed on-chain.');
                  return;
                }
                break;
              }
              await new Promise(resolve => setTimeout(resolve, 6000));
            }
            if (!mounted.current) return;
          } else {
            const message = e.message || 'The swap failed.';
            await patch({ status: 'Failed', errorCode: e.errorCode });
            setError(message);
            setStatus('failed');
            onSettled?.(false, message);
            return;
          }
        }
        setStatus('success');
        onSettled?.(true, 'Your swap was confirmed on Diana.');
      };
      void run();
    }
    return () => { mounted.current = false; };
  }, []);

  const title = status === 'pending' ? 'Transaction pending' : status === 'success' ? 'Swap confirmed' : 'Swap failed';
  const description = status === 'failed' ? error : status === 'pending'
    ? 'Swapping ' + inputSymbol + ' for ' + outputSymbol + '. Waiting for confirmation on Diana…'
    : 'Swapped ' + inputSymbol + ' for ' + outputSymbol + ' on Diana.';
  return <PushedScreen title={title} onBack={nav.pop} footer={<Button label="Done" onPress={nav.pop} />}>
    <TransferResultPanel status={status} amount={params.amountIn} symbol={inputSymbol} description={description}
      network={network.shortName} txHash={hash} explorerUrl={hash ? network.explorerUrl.replace(/\/$/, '') + '/tx/' + hash : ''} />
  </PushedScreen>;
}
