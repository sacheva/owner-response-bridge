# Neutral owner-response bridge

A provider-neutral reference implementation for one-owner decisions over a private messaging channel. It uses Node.js LTS built-ins only and has no runtime package dependencies.

## Security model

- The bridge accepts only a pre-enrolled owner, bot, private chat and registration epoch.
- The first exchange is a non-authorizing TEST. It cannot approve code or execute a business action.
- A reply must target the exact outbound message and exact question version.
- A durable encrypted journal event is written before an issue receipt, acknowledgement or cursor advancement.
- The state journal contains fixed-size AES-256-GCM ciphertext only. Event data and identifiers remain inside ciphertext.
- A 256-bit master key is separated with HKDF-SHA256. AAD binds envelope version, genesis, parent commit and sequence.
- No inbound webhook, queue reset, negative offset, force update, or automatic retry after an ambiguous send is permitted.
- Unknown identity, permissions, incomplete history, stale version, CAS conflict or cryptographic failure stops the cycle.
- A receipt is evidence of a recorded response, not authorization to execute the decision. A separate completed-main run proof is required before review.

## Local checks

Requires Node.js 22 LTS or later. Run the synthetic tests with Node's built-in test runner. No live Telegram or GitHub calls are made by the tests.

## Deployment

This is a candidate, not an activated service. Do not add credentials or enable the worker until the branch protections, repository isolation, application permissions, protected environment and owner TEST exchange have been independently verified.
