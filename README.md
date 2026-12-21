# Token Check — before you swap

**Paste a Solana token address, get a plain-language safety report before you buy.**

Most people who lose money on Solana tokens lose it in the first minute: they buy first and check later — if they ever check at all. Token Check flips that order. It reads the token's market data and its on-chain mint configuration, then explains six concrete risks in everyday language, each with a simple **Looks OK / Caution / Red flag** readout and one overall verdict line. No jargon, no ten-tab dashboard.

Built for the **CoinGecko "Long Tail" hackathon — Consumer Apps track** (Superteam Earn), December 2026. This is a brand-new project, built from scratch during the hackathon window (from 1 Dec 2026).

**Live demo:** https://token-check-olive.vercel.app — paste a Solana token address and get a report in seconds. Reports are shareable via `?address=<mint>` deep links, with copy-link / copy-summary buttons and recent-check shortcuts. You can also paste a Solscan / Jupiter / GeckoTerminal link instead of a bare mint address — the address is extracted automatically — and each report links onward to Solscan, GeckoTerminal pools and a pre-filled Jupiter swap.

## What it checks

| Check | Question it answers | Source |
|---|---|---|
| Liquidity | "If I buy, can I actually sell again?" — reserve in the main pool | CoinGecko onchain pools |
| Pool age | "Was this market created five minutes ago?" — main pool creation date | CoinGecko onchain pools |
| Mint authority | "Can someone print more tokens and dilute me?" | Solana RPC (`getAccountInfo`) |
| Freeze authority | "Can the issuer freeze my wallet so I can't sell?" | Solana RPC (`getAccountInfo`) |
| Holder concentration | "Do the top 10 wallets hold most of the supply?" | Solana RPC (`getTokenLargestAccounts`) |
| Sell pressure | "Are holders rushing for the exit right now?" — buys vs sells, last 24h | CoinGecko onchain pool transactions |

## How CoinGecko API is used

CoinGecko's **onchain API** is the market-data core of the product (network id: `solana`):

- `GET /onchain/networks/solana/tokens/{address}` — token identity, price, 24h change, market cap, FDV, 24h volume.
- `GET /onchain/networks/solana/tokens/{address}/pools` — the token's trading pools: reserve (liquidity), pool creation time, 24h volume, and 24h transaction counts (buys / sells / buyers / sellers) used for the sell-pressure check.
- `GET /onchain/networks/solana/tokens/{address}/info` — token security/holder info: holder count and the top-10 holder distribution, used as the holder-concentration source whenever the live RPC lookup is rate-limited.

One data-quality note: pools are ranked by 24h **volume**, not by reported reserve, because for concentrated-liquidity pools where the token is the quote asset, the reserve figure can be wildly inflated; the liquidity check additionally refuses to grade any pool whose reported reserve exceeds twice the token's market cap. Pool **roles** matter too: each pool's `base_token`/`quote_token` relationship is read, pools where the token is the base asset rank first (that is the token's own market), and buy/sell counts from quote-asset pools are inverted before grading sell pressure — in a MONERO/USDC pool, a recorded "buy" is buying MONERO, i.e. selling USDC. If a token only appears as the pricing asset in other tokens' pools (the USDC case), pool age is reported as unverified rather than grading the token by some other market's birthday.

Key handling:

- Set `COINGECKO_API_KEY` (see `.env.example`). A free **Demo** key works (`x-cg-demo-api-key` on `api.coingecko.com`); the hackathon **Analyst** key is sent as a Pro key (`x-cg-pro-api-key` on `pro-api.coingecko.com`) with `COINGECKO_API_TIER=pro`.
- Keys are read from the environment on the server and are never sent to the browser or committed to the repo. A visitor can also paste their own key into the in-page settings field; it is stored only in their browser's localStorage and forwarded per-request.
- With **no key configured**, the server falls back to CoinGecko's free public onchain API (GeckoTerminal, same data family) so the app still runs end-to-end — with lower rate limits, and the UI labels the data source accordingly.

Market data is attributed to CoinGecko wherever it is shown, per the CoinGecko attribution guide.

## How Solana is used

The safety-critical checks read the token **directly from the Solana blockchain** via public JSON-RPC (`SOLANA_RPC_URL`, default `https://api.mainnet-beta.solana.com`) — no intermediary API:

- `getAccountInfo` (jsonParsed) on the mint account → `mintAuthority`, `freezeAuthority`, `supply`, `decimals`. These two authorities decide whether supply can be inflated and whether holders can be frozen — the two classic Solana rug-pull levers.
- `getTokenLargestAccounts` on the mint → the largest token accounts, used to compute the top-1 and top-10 share of total supply (holder concentration), with an on-page caveat that the largest accounts can include exchange and pool wallets.
- The mint account's parsed type is verified before grading: pasting a token account (one wallet's holding) instead of the mint returns a clear error naming the actual mint, instead of a misleadingly clean report. For **Token-2022** mints, risky extensions (permanent delegate, non-transferable, transfer hook, transfer fee, frozen-by-default, pausable) are surfaced in plain language alongside the six checks.

Solana is not a badge here: two of the six checks — including the two most dangerous ones — exist only because the app reads Solana state itself.

One more identity guard sits alongside the six checks: anyone can create a token and give it a famous name, symbol and logo, and a copycat can pass every mechanical check while being worthless. If a token calls itself USDC, USDT, SOL, BONK, JUP or PYUSD but its mint is not that asset's official mint (lookalike-letter symbols like a Cyrillic "С" included), the report leads with a red impersonation warning naming the real mint, and the verdict can never read as safe. A token that *is* the official mint gets a green "official mint" confirmation instead.

## Run it

Requirements: Node.js 18+ (no dependencies to install).

```bash
git clone <this repo>
cd token-check
cp .env.example .env        # optional: add your CoinGecko API key
node server.js              # or: npm start
```

Open http://localhost:8787 and paste a token address, or try the built-in examples (USDC, Wrapped SOL).

API only:

```bash
curl "http://localhost:8787/api/check?address=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
```

Deployment: any host that runs a small Node process (Render, Railway, Fly.io, a VPS) works — it's a single file server with zero npm dependencies. Set the env vars there the same way. The live deployment runs on Vercel (serverless entry in `api/check.js`): https://token-check-olive.vercel.app.

## Project layout

```
token-check/
├── server.js          # zero-dependency Node server + /api/check report builder
├── api/
│   └── check.js       # Vercel serverless entry (reuses the server.js handler)
├── public/
│   └── index.html     # single-page UI (inline CSS/JS)
├── docs/
│   └── screenshots/   # live report screenshots (see below)
├── render.yaml        # Render free-tier deploy config
├── .env.example       # config template — no real keys
├── package.json
└── README.md
```

## Screenshots

![Homepage](https://token-check-olive.vercel.app/screenshots/homepage.jpg)

Live reports from the deployed site (https://token-check-olive.vercel.app), run 2026-12-09 (full report screenshots are shown in the demo video):

![USDC report](https://token-check-olive.vercel.app/screenshots/usdc-report.jpg)

**USDC** — liquidity and pool age look fine; mint and freeze authorities are still active (normal for a regulated stablecoin); top 10 holders own about 45.5%; 45% of recent trades were sells. Overall: caution.

Try it live: paste the USDC mint address `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` at [token-check-olive.vercel.app](https://token-check-olive.vercel.app).

![Wrapped SOL report](https://token-check-olive.vercel.app/screenshots/sol-report.jpg)

**Wrapped SOL** — mint and freeze authorities are switched off; top 10 holders own about 59.2%; 52% of recent trades were sells. Overall: caution.

Try it live: paste the Wrapped SOL mint address `So11111111111111111111111111111111111111112` at [token-check-olive.vercel.app](https://token-check-olive.vercel.app).

## Disclaimer

Token Check is an information tool, not financial advice. A clean report means none of *these six* checks found a problem — it cannot detect every scam (for example, a honeypot-style transfer restriction in a custom token program, or a team about to abandon a project). Always do your own research.

## License

MIT
