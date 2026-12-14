# Contributing to FLOP Testnet Agent

You can check the session logic with Node.js 22 or newer, without installing the SDK or creating a wallet.

```sh
node --test oturum.test.mjs
```

| When changing | Include a test for |
| --- | --- |
| Miner selection | A valid offer and one outside the budget or allowed domain |
| Channel opening | An unexpected method or amount |
| Settlement or refund | An event referring to a different channel |

Use synthetic identifiers. Keep tests offline and repeatable. The offline suite does not establish live network availability.

## Reporting a problem

Include the Node.js version, operating system, command name, expected result and observed result. Replace identifiers with placeholders. Never upload a keystore, password, seed phrase, runtime state, wallet address or raw log.

For a change, describe the behavior before and after, list the tests run, and call out any impact on spending or retries. Keep spending policy changes separate from refactoring.
