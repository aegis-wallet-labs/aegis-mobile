import assert from 'node:assert/strict';
import test from 'node:test';
import { proposalRequestMismatch } from '../src/proposalReview.ts';

test('checks the recipient in a chat proposal before showing the review', () => {
  const recipient = 'qor196c6wz9uygtwu5gm22wffh3shrf49rgy0uehz7';
  const request = 'Send 1 Qor to ' + recipient;
  const proposal = { action: 'transfer', asset: 'QOR', amount: '1', recipient };

  assert.equal(proposalRequestMismatch(proposal, request), '');
  assert.equal(proposalRequestMismatch(proposal, request + '.'), '');
  assert.match(proposalRequestMismatch({ ...proposal, recipient: 'qor1kndlxryvnkk3fz6kf7zzg9rw0yzch9cu7tj8us' }, request), /recipient/);
  assert.match(proposalRequestMismatch({ ...proposal, recipient: undefined }, request), /recipient/);
  assert.match(proposalRequestMismatch({ ...proposal, amount: '2' }, request), /amount/);
  assert.match(proposalRequestMismatch({ ...proposal, asset: 'fUSD' }, request), /asset/);
});
