# Meteora DLMM position manager

A Windows dashboard for managing up to three existing Meteora DLMM positions on Solana. Each position has its own strategy and bin count. Two positions can share a pool.

**Here to review the code?** Open the [review guide](REVIEW.md), [wallet code](src/wallet.mjs), [strategy engine](src/engine.mjs) or [transaction checks](src/transactions.mjs) in GitHub. Reading the source requires no installation, signing key or wallet connection.

> **Review before live use.** This code can sign real mainnet transactions. The release dependency scan reported 6 high and 7 moderate findings, including inherited dependencies. See [dependency review](REVIEW.md#dependency-review). The tests use fixtures. This distribution has no independent security audit or live execution certification.

## What the three modes do

| Mode | Trigger | Action |
| --- | --- | --- |
| Active-bin, initially on | Price exits the funded range | Move one opposite endpoint to the next bin, then refresh. Keep the other bins' shares intact. |
| Edge-range | Price enters either outer 20% or passes the range | Rebuild the full width around the expected post-conversion price with similar economic value in each bin. |
| Adjacent, both switches off | Liquidity needs repositioning and the active bin is unfunded | Place Spot liquidity on the compatible sides beside the active bin without an explicit swap. |

Active-bin and Edge-range may convert assets in the pool. Only one mode applies to each position. The initial Active-bin width is 2. Match it to the actual consecutive funded bins. A mismatch makes Active-bin wait. Edge-range starts at 5 bins and can resize the whole position.

The standalone setup selects existing positions only, disables automatic fee and reward collection, and sets a 0.05 **native SOL** reserve. The wallet still pays transaction and account costs. The 10 basis point swap tolerance applies to quoted net output. It does not cap price impact, transfer taxes, trading losses or total costs. These settings are software checks. Whoever controls the signing key controls the account.

## Try the dashboard with a public address

1. Review the exact commit you intend to use. For an AI-assisted review, see [the read-only prompt](REVIEW.md#prompt-for-a-code-reviewer).
2. Use a Windows PC with Git, PowerShell and Node.js 22.12 or newer. The release was tested with Node.js 22.22.3. Open PowerShell in a folder where you keep projects.
3. To make a local copy after reviewing the source, run the following commands.

```powershell
git clone https://github.com/danielblushteinjr-dotcom/meteora-dlmm-bot.git
Set-Location .\meteora-dlmm-bot
git rev-parse HEAD
```

Compare the printed commit with the reviewed one. If they differ, check out the reviewed commit before continuing. Keep the project separate from any existing bot.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd audit --omit=dev
npm.cmd test
```

Review any reported advisories. If you see unexpected changes or failures, stop and investigate. Use only a Solana **public receiving address** for setup.

```powershell
npm.cmd run setup
npm.cmd start
```

4. Open [the local dashboard](http://127.0.0.1:8787). Keep that terminal open. Opening the dashboard does not start a new trading worker.
5. Click **Refresh positions**. Inspect the owner, pool, position address, assets and liquidity. A receiving address is sufficient for this step. The RPC provider can see the addresses it is asked to query.
6. Select up to three funded positions. Click **Save selected positions** and review each tab. If you have no open positions, the dashboard can stay empty. The standalone setup does not create one for you.
7. After saving at least one position, open a second PowerShell window in the project folder and run `npm.cmd run check`. This reads the saved configuration offline. It cannot confirm on-chain balances or trading success.

## Local settings and RPC

The installation keeps private settings under `%LOCALAPPDATA%\MeteoraDLMM-Standalone` outside the checkout. Separate checkouts under one Windows user share this profile. Running setup again preserves an existing profile. Never publish this folder, its logs or its contents.

The RPC is the connection used to read Solana accounts and send signed transactions. Setup uses the public Solana mainnet endpoint, which may limit requests. See [Solana RPC guidance](https://solana.com/docs/rpc). For a private provider, stop the worker, close the dashboard, and set `RPC_HTTP_URL` and optionally `RPC_WS_URL` in the local profile's `bot.env`. Use your own HTTPS and WSS endpoints. Keep credentials out of chat and version control. Restart the dashboard after editing.

## Optional signing and shutdown

**A signing key gives the software full control of that wallet.** Use a separate, low-balance account on a trusted Windows machine. Resolve the risks described in the [review guide](REVIEW.md) before considering live use. Never send any private key, recovery phrase or RPC credential to a person, AI assistant or GitHub.

- The optional command `npm.cmd run wallet:connect` opens a hidden PowerShell prompt. Run it yourself in a private terminal. Verify the displayed public address first. It accepts the matching account's Base58 64-byte private key only. It stores an encrypted wallet for your Windows user. Never type a key as part of a command.
- The dashboard's **Start Bot** button requests real automated management after a signing wallet is connected. Review all selected positions and settings first. Supervise the first transactions and independently check the on-chain receipts.
- Use **Stop Bot** and confirm the worker has stopped. The LP positions remain open. If the dashboard is unavailable, `npm.cmd run stop` requests a graceful stop from a worker holding the journal lock. Reopen the dashboard and verify status, especially during startup or pending confirmation.
- A browser tab or terminal closing can leave a detached worker running. Stop the worker before closing the dashboard terminal with Ctrl+C. Keep one management host per wallet. This distribution does not install a boot task or provision a VPS.

## Where to look next

- [Review guide and AI prompt](REVIEW.md)
- [Application source](src/) and [dashboard](public/)
- [Local setup and wallet prompt](scripts/)
- [Test suite and fixtures](test/)
- [Dependency lockfile](package-lock.json)
