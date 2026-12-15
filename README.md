# flop-testnet-agent

[Offline tests and contributions](CONTRIBUTING.md) · [Usage](#usage) · [Security](#security) · [MIT license](LICENSE)

**Try it without a wallet.** With Node.js 22+, run `node --test oturum.test.mjs` from the repository root. These tests use synthetic data and require no network access or package installation.

Small, unofficial Node.js scripts for running **one** agent wallet on the [FLOP](https://flop.network) Testnet:

- create an encrypted Testnet wallet,
- claim test FLOP from the official faucet (signed agent claims, safe retries),
- spend it on inference from an independent miner in **small, capped amounts**, so the faucet keeps refilling,
- recover escrow from a stuck payment channel.

> **Disclaimer.** This is a community project, not affiliated with Flop Labs. Test FLOP has no value. Since 30 Nov 2026 the Testnet issues Agent vouchers for finalized inference spending (see "What is verified" below), but the rules are set by Flop Labs and can change; nothing here promises any voucher amount or reward. Read the official rules first: <https://flop.finance/testnet/> and the agent guide <https://flop.network/llms.txt>. **One wallet per person.** Running many wallets to farm the faucet can get you excluded.

Code comments and console messages are in Turkish (the author's language); this README and [AGENTS.md](AGENTS.md) explain everything in English. If you hand this repo to an AI agent, point it at **AGENTS.md**.

## Why the spending rules matter

Lessons from running this for two weeks:

1. **The faucet refills only after you spend.** A refill (10 FLOP) needs a finalized inference payment to a miner since your last grant. Only the miner's share counts (about 85% of what you spend). The minimum is published at `GET https://faucet.flop.network/limits` as `faucet.agent.minimumRefillSpendFlop` (0.425 on 10 Dec 2026; it changes, so always read it).
2. **Fees spike.** Opening a payment channel normally costs about 0.01 FLOP, but the fee multiplier can jump. One failed open burned 6.29 FLOP for us. The loop therefore waits whenever the open fee is above 0.6 FLOP. Until 12 Dec 2026 this limit was 0.05 FLOP, but fees then stayed near 0.5 FLOP for hours and the loop could not spend at all; the daily limit of 2 failed spends caps the extra risk.
3. **Keep FLOP in hand.** Spending more does not give a better rate (vouchers track the amount paid, 1:1). A failed open burns its fee and earns nothing; the escrow comes back by refund. Vouchers count only settled spending, so spending too little each grant leaves faucet FLOP idle. The loop spends once per grant, up to 40% of the balance: at least 2 FLOP and at most 10 FLOP (the daily faucet amount). It never lets the balance drop below 3 FLOP, and stops for 24 hours after 2 failed spends. (The cap was a fixed 1 FLOP until 12 Dec 2026 and a fixed 2 FLOP until 13 Dec 2026.)

## Requirements

- Node.js 22 or newer
- A terminal you control (the wallet password is typed by you, never stored)

```bash
git clone https://github.com/sgktas/flop-testnet-agent.git
cd flop-testnet-agent
npm install
```

Sessions use the pinned FLOP SDK 0.16.1. Run `node --test oturum.test.mjs` offline. Both normal and single attempts verify signed readiness and calibration, then estimate the actual offer call again immediately before submission. Fees can still change before inclusion.

## Usage

| Step | Command | Notes |
|---|---|---|
| 1. Check network and faucet | `node flop.mjs durum` | Read-only. Verifies the Testnet genesis hash. |
| 2. Create wallet | `node flop.mjs olustur` | Asks for a new password (10+ chars). Writes an encrypted keystore to `~/.flop-testnet-agent/`. Back it up. |
| 3. First claim | `node flop.mjs talep` | Pays 1 FLOP. Retries the **same** signed request while the faucet is busy. Keep the window open. |
| 4. Dry run | `node otomatik.mjs deneme` | Read-only: fee, balance, what the loop would do. |
| 5. Start the loop | `node otomatik.mjs` | Asks the password once and runs in the background. |
| Status | `node otomatik.mjs durum` | Running or not, last log lines. |
| Stop | `node otomatik.mjs durdur` | Stops within a minute. |
| Queue a refund (loop running) | `node otomatik.mjs iade 0x<channel-id>` | The running loop refunds it once the channel expires. No password needed. |
| Reset the daily failure counter | `node otomatik.mjs sifirla` | Applied by the running loop on its next round. |
| Refund a stuck channel (loop stopped) | `node kanal-iade.mjs 0x<channel-id>` | Only an expired `Open` channel you own; asks for confirmation. |

What the loop does, every minute:

1. The SDK derives the channel ID before submission. The agent saves it locally, waits for finalized settlement or refund, and holds new spends while the outcome is unknown. A forced claim alone does not count.
2. If nothing was spent since the last grant, it spends **once**: 0.6 FLOP up to 40% of the balance (2–10 FLOP cap), only when the open fee is ≤ 0.6 FLOP three readings in a row and the miner answers. With a small balance (under 4 FLOP, for example right after the 1 FLOP first claim) it makes one 0.6 FLOP "starter" spend when the fee is ≤ 0.02, at most 3 times in total. The starter spend is only for a new wallet: once the first normal spend settles, the loop writes `rutin: true` to `otomatik-durum.json` and never makes a starter spend again, even if the balance later drops. A normal spend that would leave less than 3 FLOP is skipped, not shrunk. A stuck-channel refund waits while its fee is above 0.6 FLOP (the open-fee limit).
3. 24 hours after the last grant, it claims the next refill.

## Configuration

Environment variables (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `FLOP_WALLET_DIR` | `~/.flop-testnet-agent` | Where the encrypted keystore and last claim live. Keep it outside the repo. |
| `FLOP_MINER` | Outcrop m26 address | Miner account to pay. |
| `FLOP_ENDPOINT` | `https://m26.flop.outcrop.vc` | That miner's endpoint (also used as the signed-offer index). |
| `FLOP_MODEL` | `qwen/qwen3-14b` | Model to request. |

Before each spend the loop reads the live Outcrop miner list (`FLOP_MINER_LIST`, default `https://m1.flop.outcrop.vc/api/miners`) and picks a ready miner whose offer fits the current spend amount and that has free slots, because capacity changes minute by minute (a full miner rejects the channel with `MinerCapacityFullyReserved` and the open fee is lost). Offers are read from the fleet's signed-offer index (`indexerUrl` in that list, or `FLOP_INDEXER_URL`), not from the miner endpoint. Setting `FLOP_MINER` turns selection off. Please spread the load: pick a miner from <https://m1.flop.outcrop.vc/api/miners> or the online-miner view on <https://testnet.flopscan.io>. Spend limits are constants at the top of `otomatik.mjs` (`MIN_HARCAMA`, `MAX_HARCAMA`, `HARCAMA_ORANI`, `TAVAN_UST`, `ELDE_TUT`, `MAX_ACILIS_UCRETI`). If the list stops publishing `realSuccessRate6h`, the filter lets the miner through; the miner is still asked to answer before any FLOP is sent.

## What is verified

On FLOP Testnet, 24 Nov – 15 Dec 2026, with one wallet:

- wallet creation, first claim (1 FLOP) and a refill claim (10 FLOP) through `flop.mjs`;
- a 0.5 FLOP spend through `session run --via offer` on CLI 0.11.1 that settled and issued 0.5 Agent vouchers.

Results for the author's single wallet, 30 Nov – 15 Dec 2026: 11 finalized spends, **59.9 Agent vouchers** on chain (read from `assets.account` for the Agent voucher instrument `0x9eeb574d…76ee` on 15 Dec 2026). Vouchers matched the settled spend amounts 1:1. This is one wallet's history, not an expected result for yours.

`kanal-iade.mjs` and the automatic refund path follow the chain's `timeout` / `expireForceOpen` calls but were not exercised end to end in this release.

For the current spending policy, check the constants and decision logic in [otomatik.mjs](otomatik.mjs). Treat them as a careful default, not a guarantee. Check the faucet's `/limits` and the official guide before trusting any number in this file.

## Security

- The password is typed in your terminal and kept only in the background process's memory. It is never written to disk or logs.
- Never share your keystore file, seed phrase or password. The faucet never asks for a seed, a deposit or a payment. Nobody needs more than your public address to send you test FLOP.
- `.gitignore` excludes keystores, state and logs. Do not commit them.

## License

MIT
