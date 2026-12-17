# @sigilry/dapp Spec

## Overview

`@sigilry/dapp` defines the transport-agnostic dApp core:

- JSON-RPC client/server primitives
- Message schemas and runtime validation
- Provider abstractions and browser globals
- Transport interfaces and `WindowTransport`

## Scope

- Keep OpenRPC-derived schemas in `src/generated/schemas.ts` as the typed source of truth for dApp-extension RPC.
- Keep `LedgerApiResult` widened to object-or-array JSON until `openrpc-dapp-api.json#/components/schemas/LedgerApiResult` is fixed upstream.
- Provide typed RPC method contracts (`RpcMethods`) for callers and implementers.
- Keep transports decoupled from chain/business logic.

## WindowTransport Frame & Origin Isolation

- **REQ-DAPP-TRANSPORT-001** (Security boundary): `WindowTransport` MUST verify `event.source === this.win` — and, when `options.targetOrigin` is a concrete origin other than `"*"` or `"/"`, verify `event.origin === this.options.targetOrigin` — before parsing or handling any `SPLICE_WALLET_RESPONSE` reply or id-less `SPLICE_WALLET_REQUEST` notification. Foreign-frame, detached-frame (`source: null`), and mismatched-origin messages MUST be ignored without settling pending requests, removing listeners, or firing notification callbacks.
- **REQ-DAPP-TRANSPORT-002** (Security boundary): `WindowTransport.submit()` MUST generate request IDs exclusively through Web Crypto (`crypto.randomUUID()`, falling back to 128-bit `crypto.getRandomValues` hex in non-secure contexts; never `Date.now()` or `Math.random()`, failing loud if Web Crypto is unavailable). Once a request settles or times out, its listener is removed so replaying an old reply has no effect.
- **REQ-DAPP-TRANSPORT-003** (Security boundary): `DEFAULT_TRANSPORT_OPTIONS.targetOrigin` MUST default to the HTML same-origin literal `"/"`, applied to outbound `submit`, `notify`, and `submitResponse` `postMessage` calls unless explicitly overridden by `options.targetOrigin`.

## Transaction replies (4.x public API)

A missed reply can leave a submitted transaction pending. Each request has its own deadline and reply listener. Wallet notifications use an independent subscription.

- **REQ-DAPP-TRANSPORT-004**: WindowTransport MUST default to 380000 ms for `prepareExecute` and `prepareExecuteAndWait` and 30000 ms otherwise, with an explicit `timeout` overriding both (discovery-store.test.ts).
- **REQ-DAPP-TRANSPORT-005**: On either execution deadline or immediately on a matching unreadable error, WindowTransport MUST return `TRANSACTION_OUTCOME_UNKNOWN` (provisional SDK code `-32090`) with `data: { outcome: "unknown", canRetry: false, source: "window-transport" }`, advise against resubmission, direct callers to transaction history and never retry (discovery-store.test.ts).
- **REQ-DAPP-TRANSPORT-006**: The server, WindowTransport and WalletConnectTransport MUST preserve wallet RPC code, message and optional JSON data through delivery to the client (transport-window.test.ts, transport-walletconnect.test.ts and discovery-store.test.ts).

## Inputs and Sources of Truth

- OpenRPC specs: `packages/dapp/api-specs/openrpc-dapp-api.json`, `packages/dapp/api-specs/openrpc-user-api.json`
- Codegen script: `packages/dapp/scripts/codegen.ts`

## Non-Goals

- React hook abstractions (owned by `@sigilry/react`)
- Ledger endpoint request body typing for Canton JSON API v2 (owned by `@sigilry/canton-json-api`)
- Provider discovery and the push-event channel — see [`./discovery.spec.md`](./discovery.spec.md)
  (the `mipd`/`viem`-tier substrate the React tier builds on)

## Related Specs

- `SPEC.md`
- [`./discovery.spec.md`](./discovery.spec.md) — provider discovery (`canton:announceProvider`) + push-event channel
- `specs/relay-protocol.spec.md`
- `packages/react/SPEC.md`
