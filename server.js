'use strict';
/*
 * Token Check — pre-swap risk report for Solana tokens.
 * Zero-dependency Node server: serves the static page and a /api/check endpoint.
 *
 * Market data: CoinGecko API (onchain endpoints) when COINGECKO_API_KEY is set.
 * Without a key it falls back to the public GeckoTerminal API (CoinGecko's free
 * onchain API, same data family) so the app still runs before a key is claimed.
 * Mint authority / freeze authority / holder concentration come straight from
 * the Solana blockchain via JSON-RPC.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

// Minimal .env loader (keeps the zero-dependency promise): fills in vars
// that are not already set in the environment, so `cp .env.example .env`
// followed by `node server.js` really does pick up the CoinGecko key.
// Without this, server.js only read process.env and silently fell back
// to the public GeckoTerminal API even with a filled-in .env.
(function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq).trim();
      if (process.env[key] !== undefined) continue;
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  } catch (_) { /* a broken .env must never stop the server from starting */ }
})();

const PORT = process.env.PORT || 8787;
const ENV_KEY = process.env.COINGECKO_API_KEY || '';
const ENV_TIER = (process.env.COINGECKO_API_TIER || 'demo').toLowerCase(); // 'demo' | 'pro'
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const PUBLIC_DIR = path.join(__dirname, 'public');

/* ---------------- helpers ---------------- */

async function fetchJSON(url, headers = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* keep null */ }
    if (!res.ok) {
      const msg = (json && (json.status?.error_message || json.error || json.message)) || `HTTP ${res.status}`;
      const err = new Error(String(msg));
      err.httpStatus = res.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(t);
  }
}

async function rpc(method, params) {
  // The public RPC rate-limits some methods (HTTP 429 inside the JSON-RPC
  // error), so retry a few times with backoff before giving up.
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 600 * attempt));
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: ctrl.signal,
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error.message || 'RPC error');
      return data.result;
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr || new Error('RPC failed');
}

const num = (v) => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && isFinite(n) ? n : null;
};

function fmtUSD(n) {
  if (n == null) return 'unknown';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + n.toFixed(2);
}

function fmtPct(n, digits = 1) {
  if (n == null) return 'unknown';
  return n.toFixed(digits) + '%';
}

function daysSince(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  return ms / 86400000;
}

/* ---------------- market data (CoinGecko / GeckoTerminal) ---------------- */

function marketConfig(reqKey, reqTier) {
  const key = reqKey || ENV_KEY;
  const tier = (reqTier || ENV_TIER) === 'pro' ? 'pro' : 'demo';
  if (key) {
    return {
      provider: 'coingecko',
      base: tier === 'pro' ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3',
      prefix: '/onchain',
      headers: tier === 'pro' ? { 'x-cg-pro-api-key': key } : { 'x-cg-demo-api-key': key },
      keyUsed: true,
    };
  }
  return {
    provider: 'geckoterminal',
    base: 'https://api.geckoterminal.com/api/v2',
    prefix: '',
    headers: {},
    keyUsed: false,
  };
}

async function fetchTokenWithRetry(url, headers) {
  // CoinGecko's onchain endpoint intermittently 404s a valid token
  // (observed 2026-12-08: SOL, JUP and USDT each failed once, then
  // succeeded on retry), so retry a few times with backoff before giving
  // up — same pattern as rpc() below. Without this, a judge clicking an
  // example token can hit "not found" on a token that exists.
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 700 * attempt));
    try {
      return await fetchJSON(url, headers);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function poolRole(relationships, address) {
  const baseId = relationships?.base_token?.data?.id || '';
  const quoteId = relationships?.quote_token?.data?.id || '';
  if (baseId === `solana_${address}` || baseId.endsWith(`_${address}`)) return 'base';
  if (quoteId === `solana_${address}` || quoteId.endsWith(`_${address}`)) return 'quote';
  return null;
}

function comparePools(x, y) {
  const rank = (p) => (p.role === 'base' ? 0 : p.role === 'quote' ? 2 : 1);
  return rank(x) - rank(y)
    || (y.volumeH24Usd || 0) - (x.volumeH24Usd || 0)
    || (y.reserveUsd || 0) - (x.reserveUsd || 0);
}

// Buy/sell counts from the token's point of view. In a pool where the
// token is the quote asset, a recorded "buy" buys the other token and
// therefore sells this one — swap the counts so sell pressure always
// means people selling the token being checked.
function tokenTradeCounts(pool) {
  if (pool.buysH24 == null || pool.sellsH24 == null) return null;
  return pool.role === 'quote'
    ? { buys: pool.sellsH24, sells: pool.buysH24 }
    : { buys: pool.buysH24, sells: pool.sellsH24 };
}

async function getMarketData(cfg, address) {
  const tokenUrl = `${cfg.base}${cfg.prefix}/networks/solana/tokens/${address}`;
  const poolsUrl = `${tokenUrl}/pools?page=1`;
  const [tokenRes, poolsRes, infoRes] = await Promise.all([
    fetchTokenWithRetry(tokenUrl, cfg.headers),
    fetchJSON(poolsUrl, cfg.headers).catch(() => null),
    fetchJSON(`${tokenUrl}/info`, cfg.headers).catch(() => null),
  ]);
  const infoAttrs = infoRes?.data?.attributes || null;
  const holderInfo = infoAttrs?.holders
    ? {
        count: infoAttrs.holders.count ?? null,
        top10Pct: num(infoAttrs.holders.distribution_percentage?.top_10),
        updatedAt: infoAttrs.holders.last_updated || null,
      }
    : null;
  const t = tokenRes?.data?.attributes || {};
  const parsePools = (res) => (res?.data || []).map((p) => {
    const a = p.attributes || {};
    return {
      address: a.address,
      name: a.name || 'Pool',
      dex: p.relationships?.dex?.data?.id || null,
      // Which side of the pool is this token? Relationship ids look like
      // "solana_<mint>". This matters twice over: a pool where the token is
      // merely the quote asset (e.g. a brand-new MONERO/USDC pool) says
      // nothing about the token's own market age, and its buy/sell counts
      // are inverted relative to the token (buying MONERO = selling USDC).
      role: poolRole(p.relationships, address),
      reserveUsd: num(a.reserve_in_usd),
      volumeH24Usd: num(a.volume_usd?.h24),
      createdAt: a.pool_created_at || null,
      buysH24: a.transactions?.h24?.buys ?? null,
      sellsH24: a.transactions?.h24?.sells ?? null,
      buyersH24: a.transactions?.h24?.buyers ?? null,
      sellersH24: a.transactions?.h24?.sellers ?? null,
      changeH24: num(a.price_change_percentage?.h24),
    };
  });
  const pools = parsePools(poolsRes);
  // Quote-heavy assets (USDC, USDT) can fill the whole first page with
  // pools that merely price in them, leaving no base-asset pool to grade
  // pool age on. Only then, look at up to two more pages for one —
  // ordinary tokens never pay for the extra calls.
  for (let page = 2; page <= 3 && pools.length >= 20 && !pools.some((p) => p.role === 'base'); page++) {
    const more = parsePools(await fetchJSON(`${tokenUrl}/pools?page=${page}`, cfg.headers).catch(() => null));
    if (!more.length) break;
    const seen = new Set(pools.map((p) => p.address));
    for (const p of more) if (!seen.has(p.address)) pools.push(p);
  }
  // Rank pools where this token is the base asset first (that is the
  // token's own market), then by 24h volume, not reserve: for
  // concentrated-liquidity pools where this token is the quote asset, the
  // reported reserve_in_usd can be wildly inflated, while volume reliably
  // identifies the main trading pool. Without the base-first rule, a
  // one-day-old pool that merely prices in USDC becomes USDC's "main
  // pool" and its age/sell counts grade USDC as a brand-new rug risk.
  pools.sort(comparePools);

  return {
    name: t.name || null,
    symbol: t.symbol || null,
    imageUrl: t.image_url || null,
    priceUsd: num(t.price_usd),
    changeH24: num(t.price_change_percentage?.h24) ?? (pools[0] ? pools[0].changeH24 : null),
    marketCapUsd: num(t.market_cap_usd),
    fdvUsd: num(t.fdv_usd),
    volumeH24Usd: num(t.volume_usd?.h24),
    pools,
    holderInfo,
  };
}

/* ---------------- checks ---------------- */

function checkLiquidity(market) {
  const top = market.pools[0]; // pools are ranked by 24h volume: this is the main market
  if (!top) {
    return {
      id: 'liquidity', label: 'Liquidity (can you sell?)', status: 'danger',
      headline: 'No trading pool found',
      detail: 'We could not find an active trading pool for this token. If there is no pool, there is effectively no market — you may not be able to sell at any price.',
      facts: {},
    };
  }
  // Sanity guard: some concentrated-liquidity pools report a reserve larger
  // than the token's entire market value. Never grade on a broken number.
  if (!top.reserveUsd || (market.marketCapUsd && top.reserveUsd > market.marketCapUsd * 2)) {
    return {
      id: 'liquidity', label: 'Liquidity (can you sell?)', status: 'unknown',
      headline: 'Liquidity figure looks unreliable for the main pool',
      detail: `The main pool (${top.name}) is actively traded (${fmtUSD(top.volumeH24Usd)} in the last 24h), but the data source reports a reserve figure that is inconsistent with the token's overall market value, so we won't grade this check on a number we can't trust.`,
      facts: { topPoolName: top.name, topPoolVolumeH24Usd: top.volumeH24Usd },
    };
  }
  const status = top.reserveUsd >= 200000 ? 'good' : top.reserveUsd >= 25000 ? 'caution' : 'danger';
  return {
    id: 'liquidity', label: 'Liquidity (can you sell?)', status,
    headline: `Main pool holds about ${fmtUSD(top.reserveUsd)}`,
    detail:
      status === 'good'
        ? 'A deep main pool means normal-sized buys and sells should go through without moving the price violently.'
        : status === 'caution'
          ? 'The main pool is on the thin side. A larger sell can move the price a lot, and getting out quickly may cost you.'
          : 'The main pool is very shallow. Even small sells can crash the price, and if the pool is pulled you cannot sell at all.',
    facts: { topPoolReserveUsd: top.reserveUsd, topPoolVolumeH24Usd: top.volumeH24Usd, topPoolName: top.name },
  };
}

function checkPoolAge(market) {
  const top = market.pools[0];
  // No pool where this token is the base asset was found — it only shows
  // up as the quote (pricing) asset in other tokens' pools. Those pools'
  // ages date the other tokens' markets, not this one: a one-day-old
  // MONERO/USDC pool must not grade USDC as a brand-new token. Say so
  // instead of grading on the wrong pool.
  if (top && top.role === 'quote') {
    return {
      id: 'pool-age', label: 'Pool age', status: 'unknown',
      headline: 'Only found as the pricing asset in other tokens\' pools',
      detail: 'Every active pool we found uses this token as the quote (pricing) asset — like USDC pricing other tokens — rather than trading it as the base asset. Those pools\' ages say nothing about how long this token itself has traded, so we won\'t grade this check on them. Being used to price other tokens is itself a sign of an established asset, but verify the mint address above is the real one.',
      facts: { mainPoolName: top.name, mainPoolRole: 'quote', permanent: true },
    };
  }
  const days = top ? daysSince(top.createdAt) : null;
  if (days == null) {
    return {
      id: 'pool-age', label: 'Pool age', status: 'unknown',
      headline: 'Could not verify the main pool\'s age',
      detail: 'The market data did not include a creation date for the main pool, so treat this check as unverified.',
      facts: {},
    };
  }
  const status = days >= 90 ? 'good' : days >= 14 ? 'caution' : 'danger';
  const d = Math.floor(days);
  const ageText = days >= 365 ? `${(days / 365).toFixed(1)} years` : days >= 1 ? `${d} day${d === 1 ? '' : 's'}` : `${Math.max(1, Math.floor(days * 24))} hours`;
  return {
    id: 'pool-age', label: 'Pool age', status,
    headline: `Main pool is about ${ageText} old`,
    detail:
      status === 'good'
        ? 'This pool has survived a while. Brand-new pools are where most rug pulls happen; age is not a guarantee, but it removes one common risk.'
        : status === 'caution'
          ? 'This pool is fairly new. New pools are not automatically scams, but they have no track record — size any buy accordingly.'
          : 'This pool was created very recently. The overwhelming majority of tokens that disappear do so in their first days. Be extremely careful.',
    facts: { poolCreatedAt: top.createdAt, poolAgeDays: Math.round(days * 10) / 10 },
  };
}

function checkMintAuthority(mintInfo, market) {
  if (!mintInfo) {
    return {
      id: 'mint-authority', label: 'Can more tokens be printed?', status: 'unknown',
      headline: 'Could not read the mint from the blockchain',
      detail: 'The Solana RPC lookup failed, so we cannot confirm who controls this token\'s supply.',
      facts: {},
    };
  }
  if (!mintInfo.mintAuthority) {
    return {
      id: 'mint-authority', label: 'Can more tokens be printed?', status: 'good',
      headline: 'No — the mint authority is switched off',
      detail: 'Nobody can create more of this token. The supply you see is the supply there will ever be (apart from burns).',
      facts: { mintAuthority: null },
    };
  }
  // An active mint authority on a large, established issuer (e.g. a major
  // stablecoin) is normal operations; on a small unknown token it is one of
  // the classic rug-pull levers. Grade accordingly.
  const established = market && market.marketCapUsd && market.marketCapUsd >= 100000000;
  return {
    id: 'mint-authority', label: 'Can more tokens be printed?', status: established ? 'caution' : 'danger',
    headline: 'Yes — the issuer can still mint new tokens',
    detail: established
      ? `The mint authority (${mintInfo.mintAuthority}) is still active. For a large, established issuer this is usually how supply grows against deposits — but it still means you are trusting the issuer not to abuse it.`
      : `The mint authority (${mintInfo.mintAuthority}) is still active. Whoever controls it can print new tokens at any time and dilute every holder, or flood the market and crash the price. On a small, unknown token this is a serious red flag.`,
    facts: { mintAuthority: mintInfo.mintAuthority },
  };
}

function checkFreezeAuthority(mintInfo) {
  if (!mintInfo) {
    return {
      id: 'freeze-authority', label: 'Can your wallet be frozen?', status: 'unknown',
      headline: 'Could not read the mint from the blockchain',
      detail: 'The Solana RPC lookup failed, so we cannot confirm whether a freeze authority exists.',
      facts: {},
    };
  }
  if (!mintInfo.freezeAuthority) {
    return {
      id: 'freeze-authority', label: 'Can your wallet be frozen?', status: 'good',
      headline: 'No — there is no freeze authority',
      detail: 'Nobody has the power to freeze your tokens in your wallet. What you hold stays under your control.',
      facts: { freezeAuthority: null },
    };
  }
  return {
    id: 'freeze-authority', label: 'Can your wallet be frozen?', status: 'caution',
    headline: 'Yes — a freeze authority is still active',
    detail: `The issuer (${mintInfo.freezeAuthority}) can freeze token accounts, which would stop you selling or moving this token. Regulated stablecoins like USDC keep this power on purpose; for an unknown token it is a real risk.`,
    facts: { freezeAuthority: mintInfo.freezeAuthority },
  };
}

function checkConcentration(largest, supplyUi, holderInfo) {
  if (!largest || !supplyUi) {
    // Fallback: CoinGecko's holder index (top-10 share) when the live RPC
    // lookup is unavailable (the public RPC rate-limits it aggressively).
    if (holderInfo && holderInfo.top10Pct != null) {
      const top10 = holderInfo.top10Pct;
      const status = top10 < 35 ? 'good' : top10 <= 65 ? 'caution' : 'danger';
      return {
        id: 'holders', label: 'Who holds the supply?', status,
        headline: `Top 10 holders own about ${fmtPct(top10)} of the supply`,
        detail:
          (status === 'good'
            ? 'Ownership is fairly spread out, so no small group can single-handedly dump the price.'
            : status === 'caution'
              ? 'A noticeable share sits with the biggest holders. If a few of them sell at once, the price can drop hard.'
              : 'The supply is heavily concentrated. A handful of wallets can crash this token whenever they decide to sell.') +
          (holderInfo.count ? ` There are about ${holderInfo.count.toLocaleString()} holders in total.` : '') +
          ' (Holder distribution from CoinGecko\'s holder index; the live on-chain lookup was rate-limited this time.)',
        facts: { top10Pct: Math.round(top10 * 10) / 10, holderCount: holderInfo.count, source: 'coingecko-info' },
      };
    }
    return {
      id: 'holders', label: 'Who holds the supply?', status: 'unknown',
      headline: 'Could not fetch the largest holders',
      detail: 'The Solana RPC lookup for the biggest token accounts failed, so concentration is unverified.',
      facts: {},
    };
  }
  const amounts = largest.map((a) => a.uiAmount || 0).sort((x, y) => y - x);
  const top1 = amounts.length ? (amounts[0] / supplyUi) * 100 : 0;
  const top10 = (amounts.slice(0, 10).reduce((s, v) => s + v, 0) / supplyUi) * 100;
  const status = top10 < 35 ? 'good' : top10 <= 65 ? 'caution' : 'danger';
  return {
    id: 'holders', label: 'Who holds the supply?', status,
    headline: `Top 10 wallets hold about ${fmtPct(top10)} of the supply`,
    detail:
      (status === 'good'
        ? 'Ownership is fairly spread out, so no small group can single-handedly dump the price.'
        : status === 'caution'
          ? 'A noticeable share sits with the biggest holders. If a few of them sell at once, the price can drop hard.'
          : 'The supply is heavily concentrated. A handful of wallets can crash this token whenever they decide to sell.') +
      ` The single biggest account holds about ${fmtPct(top1)}. Note: the biggest accounts can include exchange wallets and the liquidity pool itself, not just individual people.`,
    facts: { top1Pct: Math.round(top1 * 10) / 10, top10Pct: Math.round(top10 * 10) / 10, accountsChecked: amounts.length },
  };
}

function checkSellPressure(market) {
  // Aggregate the five most active pools by volume (base or quote — trade
  // direction is normalised by tokenTradeCounts), not simply the first
  // five after base-first ranking.
  const top = [...market.pools]
    .sort((x, y) => (y.volumeH24Usd || 0) - (x.volumeH24Usd || 0))
    .slice(0, 5);
  let buys = 0, sells = 0, seen = false;
  for (const p of top) {
    const counts = tokenTradeCounts(p);
    if (counts) { buys += counts.buys; sells += counts.sells; seen = true; }
  }
  if (!seen || buys + sells === 0) {
    return {
      id: 'sell-pressure', label: 'Recent buying vs selling', status: 'unknown',
      headline: 'No trade data for the last 24 hours',
      detail: 'The top pools show no recorded trades in the last 24 hours. No activity at all is itself a warning sign for a token you are about to buy.',
      facts: {},
    };
  }
  const sellShare = (sells / (buys + sells)) * 100;
  const status = sellShare < 45 ? 'good' : sellShare <= 60 ? 'caution' : 'danger';
  return {
    id: 'sell-pressure', label: 'Recent buying vs selling', status,
    headline: `${fmtPct(sellShare, 0)} of recent trades were sells`,
    detail:
      status === 'good'
        ? `Across the biggest pools there were ${buys} buys and ${sells} sells in the last 24 hours — buyers are at least keeping up with sellers.`
        : status === 'caution'
          ? `Across the biggest pools there were ${buys} buys and ${sells} sells in the last 24 hours — ${sellShare > 50 ? 'sellers are slightly ahead' : sellShare < 50 ? 'buyers are slightly ahead, but selling is close behind' : 'buying and selling are evenly matched'}. Watch whether that trend is accelerating.`
          : `Across the biggest pools there were ${buys} buys and ${sells} sells in the last 24 hours — sellers are dominating. People who already hold this token are heading for the exit.`,
    facts: { buysH24: buys, sellsH24: sells, sellSharePct: Math.round(sellShare) },
  };
}

// Token-2022 mints can carry extensions that change what "holding" means
// in ways the six checks do not cover — a permanent delegate can move or
// burn tokens from any wallet, a non-transferable token cannot be sold,
// a transfer hook can block transfers, a transfer fee skims every trade.
// Surface those in plain language alongside (not inside) the six checks.
function extensionWarnings(mintInfo) {
  const exts = Array.isArray(mintInfo?.extensions) ? mintInfo.extensions : [];
  const out = [];
  for (const e of exts) {
    const name = e?.extension;
    const state = e?.state || {};
    if (name === 'permanentDelegate' && state.delegate) {
      out.push(`Token-2022 permanent delegate: the issuer (${state.delegate}) can transfer or burn this token from any wallet without the owner's signature. Regulated issuers use this for compliance; for an unknown token it means your balance is never fully yours.`);
    } else if (name === 'nonTransferable') {
      out.push('Token-2022 non-transferable: this token cannot be transferred between wallets, so you may not be able to sell it at all.');
    } else if (name === 'transferHook' && state.programId) {
      out.push(`Token-2022 transfer hook: a custom program (${state.programId}) runs on every transfer and could block or condition selling.`);
    } else if (name === 'transferFeeConfig') {
      const bps = Math.max(state.newerTransferFee?.transferFeeBasisPoints || 0, state.olderTransferFee?.transferFeeBasisPoints || 0);
      if (bps > 0) out.push(`Token-2022 transfer fee: about ${(bps / 100).toFixed(2)}% is taken on every transfer, including when you sell.`);
    } else if (name === 'defaultAccountState' && state.state === 'frozen') {
      out.push('Token-2022 default account state is frozen: new holders start frozen until the issuer thaws them, which can trap buyers.');
    } else if (name === 'pausable' || name === 'pausableConfig') {
      out.push('Token-2022 pausable: the issuer can pause all transfers of this token.');
    }
  }
  return out;
}

// Anyone can create a Solana token and give it a famous name, symbol and
// logo — the metadata is whatever the creator writes, and nothing on-chain
// reserves "USDC". A copycat can even pass the six checks (deep-looking
// pool, authorities off) while being worthless, because the checks grade
// the token's mechanics, not its identity. So identity gets its own
// plain-language warning: if a token calls itself one of the best-known
// Solana assets but its mint is not that asset's official mint, say so
// loudly and never let the verdict read as safe. Matching the official
// mint is shown as a positive confirmation instead.
const KNOWN_TOKENS = [
  { symbol: 'USDC', names: ['usd coin'], label: 'Circle USD Coin', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  { symbol: 'USDT', names: ['tether', 'tether usd'], label: 'Tether USD', mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' },
  { symbol: 'SOL', names: ['wrapped sol', 'solana'], label: 'Wrapped SOL', mint: 'So11111111111111111111111111111111111111112' },
  { symbol: 'BONK', names: ['bonk'], label: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
  { symbol: 'JUP', names: ['jupiter'], label: 'Jupiter', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
  { symbol: 'PYUSD', names: ['paypal usd'], label: 'PayPal USD', mint: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo' },
];

// Fold common Cyrillic/Greek lookalikes to Latin so "USDС" (Cyrillic С)
// cannot slip past the symbol comparison.
const LOOKALIKES = { 'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Χ': 'X', 'Ζ': 'Z' };
function foldSymbol(s) {
  return String(s || '').trim().toUpperCase().split('').map((c) => LOOKALIKES[c] || c).join('');
}

function identityCheck(address, market) {
  const symbol = foldSymbol(market?.symbol);
  const name = String(market?.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const impersonationWarnings = [];
  let verifiedLabel = null;
  for (const known of KNOWN_TOKENS) {
    if (address === known.mint) {
      verifiedLabel = known.label;
      continue;
    }
    if ((symbol && symbol === known.symbol) || (name && known.names.includes(name))) {
      impersonationWarnings.push(
        `This token calls itself ${known.symbol} (${known.label}), but its mint address is not the official ${known.label} mint (${known.mint}). ` +
        `Anyone can create a token with a famous name and logo — the name proves nothing, only the mint address identifies a token. ` +
        `Do not buy or accept this thinking it is ${known.label}; if you wanted the real ${known.symbol}, use the official mint above.`
      );
    }
  }
  return { verifiedLabel, impersonationWarnings };
}

function verdictFor(checks, impersonationWarnings = []) {
  // A possible impersonation outranks every mechanical check: a copycat
  // with a clean-looking pool is still not the token it claims to be.
  if (impersonationWarnings.length) {
    return { level: 'danger', text: 'High risk — this token appears to be impersonating a well-known token (see the identity warning below). Do not buy it thinking it is the real thing.' };
  }
  const dangers = checks.filter((c) => c.status === 'danger').length;
  const cautions = checks.filter((c) => c.status === 'caution').length;
  const unknownChecks = checks.filter((c) => c.status === 'unknown');
  const unknowns = unknownChecks.length;
  // Some unknowns are structural, not transient: a quote-only token's pool
  // age can never be graded, so telling the user to "try again in a minute"
  // would promise a fix that retrying cannot deliver. Only transient
  // unknowns (rate limits, missing data) get the retry advice.
  const permanentUnknowns = unknownChecks.filter((c) => c.facts && c.facts.permanent).length;
  const transientUnknowns = unknowns - permanentUnknowns;
  // An unverified check must never let the verdict read as "all clear":
  // if a data source was rate-limited, say the report is incomplete.
  let incomplete = '';
  if (transientUnknowns > 0) {
    incomplete += ` Note: ${transientUnknowns} of ${checks.length} checks could not be verified this time, so this report is incomplete — try again in a minute.`;
  }
  if (permanentUnknowns > 0) {
    incomplete += ` Note: ${permanentUnknowns} of ${checks.length} checks cannot be graded for this kind of token (see below) — that is expected here, not a data error.`;
  }
  if (dangers >= 2) return { level: 'danger', text: 'High risk — several serious red flags. Most people should walk away.' + incomplete };
  if (dangers === 1) return { level: 'danger', text: 'High risk — one serious red flag below. Read it before you even think about buying.' + incomplete };
  if (transientUnknowns > 0) return { level: 'caution', text: 'Incomplete report — nothing fatal found in the checks that ran, but some risks could not be verified.' + incomplete };
  if (permanentUnknowns > 0) {
    const base = cautions >= 2
      ? 'Mixed picture — no fatal flaw found, but a few things deserve caution.'
      : cautions === 1
        ? 'Mostly fine — one caution flag worth knowing about.'
        : 'No major red flags found in the checks that ran. That is not a guarantee — always do your own research.';
    return { level: 'caution', text: base + incomplete };
  }
  if (cautions >= 2) return { level: 'caution', text: 'Mixed picture — no fatal flaw found, but a few things deserve caution.' };
  if (cautions === 1) return { level: 'caution', text: 'Mostly fine — one caution flag worth knowing about.' };
  return { level: 'good', text: 'No major red flags found in these checks. That is not a guarantee — always do your own research.' };
}

/* ---------------- report ---------------- */

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function buildReport(address, cfg) {
  const warnings = [];

  const marketPromise = getMarketData(cfg, address).catch((e) => {
    warnings.push(`Market data unavailable (${e.message}). Showing blockchain checks only.`);
    return null;
  });
  const mintPromise = rpc('getAccountInfo', [address, { encoding: 'jsonParsed', commitment: 'confirmed' }])
    .then((r) => {
      const value = r?.value;
      if (!value) return null;
      return {
        owner: value.owner || null,
        type: value.data?.parsed?.type || null,
        info: value.data?.parsed?.info || null,
      };
    })
    .catch(() => null);
  const largestPromise = rpc('getTokenLargestAccounts', [address, { commitment: 'confirmed' }])
    .then((r) => r?.value || null)
    .catch(() => null);

  const [market, mintAccount, largest] = await Promise.all([marketPromise, mintPromise, largestPromise]);

  // A token account (one wallet's holding) parses with type "account" and
  // has no mint/freeze authority fields — grading it as a mint would read
  // as "authority switched off" and produce a dangerously clean report for
  // the wrong address. Reject it and point at the actual mint instead.
  if (mintAccount && mintAccount.type && mintAccount.type !== 'mint') {
    const hint = mintAccount.info?.mint
      ? ` That address is a token account (one wallet's holding), not the token itself — paste the token mint instead: ${mintAccount.info.mint}`
      : ' That address exists on Solana but is not a token mint — paste the token\'s mint address.';
    const err = new Error('Not a token mint.' + hint);
    err.httpStatus = 400;
    throw err;
  }
  const mintInfo = mintAccount?.type === 'mint' ? mintAccount.info : null;

  if (!market && !mintInfo) {
    const err = new Error('This address was not found as a Solana token — check the address and try again.');
    err.httpStatus = 404;
    throw err;
  }
  if (mintInfo && mintInfo.isInitialized === false) {
    const err = new Error('This address exists but is not an initialized token mint.');
    err.httpStatus = 400;
    throw err;
  }

  const supplyUi = mintInfo ? Number(mintInfo.supply) / Math.pow(10, mintInfo.decimals || 0) : null;

  const emptyMarket = { pools: [], name: null, symbol: null, imageUrl: null, priceUsd: null, changeH24: null, marketCapUsd: null, fdvUsd: null, volumeH24Usd: null, holderInfo: null };
  const m = market || emptyMarket;

  const checks = [
    checkLiquidity(m),
    checkPoolAge(m),
    checkMintAuthority(mintInfo, m),
    checkFreezeAuthority(mintInfo),
    checkConcentration(largest, supplyUi, m.holderInfo),
    checkSellPressure(m),
  ];
  if (!market) {
    for (const c of checks) {
      if (c.id === 'liquidity' || c.id === 'pool-age' || c.id === 'sell-pressure') {
        c.status = 'unknown';
        c.headline = 'Market data unavailable right now';
        c.detail = 'The market data source did not answer (rate limit or no API key). The blockchain checks below are unaffected — try again in a minute.';
      }
    }
  }

  const identity = identityCheck(address, m);

  return {
    address,
    generatedAt: new Date().toISOString(),
    dataSource: cfg.provider,
    impersonationWarnings: identity.impersonationWarnings,
    token: {
      verifiedLabel: identity.verifiedLabel,
      name: m.name || (mintInfo ? 'Unknown token' : null),
      symbol: m.symbol || null,
      imageUrl: m.imageUrl,
      priceUsd: m.priceUsd,
      changeH24Pct: m.changeH24,
      marketCapUsd: m.marketCapUsd,
      fdvUsd: m.fdvUsd,
      volumeH24Usd: m.volumeH24Usd,
      decimals: mintInfo?.decimals ?? null,
      totalSupply: supplyUi,
      tokenProgram: mintAccount?.owner === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
        ? 'Token-2022'
        : mintAccount?.owner === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
          ? 'SPL Token'
          : null,
    },
    extensionWarnings: extensionWarnings(mintInfo),
    pools: m.pools.slice(0, 3).map((p) => ({
      name: p.name, dex: p.dex, role: p.role, reserveUsd: p.reserveUsd, volumeH24Usd: p.volumeH24Usd, createdAt: p.createdAt, address: p.address,
    })),
    checks,
    verdict: verdictFor(checks, identity.impersonationWarnings),
    warnings,
  };
}

/* ---------------- http server ---------------- */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname === '/api/check') {
    const address = (url.searchParams.get('address') || '').trim();
    if (!BASE58.test(address)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'That does not look like a Solana token address. Paste the token\'s mint address (32–44 characters).' }));
    }
    const cfg = marketConfig(req.headers['x-cg-key'], req.headers['x-cg-tier']);
    try {
      const report = await buildReport(address, cfg);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60' });
      res.end(JSON.stringify(report));
    } catch (e) {
      res.writeHead(e.httpStatus || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  // static
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.join(PUBLIC_DIR, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
    res.end(data);
  });
}

if (require.main === module) {
  http.createServer(handleRequest).listen(PORT, () => {
  console.log(`Token Check running at http://localhost:${PORT}`);
  console.log(ENV_KEY ? `CoinGecko API key loaded from env (tier: ${ENV_TIER}).` : 'No COINGECKO_API_KEY set — using the free GeckoTerminal public API fallback for market data.');
  });
}

module.exports = handleRequest;
// Exposed for unit tests; the HTTP handler above is the product surface.
module.exports.identityCheck = identityCheck;
module.exports.verdictFor = verdictFor;
module.exports.poolRole = poolRole;
module.exports.comparePools = comparePools;
module.exports.tokenTradeCounts = tokenTradeCounts;
