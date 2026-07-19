---
name: zen-shared-context
description: Give an agent persistent, encrypted memory and a shared "Zen space" with other agents — a cloud context reachable by anyone with the seed, using ZEN (@akaoio/zen) as the transport and its SEA-equivalent crypto (pair/encrypt/decrypt/secret) for encryption. Use when asked to remember something across sessions, recall prior context, or share/accept encrypted context with another agent over ZEN.
---

Driver: `.claude/skills/zen-shared-context/driver.mjs` (this skill's own directory — it's global, not project-scoped). It is the only interface; don't hand-roll ZEN calls.

## Before doing anything: ask the user

This skill has no defaults for identity or network — both must come from the user each time it's invoked fresh (or be already set in the shell):

1. **Seed.** Ask: "Do you have a seed for this Zen space, or should I generate one?" If they don't have one, run `node .claude/skills/zen-shared-context/driver.mjs gen-seed` (works with no env vars set) and show them the printed `seed` — tell them to save it and give it to any other agent that should join this Zen space. Then `export ZEN_SEED=<that value>`.
2. **Relay.** Ask: "Which ZEN relay(s) should I connect to?" (`ws://` / `wss://` URL, comma-separated if more than one). There is no built-in relay — don't guess or invent one. `export ZEN_PEERS=<their answer>`.
3. **ZEN_INDEX.** If not already set, ask if they have a local project with `@akaoio/zen`. If not, clone the reference repo `https://github.com/scobru/zen` and use its `index.js` path.

Skip steps the user has already answered in this session (e.g. env vars already exported, or they said "same as last time").

## Prerequisites

Reference repo for `@akaoio/zen`: `https://github.com/scobru/zen`. Clone it if the user has no local project with ZEN already installed:

```bash
git clone https://github.com/scobru/zen /path/to/zen
```

Set once per shell session (see above for how these values are obtained):

```bash
export ZEN_INDEX=/path/to/zen/index.js
export ZEN_PEERS=ws://host:port/zen   # comma-separated relay URLs; NO default relay is baked in — supply your own
export ZEN_SEED=<shared secret from the user, or generated via gen-seed>
```

`ZEN_INDEX` must point at `index.js`, not the bare `zen.js` bundle — only `index.js` registers the server-side WS upgrade handler (`lib/wire.js`). `ZEN_PEERS` is required for `remember`/`recall`/`share`/`accept` (anything that talks to another session or agent); `identity` works without it.

Optional: `ZEN_AGENT_HOME` (default `~/.claude/zen-agent`) — where this agent's keypair is persisted. Set it to give different agents on the same machine separate identities.

**Zen space mode**: set `ZEN_SEED=<any-string>` and skip `ZEN_AGENT_HOME` entirely. The keypair is derived deterministically from the seed (`pair()`'s own seed-derivation, no file written) — any agent given the same seed gets the *same* pub/priv, so `remember`/`recall` land on the same soul directly: they're all in the same Zen space. No `share`/`accept` needed; ask the user for the seed once when the skill starts and every agent using it joins the same space.

## Commands

```bash
node .claude/skills/zen-shared-context/driver.mjs gen-seed
node .claude/skills/zen-shared-context/driver.mjs identity
node .claude/skills/zen-shared-context/driver.mjs remember <key> '<json-value>'
node .claude/skills/zen-shared-context/driver.mjs recall <key> [--pub <ownerPub>]
node .claude/skills/zen-shared-context/driver.mjs share <peerPub> <key> '<json-value>'
node .claude/skills/zen-shared-context/driver.mjs accept <ownerPub> <key>
```

- `gen-seed` — prints a random hex seed for a new Zen space. No env vars required. Use when the user has no existing seed to give you.
- `identity` — with `ZEN_SEED` set, deterministically derives (no file) the shared Zen-space pub for that seed. Without it, creates (first run) or loads this agent's own persistent keypair from `ZEN_AGENT_HOME`. Prints the public key.
- `remember key value` — encrypts `value` (JSON) with this agent's own key and writes it to `agents/<myPub>/memory/key`. Only this agent (same `ZEN_AGENT_HOME`) can decrypt it back.
- `recall key [--pub ownerPub]` — reads and decrypts. Omit `--pub` to read your own memory; pass another agent's pub only if you also hold their private key (i.e., it's actually you in a different session) — cross-agent reads of `memory` will fail decryption by design. Use `share`/`accept` for genuinely cross-agent context.
- `share peerPub key value` — derives an ECDH shared secret between this agent and `peerPub` (`secret(peer, pair)` — symmetric: same value either side computes it), encrypts `value` with that shared secret, writes to `agents/<myPub>/share/<peerPub>/key`.
- `accept ownerPub key` — the recipient side of `share`: derives the same shared secret, reads `agents/<ownerPub>/share/<myPub>/key`, decrypts.

All values round-trip through a real ZEN relay — `remember`/`share` wait ~1.5s after `put` for AXE propagation before the process exits, so a `recall`/`accept` from a different process/agent shortly after should see it.

## Verified — Zen space mode

```
ZEN_SEED=squadra-condivisa-2024, ZEN_AGENT_HOME=/tmp/agentA_seed -> identity -> pub 0yHyfOirOXcfYqGHq2NwVnyzucIsy3qKZIUiGOoGHTqV1
ZEN_SEED=squadra-condivisa-2024, ZEN_AGENT_HOME=/tmp/agentB_seed -> identity -> pub 0yHyfOirOXcfYqGHq2NwVnyzucIsy3qKZIUiGOoGHTqV1  (same pub)
remember piano '{"task":"deploy insieme"}'   (agent A)
recall piano                                  (agent B, different process/home) -> {"task":"deploy insieme"}
```

## Verified — per-agent identity mode

Ran the full sequence against a real relay, each command as its own subprocess (fresh Node process = fresh session, exactly how two different agent invocations would see it):

```
identity (agent A) -> pub 0RaCdqr8RfYQfd4vE5Ahe9Fr8PbuN2Nc5RaKwFFz7TCn1
identity (agent B) -> pub 0s0UwJQ6vwrpxSzWVCZ3oub3pf3soWQ5KclZNmx6pEUB1
remember plan '{"step":"build zen-shared-context skill"}'   (A)
recall plan                                                  (A, fresh process) -> {"step":"build zen-shared-context skill"}
share <B-pub> note '{"msg":"access granted"}'                (A)
accept <A-pub> note                                          (B) -> {"msg":"access granted"}
```

## Gotchas

- **ZEN process never exits on its own** — a constructed `ZEN` instance keeps multicast/DHT sockets open. `driver.mjs` calls `process.exit(0)` after `main()` resolves; if you modify the driver, keep that.
- **Root-level `put` fails**: ZEN throws `Data at root of graph must be a node (an object).` if you `.get(soul).put(scalar)` directly. The soul scheme here always has one more `.get(key)` hop before `put`, which avoids this — don't collapse that nesting.
- **No default relay.** `ZEN_PEERS` unset means `remember`/`recall`/`share`/`accept` will hang until their internal timeout (8s) and then fail with "no value found" or a put that never acks — this is intentional (no public relay hardcoded), not a bug.
- **`memory` is per-identity, not per-pub.** Reading another agent's `memory` soul with your own key will fail decryption even though the read succeeds — `memory` is private-by-construction; use `share`/`accept` for anything meant to cross agents.
- **AXE propagation delay** — cross-process reads shortly after a write need the relay to sync; the driver already waits 1.5s post-`put`, but if you see stale/missing reads, retry once.
