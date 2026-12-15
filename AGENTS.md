# AGENTS.md: instructions for an AI agent operating this repo

You are helping a human run **one** FLOP Testnet agent wallet with these scripts. Follow these rules exactly.

## Hard rules

1. **The human types the password.** Never ask for it in chat, never put it in a file, env file, command line or log. Commands that need it (`flop.mjs olustur`, `flop.mjs talep`, `otomatik.mjs`, `kanal-iade.mjs`) must be run by the human in their own terminal. You may run the read-only commands yourself.
2. **Never read or print** the keystore (`cuzdan-sifreli.json`), any seed phrase or `identity.json`. You only need the public address; the scripts print it.
3. **One wallet per person.** Do not create extra wallets, and do not move FLOP between wallets, to get more faucet grants.
4. **Do not raise spend limits** in `otomatik.mjs` (`MAX_HARCAMA`, `HARCAMA_ORANI`, `TAVAN_UST`, `ELDE_TUT`, `MAX_ACILIS_UCRETI`; check the current values in the script) unless the human explicitly asks and understands that failed spends burn fees.
5. **Never retry a refusal in a tight loop.** The scripts already follow the faucet's retry rules.
6. Before relying on any number, read the live sources: `GET https://faucet.flop.network/limits`, `GET https://faucet.flop.network/chain`, and the official guide `https://flop.network/llms.txt`. If the faucet's genesis hash is not `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` or `faucet.agent.claimPath` is not `/v1/testnet/agent-claims`, stop and tell the human.

## Setup procedure

1. Check Node.js: `node --version` must be 22 or newer.
2. `npm install` in the repo root.
3. Run `node flop.mjs durum` (read-only). Expect `ağ: testnet (doğrulandı) | faucet: open`.
4. Ask the human to run `node flop.mjs olustur` in their terminal and choose a password. Tell them to back up `~/.flop-testnet-agent/cuzdan-sifreli.json` and store the password separately.
5. Ask the human to run `node flop.mjs talep`. It may print `HTTP 503` / `faucet_busy` / `queue: busy` many times: that means the request was not forwarded and nothing was paid. The script repeats the same signed request every 60 s. Success looks like `success: true, amount: 1` (first claim) or `amount: 10` (refill).
6. Run `node otomatik.mjs deneme` (read-only) and report fee, balance and decision.
7. Ask the human to start the loop: `node otomatik.mjs`. Afterwards use `node otomatik.mjs durum` to monitor and `node otomatik.mjs durdur` to stop.

## Reading the output (messages are Turkish)

| Message | Meaning |
|---|---|
| `Bekleniyor: ücret yüksek ya da bakiye az` | Waiting: open fee too high or balance too low. Normal. |
| `Harcama gönderiliyor: X FLOP` | Sending an inference payment of X FLOP. |
| `HARCAMA BAŞARILI` | Spend settled; `settle` is the transaction hash. |
| `Gönderilemedi, para gitmedi` | Nothing was submitted; no fee burned; retried in 5 min. |
| `Harcama başarısız` | Spend failed after submission; the channel is tracked and refunded after expiry. |
| `Madenci yanıt vermiyor` | Miner offline; nothing sent. Consider another miner (see README, Configuration). |
| `Faucet önce harcama istiyor` | Faucet wants a qualifying spend first (`agent_spend_missing`). |
| `Faucet meşgul/beklemede` | Faucet busy; will retry. |
| `FAUCET: 10 FLOP geldi` | Refill received. |
| `KURTARMA DENEMESİ n/3` | Starter spend with a small balance (max 3 in total, new wallets only). |
| `Rutine geçildi` | First normal spend settled; starter spends are now permanently off for this wallet. |

Faucet refusal codes and what to do are documented in the official guide (`faucet_busy`, `daily_cap`, `agent_daily_cap`, `transfer_failed`, `agent_spend_missing`).

## Files

- `flop.mjs`: wallet creation, faucet status and claims.
- `otomatik.mjs`: background loop (capped spend, then refill claim 24 h after the last grant).
- `kanal-iade.mjs`: manual refund of an expired `Open` channel.
- Runtime files (`otomatik-durum.json`, `otomatik.log`, `oturum-*.log`) are git-ignored. Do not commit them.

## If something looks wrong

Stop the loop (`node otomatik.mjs durdur`), collect the last lines of `otomatik.log` (no secrets are logged, but the wallet address is), and report the exact error to the human. For faucet or chain bugs the official channel is <https://github.com/flop-labs/network/issues> (public miner/agent address, UTC time, exact error).
