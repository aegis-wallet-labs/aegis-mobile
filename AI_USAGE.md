# AI use in Aegis

## Building the wallet interface

We used OpenAI Codex to turn feedback from testing the Android wallet into changes to the React Native screens. One example came from a swap on Diana. The swap went through, but the app closed before the tester saw confirmation. After reopening the app, they saw a “Sent” entry and couldn’t tell which tokens they had exchanged.

Our reference was the wallet’s existing send flow. We wanted someone who had just approved a swap to see it pending, then see whether it succeeded or failed. Codex helped implement the pending screen, save the transaction hash as soon as the network accepted the swap, and use the receipt to update its status. It also helped update activity history so the swap has its own entry with the input and output tokens. [Swap screen](src/screens/ApprovedSwapScreen.tsx) · [Swap activity](src/swapActivity.ts)

The team tested on a phone, reported what actually happened, specified how the screens should behave, and chose to enable swaps only on Diana. Codex also helped diagnose a separate chat bug from a screenshot. The app found a valid recipient in the user’s message, then tried to read a regex capture that didn’t exist. We used that request to test the fix, including cases where the proposed recipient, amount, or token changes. [Recipient and amount regression test](scripts/proposal-review.test.mjs)

## How the in-app assistant works

A user can type “Send 1 QOR to …” and paste a native wallet address. The mobile app sends the request and selected network to the Aegis API. For an explicit QOR transfer in that format, the backend parses the amount and address directly. For questions such as a balance lookup, the backend can use OpenAI function calling to query QoreChain and answer with the result. A request to move funds produces a transaction proposal for the wallet to review. [Mobile chat client](src/chatService.ts)

On the phone, Aegis compares the proposal with the details in the user’s message and checks the available balance, including the network fee reserve. For a Diana swap, it fetches a quote and calculates the minimum amount the user will receive. The user reviews the details and authorizes the transaction. The wallet holds the keys, signs on the device, and broadcasts to QoreChain. [Proposal checks](src/proposalReview.ts) · [Review and approval](src/screens/HomeScreen.tsx) · [Signing and broadcast](src/qoreWallet.ts)
