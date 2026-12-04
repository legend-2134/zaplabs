import type { IncomingMessage, ServerResponse } from "http";

const WSOL_MINT = "So11111111111111111111111111111111111111112";
const EXCLUDED_MINTS = new Set([
  WSOL_MINT,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // jitoSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",  // mSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1",  // bSOL
  "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij",  // cbBTC
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", // WBTC
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", // WETH
  "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4", // JLP
]);

export interface ScannedPool {
  hasDlmmPool: boolean;
  canAutoDeploy: boolean;
  tokenMint: string;
  tokenSymbol: string;
  tokenName: string;
  tokenImage: string | null;
  priceUsd: number | null;
  priceChange24h: number | null;
  marketCapUsd: number | null;
  poolAddress: string | null;
  poolName: string | null;
  binStep: number;
  baseFeePct: number;
  dynamicFeePct: number;
  tvlUsd: number;
  volume24hUsd: number;
  fees24hUsd: number;
  dailyYieldPct: number; // Real 24h fees / TVL (%)
  apr24hPct: number;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, maxAge = 15) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader(
    "Cache-Control",
    `public, s-maxage=${maxAge}, stale-while-revalidate=${maxAge * 2}`
  );
  res.end(JSON.stringify(payload));
}

async function fetchSolPriceUsd(): Promise<number> {
  try {
    const r = await fetch(
      `https://api.dexscreener.com/latest/dex/tokens/${WSOL_MINT}`,
      { headers: { Accept: "application/json" } }
    );
    if (r.ok) {
      const d = (await r.json()) as {
        pairs?: Array<{
          chainId?: string;
          baseToken?: { address?: string };
          quoteToken?: { symbol?: string };
          priceUsd?: string;
          liquidity?: { usd?: number };
        }>;
      };
      const best = (d.pairs ?? [])
        .filter(
          (p) =>
            p.chainId === "solana" &&
            p.baseToken?.address === WSOL_MINT &&
            (p.quoteToken?.symbol === "USDC" || p.quoteToken?.symbol === "USDT") &&
            Number(p.priceUsd) > 10
        )
        .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      if (best?.priceUsd) return Number(best.priceUsd);
    }
  } catch {
    // fallback below
  }
  return 150;
}

function parseDatapiPool(p: any): ScannedPool | null {
  const tx = p?.token_x;
  const ty = p?.token_y;
  if (!tx?.address || !ty?.address) return null;
  const xIsSol = tx.address === WSOL_MINT;
  const yIsSol = ty.address === WSOL_MINT;
  if (!xIsSol && !yIsSol) return null;

  const tok = xIsSol ? ty : tx;
  if (EXCLUDED_MINTS.has(tok.address)) return null;

  const tvl = Number(p.tvl ?? 0);
  const vol24 = Number(p.volume?.["24h"] ?? 0);
  const fees24 = Number(p.fees?.["24h"] ?? 0);
  const binStep = Number(p.pool_config?.bin_step ?? 100);
  const baseFee = Number(p.pool_config?.base_fee_pct ?? 1.0);
  const dynFee = Number(p.dynamic_fee_pct ?? baseFee);
  // Real 24h fee yield capped gently for sanity against dust-TVL outliers
  const dailyYieldPct = tvl > 500 ? Math.min(85, (fees24 / tvl) * 100) : 0;
  const apr24hPct = dailyYieldPct * 365;

  return {
    hasDlmmPool: true,
    canAutoDeploy: false,
    tokenMint: tok.address,
    tokenSymbol: String(tok.symbol || p.name?.split("-")?.[0] || "TOKEN").replace(/^\$/, ""),
    tokenName: String(tok.name || tok.symbol || "Solana Token"),
    tokenImage: typeof tok.logo_uri === "string" && tok.logo_uri.startsWith("http") ? tok.logo_uri : null,
    priceUsd: typeof tok.price === "number" && tok.price > 0 ? tok.price : null,
    priceChange24h: null,
    marketCapUsd: typeof tok.market_cap === "number" && tok.market_cap > 0 ? tok.market_cap : null,
    poolAddress: String(p.address),
    poolName: String(p.name || `${tok.symbol}-SOL`),
    binStep,
    baseFeePct: baseFee,
    dynamicFeePct: dynFee,
    tvlUsd: tvl,
    volume24hUsd: vol24,
    fees24hUsd: fees24,
    dailyYieldPct,
    apr24hPct,
  };
}

async function fetchDexMeta(mintOrQuery: string, isMint: boolean) {
  try {
    const url = isMint
      ? `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mintOrQuery)}`
      : `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(mintOrQuery)}`;
    const r = await fetch(url, { headers: { Accept: "application/json" } });
    if (!r.ok) return null;
    const d = (await r.json()) as { pairs?: any[] };
    const solPairs = (d.pairs ?? []).filter((p) => p?.chainId === "solana");
    const best = solPairs.sort(
      (a, b) => Number(b?.volume?.h24 ?? 0) - Number(a?.volume?.h24 ?? 0)
    )[0];
    if (!best) return null;
    const base = best.baseToken?.address === WSOL_MINT ? best.quoteToken : best.baseToken;
    return {
      tokenMint: String(base?.address ?? mintOrQuery),
      tokenSymbol: String(base?.symbol ?? "TOKEN"),
      tokenName: String(base?.name ?? base?.symbol ?? "Solana Token"),
      tokenImage: best.info?.imageUrl ?? null,
      priceUsd: best.priceUsd ? Number(best.priceUsd) : null,
      priceChange24h:
        typeof best.priceChange?.h24 === "number" ? best.priceChange.h24 : null,
      marketCapUsd: best.marketCap ? Number(best.marketCap) : best.fdv ? Number(best.fdv) : null,
      volume24hUsd: Number(best.volume?.h24 ?? 0),
    };
  } catch {
    return null;
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const url = new URL(req.url || "/api/scan", "https://www.zaplabs.fun");
    const rawQuery = (url.searchParams.get("query") || "").trim();
    const solPriceUsd = await fetchSolPriceUsd();

    // Mode 1: Hot live Meteora DLMM SOL fee printers (no query)
    if (!rawQuery) {
      const r = await fetch(
        "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=60&sort_by=volume_24h:desc",
        { headers: { Accept: "application/json", "User-Agent": "ZapLabs/2.0" } }
      );
      const data = r.ok ? ((await r.json()) as { data?: any[] }) : { data: [] };
      const byMint = new Map<string, ScannedPool>();
      for (const item of data.data ?? []) {
        const parsed = parseDatapiPool(item);
        if (!parsed) continue;
        if (parsed.tvlUsd < 4000 || parsed.fees24hUsd < 10) continue;
        const prev = byMint.get(parsed.tokenMint);
        if (!prev || parsed.fees24hUsd > prev.fees24hUsd) {
          byMint.set(parsed.tokenMint, parsed);
        }
      }
      const hotPools = Array.from(byMint.values())
        .sort((a, b) => b.dailyYieldPct - a.dailyYieldPct)
        .slice(0, 6);

      return sendJson(res, 200, {
        solPriceUsd,
        hotPools,
        fetchedAt: new Date().toISOString(),
      });
    }

    // Mode 2: Scan a specific Solana CA or token symbol
    const isLikelyMint = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(rawQuery);
    const [meteoraRes, dexMeta] = await Promise.all([
      fetch(
        `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(rawQuery)}&page_size=25`,
        { headers: { Accept: "application/json", "User-Agent": "ZapLabs/2.0" } }
      )
        .then((r) => (r.ok ? r.json() : { data: [] }))
        .catch(() => ({ data: [] })),
      fetchDexMeta(rawQuery, isLikelyMint),
    ]);

    const candidates: ScannedPool[] = [];
    for (const item of (meteoraRes as { data?: any[] }).data ?? []) {
      const parsed = parseDatapiPool(item);
      if (!parsed) continue;
      if (isLikelyMint && parsed.tokenMint !== rawQuery) continue;
      candidates.push(parsed);
    }

    // If searched by symbol and Meteora returned nothing directly, retry with DexScreener's resolved mint
    if (candidates.length === 0 && !isLikelyMint && dexMeta?.tokenMint) {
      try {
        const r2 = await fetch(
          `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(dexMeta.tokenMint)}&page_size=20`,
          { headers: { Accept: "application/json", "User-Agent": "ZapLabs/2.0" } }
        );
        if (r2.ok) {
          const d2 = (await r2.json()) as { data?: any[] };
          for (const item of d2.data ?? []) {
            const parsed = parseDatapiPool(item);
            if (parsed && parsed.tokenMint === dexMeta.tokenMint) {
              candidates.push(parsed);
            }
          }
        }
      } catch {
        // ignore
      }
    }

    if (candidates.length > 0) {
      // Match our live engine preference: prefer binStep >= 80 unless narrower pool has > 5x volume/TVL
      const wide = candidates.filter((c) => c.binStep >= 80);
      const bestOverall = [...candidates].sort((a, b) => b.fees24hUsd - a.fees24hUsd || b.tvlUsd - a.tvlUsd)[0];
      const bestWide = [...wide].sort((a, b) => b.fees24hUsd - a.fees24hUsd || b.tvlUsd - a.tvlUsd)[0];
      const picked =
        bestWide && bestOverall.volume24hUsd <= bestWide.volume24hUsd * 5
          ? bestWide
          : bestOverall;

      if (dexMeta) {
        picked.tokenImage = picked.tokenImage || dexMeta.tokenImage;
        picked.priceUsd = picked.priceUsd || dexMeta.priceUsd;
        picked.priceChange24h = dexMeta.priceChange24h;
        picked.marketCapUsd = picked.marketCapUsd || dexMeta.marketCapUsd;
      }

      return sendJson(res, 200, {
        solPriceUsd,
        pool: picked,
        fetchedAt: new Date().toISOString(),
      });
    }

    // No Meteora DLMM pool yet — return clean auto-deploy preview using DexScreener stats!
    if (dexMeta) {
      const estVol = dexMeta.volume24hUsd || 0;
      const estPoolFees24h = estVol * 0.008; // conservative 0.8% effective volume capture on new 100-bps DLMM pool
      return sendJson(res, 200, {
        solPriceUsd,
        pool: {
          hasDlmmPool: false,
          canAutoDeploy: true,
          tokenMint: dexMeta.tokenMint,
          tokenSymbol: dexMeta.tokenSymbol,
          tokenName: dexMeta.tokenName,
          tokenImage: dexMeta.tokenImage,
          priceUsd: dexMeta.priceUsd,
          priceChange24h: dexMeta.priceChange24h,
          marketCapUsd: dexMeta.marketCapUsd,
          poolAddress: null,
          poolName: `${dexMeta.tokenSymbol}-SOL (Auto-Deploy 100bps)`,
          binStep: 100,
          baseFeePct: 1.0,
          dynamicFeePct: 1.0,
          tvlUsd: 0,
          volume24hUsd: estVol,
          fees24hUsd: estPoolFees24h,
          dailyYieldPct: 0,
          apr24hPct: 0,
        } satisfies ScannedPool,
        fetchedAt: new Date().toISOString(),
      });
    }

    return sendJson(res, 404, {
      error: "Token not found on Meteora DLMM or DexScreener. Paste a valid Solana mint address or symbol.",
    });
  } catch (err) {
    return sendJson(res, 500, {
      error: err instanceof Error ? err.message : "Scan failed",
    });
  }
}
