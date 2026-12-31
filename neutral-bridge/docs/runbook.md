# Deployment and recovery runbook

This runbook describes required controls. It does not provision repositories, permissions, secrets or a live consumer.

## Repository separation

1. The bridge repository contains only the reviewed source export allowlist and synthetic tests.
2. A separate public state-only repository contains no application code. Its protected branch stores opaque fixed-size ciphertext commits only; repository visibility exposes no plaintext event data.
3. The private application repository remains private. It is neither a source, fork, remote nor history parent of either public repository.

Export into a new empty Git history from the exact reviewed allowlist. Never push a private branch, mirror a repository or copy its commit history.

## Required controls before activation

- Protect bridge main: pull requests required, linear history, no force update, no deletion and no bypass actors.
- Protect the state branch: linear history, no force update, no deletion and no bypass actors.
- Verify effective rules independently. A missing or hidden bypass list is not proof of an empty list.
- Install a narrowly scoped GitHub App only on the selected private repository: Issues write and Metadata read; no Contents, Administration or Actions write.
- Restrict the App installation token to the single private repository and verify App ID, installation ID, stable bot user ID and repository ID.
- Use a separate fine-grained PAT selected for only the state repository (Contents read/write and Metadata read, no other grants). Independently inspect that token's selected-repository and permissions configuration in GitHub Settings. The private application repository must return 404; verify the exact public state and bridge repository identities and the enforced state ruleset. Public repository `permissions` fields are not proof of the token's actual grant.
- Use a separate read-only workflow token for completed run metadata.
- Pin repository IDs, genesis, workflow ID, App ID, installation ID, bot ID and ruleset fingerprints in protected configuration.
- Store the journal master key, Telegram token, App private key and owner/chat identifiers only in protected secrets. Never place them in source, logs, artifacts or workflow inputs.
- Allow only trusted protected main, one GitHub-hosted consumer, a protected environment and one concurrency group.
- Pull requests and forks run synthetic tests only, without secrets and without network access.
- Verify the exact source SHA, effective permissions, identities, environment and zero additional infrastructure cost before enrollment.

## Protected configuration inventory

Repository variables (never put their values in source):
- Bridge: BRIDGE_MODE, BRIDGE_PROTECTION_VERIFIED, BRIDGE_EXCLUSIVE_CONSUMER_VERIFIED, BRIDGE_REPOSITORY_OWNER, BRIDGE_REPOSITORY_NAME, BRIDGE_REPOSITORY_ID, BRIDGE_WORKFLOW_ID, BRIDGE_MAIN_RULESET_FINGERPRINT.
- State: STATE_TOKEN_SCOPE_VERIFIED, STATE_REPOSITORY_OWNER, STATE_REPOSITORY_NAME, STATE_REPOSITORY_ID, STATE_BRANCH, STATE_RULESET_FINGERPRINT, STATE_GENESIS_SHA.
- Private issue/App: PRIVATE_REPOSITORY_OWNER, PRIVATE_REPOSITORY_NAME, PRIVATE_REPOSITORY_ID, PRIVATE_ISSUE_NUMBER, OWNER_LOGIN, PRIVATE_APP_ID, PRIVATE_APP_BOT_USER_ID, PRIVATE_APP_INSTALLATION_ID.
- Telegram identity: TELEGRAM_BOT_ID, TELEGRAM_OWNER_EPOCH.

Protected secrets:
- STATE_REPOSITORY_TOKEN, JOURNAL_MASTER_KEY, PRIVATE_APP_PRIVATE_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_USER_ID, TELEGRAM_PRIVATE_CHAT_ID.

GitHub reserves the `GITHUB_` prefix for runtime context. Configure the GitHub App
under `PRIVATE_APP_ID`, `PRIVATE_APP_BOT_USER_ID`,
`PRIVATE_APP_INSTALLATION_ID` (environment variables) and
`PRIVATE_APP_PRIVATE_KEY` (environment secret) in repository settings.
The worker workflow maps these settings to its existing process-only
`GITHUB_APP_ID`, `GITHUB_APP_BOT_USER_ID`,
`GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY` names.
Never create repository secrets or variables beginning with `GITHUB_`.

GITHUB_TOKEN is the workflow-provided token with supported read-only contents/actions permissions; it cannot write Issues or repository contents. It must not have Issues write; Issue #23 writes are performed only by the dedicated App token. Public GET requests for `/repos/{owner}/{repo}/rules/branches/main`,
`/repos/{owner}/{repo}/rulesets/{id}` and completed workflow-run metadata must
be proven independently under this minimum `GITHUB_TOKEN` scope. The worker
cannot infer an empty ruleset bypass list from an API that omits that field:
a separate authorized reviewer must verify the active public-repository
rulesets, their real bypass actors and pinned fingerprints before setting
the protection-verified flag. No unsupported `administration` workflow
permission or expanded token is allowed.

For an owner-owned fine-grained PAT, `GET /repos/{owner}/{public_repo}` may report
`permissions.admin=true` and `permissions.push=true` for **both** public repositories:
that object describes the account's repository role, not the PAT's selected-repository
scope. Do not use it to prove or disprove write access. The runtime verifies the
private repository returns 404, both public repository IDs, and the active pinned
state ruleset without issuing a write probe to the bridge. These read-only checks
cannot independently prove that the token lacks public bridge Contents write.
The privileged reviewer must separately verify in GitHub PAT settings that **only**
the state repository is selected and only Contents read/write plus Metadata read
are granted. A 403 for administration alone is not proof of absent Contents write.
Keep `STATE_TOKEN_SCOPE_VERIFIED` false until both the independent scope review
and runtime read-only verification succeed. Never put PAT credentials in logs or issues.

Set the three verification flags to true only after the corresponding independent checks have been recorded. The workflow remains disabled when BRIDGE_MODE is unset or off.

## Commissioning

1. Keep bridge mode set to commissioning.
2. Verify bot identity, private chat identity, empty webhook, App identity, state repository identity, token isolation and effective branch protections.
3. Provision a public state-only repository with one empty genesis commit and an active no-force/no-delete/linear-history ruleset with no bypass actors. Record its repository ID, ruleset fingerprint, genesis SHA and tree SHA in protected configuration. Do not store business data in the genesis commit.
4. Enroll once using the pinned epoch and genesis.
5. Send exactly one fixed Russian ТЕСТ message. Accept only the owner's private reply containing exactly ТЕСТ to that exact message.
6. Persist the TEST result before acknowledgement and advance the durable cursor only after a verified acknowledgement.
7. Independently verify the successful completed workflow run and journal readback.
8. Only after separate approval set BRIDGE_MODE to activation and dispatch the explicit activate operation. Confirm the durable ACTIVATE event, then change BRIDGE_MODE to active; scheduled polling is disabled until this final step.

## Normal operation

- The worker runs only on protected main, on a bounded schedule or an explicit manual dispatch.
- When no question is open, the worker still checks Telegram updates at the current durable cursor. It never advances the cursor or acknowledges updates in this idle path; returned updates are surfaced as `INBOX_PENDING`. Successful poll freshness is recorded as `INBOX_CHECK` at most once per 12 hours; newly observed update IDs are recorded separately as `INBOX_ACTIVITY`, once per new maximum ID. Empty polls do not extend the update-ID sequence horizon. Telegram retains updates for no more than 24 hours and may choose a random next `update_id` after a week without new updates. With a nonzero cursor, a poll gap of 23 hours or more or six days without a new update is a hard stop for manual review; never reset or skip the offset.
- It reads only the pinned private issue and one private Telegram chat.
- It sends only validated, versioned owner questions. If a question changes after it has been sent, close the old comment and create a new decision comment with a new ID; an in-place edit changes the digest and stale replies are rejected.
- It stores the decision in the encrypted journal, publishes a constrained issue receipt, verifies the readback, acknowledges the owner and advances the cursor in that order.
- After the first acknowledged choice, continue observing replies to that exact bound question
  until it is independently resolved, changed or expired. A subsequent bound REVOKE
  or conflicting reply is durable evidence blocking review of the earlier choice.
  Do not send a second ACK, create another receipt or treat Telegram text as a
  direct PMS action. Any unprocessed owner update, unavailable inbox, source edit,
  expiry or missing protection proof stops the read-only verification.
- A receipt is a saved answer, not an execution command or irrevocable consent.
  Independent 00 review must verify the exact original question version,
  authenticated journal, completed run, unchanged issue receipt and a fresh
  private inbox before any separately approved action. A reviewer closes the
  exact version manually; no automatic closing, financial action or execution.
- If multiple open questions exist, stop and resolve them manually.

## Manual inbox-gap assessment (no automatic recovery)

A scheduled `IDLE` on the original worker is **not** evidence of a successful
`getUpdates` call. The last durable `INBOX_CHECK` can be older than 23 hours
even while the schedule continues to run. This threshold is measured against
the **recorded checkpoint**, which is updated no more than once per 12 hours;
a fresh empty poll must not extend the six-day last-new-update horizon.

When a poll gap is 23 hours or greater or there has been no newly observed
update for six days, preserve the existing STOP. Do not replay old `enroll`,
`test` or `activate` operations. Do not reuse a high Telegram offset to
inspect a stale inbox: doing so can acknowledge a lower randomly assigned
update ID after a week of inactivity.

A reviewer may run the isolated `OwnerBridge.assessInboxRecovery(expectedTip)`
method **only in a separate explicitly reviewed read-only operation**. It
requires a pinned exact encrypted journal HEAD (40-hex SHA), the original
identity and active protections, a complete authenticated first-parent
journal, no open source questions or unsettled journal/ACK/send intents,
and `getUpdates(0)` with no queue acknowledgement. It refuses pending
updates and any journal tip change. A clean result is
`RECOVERY_MANUAL_REVIEW_REQUIRED`, **not** an approval to resume.
Repeated assessment makes no journal commits, sends no messages and changes
no cursor. The current worker deliberately has **no recovery dispatch input**.

Before 00 authorizes any later state-changing recovery operation, the owner
must independently reconcile the original private chat, all unresolved
questions, possibly ambiguous sends and any replies that may have expired
from Telegram's 24-hour retention window. The unobserved interval must be
recorded as an explicit, non-complete history gap tied to the verified tip.
If any evidence is missing, ID sequence is doubtful, queue is nonempty or
state changed, remain stopped and use the manual fallback. Even an empty
queue cannot prove that messages older than 24 hours never existed.
Never declare historical completeness, discard old answers or reset/advance
`offset` as a repair. A separate reviewed protocol and 00 authorization
are required before starting a new observation epoch.

## Rollback

Set mode to off, stop the consumer and preserve the journal and update queue. Do not delete or reset the state repository, force-update a branch, remove evidence or clear Telegram updates. Restore manual owner review and reconcile the last durable journal tip before restart.

## Recovery

Read the complete first-parent history from the pinned genesis. Verify every fixed envelope, nonce uniqueness, AEAD tag, AAD, sequence and parent. Never skip a missing commit or repair history by rewriting it. If the history cap or retention coverage is reached, stop and prepare a separately reviewed archive/migration that preserves the authenticated old tip.
