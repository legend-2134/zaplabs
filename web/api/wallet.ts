import type { IncomingMessage, ServerResponse } from "http";

const VAULT_PROGRAM_ID = "BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const POINTS_SNAPSHOT_URL =
  process.env.POINTS_SNAPSHOT_URL ||
  "https://3yljw6d3ta5b1dfy.public.blob.vercel-storage.com/points-snapshot.json";

interface WalletPointsPayload {
  season: string;
  rank: number | null;
  totalPoints: number;
  entryPoints: number;
  timePoints: number;
  feePoints: number;
  bonusPoints: number;
  eventCount: number;
  tier: { code: string; name: string; perk: string };
}

async function fetchWalletPoints(address: string): Promise<WalletPointsPayload> {
  const empty: WalletPointsPayload = {
    season: "SEASON 01 // GENESIS",
    rank: null,
    totalPoints: 0,
    entryPoints: 0,
    timePoints: 0,
    feePoints: 0,
    bonusPoints: 0,
    eventCount: 0,
    tier: { code: "01", name: "SCOUT", perk: "Season 01 wallet tracked automatically" },
  };
  try {
    const res = await fetch(POINTS_SNAPSHOT_URL, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return empty;
    const snap = (await res.json()) as {
      season?: string;
      wallets?: Record<string, any>;
    };
    const w = snap.wallets?.[address];
    if (!w) {
      return { ...empty, season: snap.season ?? empty.season };
    }
    return {
      season: snap.season ?? empty.season,
      rank: typeof w.rank === "number" ? w.rank : null,
      totalPoints: Number(w.totalPoints ?? 0),
      entryPoints: Number(w.entryPoints ?? 0),
      timePoints: Number(w.timePoints ?? 0),
      feePoints: Number(w.feePoints ?? 0),
      bonusPoints: Number(w.bonusPoints ?? 0),
      eventCount: Number(w.eventCount ?? 0),
      tier: w.tier ?? empty.tier,
    };
  } catch {
    return empty;
  }
}

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map<string, number>(
  B58_ALPHABET.split("").map((ch, idx) => [ch, idx])
);

function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) {
    num = num * 256n + BigInt(b);
  }
  let out = "";
  while (num > 0n) {
    const rem = Number(num % 58n);
    out = B58_ALPHABET[rem] + out;
    num = num / 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = "1" + out;
    else break;
  }
  return out || "1";
}

function decodeBase58(str: string): Uint8Array | null {
  if (!str || str.length < 32 || str.length > 44) return null;
  let num = 0n;
  for (const ch of str) {
    const v = B58_MAP.get(ch);
    if (v === undefined) return null;
    num = num * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num % 256n));
    num = num / 256n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of str) {
    if (ch === "1") leadingZeros++;
    else break;
  }
  const res = new Uint8Array(leadingZeros + bytes.length);
  res.set(bytes, leadingZeros);
  return res;
}

const POS_DISC_BASE58 = encodeBase58(Buffer.from("ZAPPOS01", "ascii"));

interface RpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

async function rpcCall<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status}`);
  }
  const json = (await res.json()) as RpcResponse<T>;
  if (json.error) {
    throw new Error(json.error.message || "RPC error");
  }
  return json.result as T;
}

function strategyFromByte(code: number): { id: "BALANCED" | "UPONLY" | "WICK"; handle: string; name: string } {
  if (code === 1) return { id: "UPONLY", handle: "@uponlylp", name: "Scale-Out Ladder" };
  if (code === 2) return { id: "WICK", handle: "@wicklp", name: "Wick Catcher" };
  return { id: "BALANCED", handle: "@zaplp", name: "Wide Chop" };
}

interface ParsedPositionV2 {
  lowerBinId: number;
  upperBinId: number;
  lastUpdatedAt: number;
  activeBinCount: number;
  claimedFeeXRaw: string;
  claimedFeeYRaw: string;
  pendingFeeXRaw: string;
  pendingFeeYRaw: string;
}

function parsePositionV2Buffer(buf: Buffer): ParsedPositionV2 | null {
  if (buf.length < 7944) return null;
  const lowerBinId = buf.readInt32LE(7912);
  const upperBinId = buf.readInt32LE(7916);
  const lastUpdatedAt = Number(buf.readBigInt64LE(7920));
  const claimedFeeXRaw = buf.readBigUInt64LE(7928).toString();
  const claimedFeeYRaw = buf.readBigUInt64LE(7936).toString();

  // Count populated bins in liquidity_shares (70 x u128 starting at offset 72)
  let activeBinCount = 0;
  for (let i = 0; i < 70; i++) {
    const off = 72 + i * 16;
    const lo = buf.readBigUInt64LE(off);
    const hi = buf.readBigUInt64LE(off + 8);
    if (lo > 0n || hi > 0n) activeBinCount++;
  }

  // Sum pending fees across fee_infos (70 x 48 bytes starting at offset 4552)
  // FeeInfo layout: fee_x_per_token(16), fee_y_per_token(16), fee_x_pending(8 @ +32), fee_y_pending(8 @ +40)
  let pendingX = 0n;
  let pendingY = 0n;
  for (let i = 0; i < 70; i++) {
    const off = 4552 + i * 48;
    pendingX += buf.readBigUInt64LE(off + 32);
    pendingY += buf.readBigUInt64LE(off + 40);
  }

  return {
    lowerBinId,
    upperBinId,
    lastUpdatedAt,
    activeBinCount,
    claimedFeeXRaw,
    claimedFeeYRaw,
    pendingFeeXRaw: pendingX.toString(),
    pendingFeeYRaw: pendingY.toString(),
  };
}

interface PoolEnrichment {
  poolName: string;
  tokenSymbol: string;
  tokenName: string;
  tokenImage: string | null;
  tokenDecimals: number;
  isTokenX: boolean;
  binStep: number | null;
  activeBinId: number | null;
  apr24h: number | null;
  currentPrice: number | null;
}

async function fetchPoolEnrichment(lbPair: string, tokenMint: string): Promise<PoolEnrichment> {
  let poolName = `${tokenMint.slice(0, 4)}…-SOL`;
  let tokenSymbol = tokenMint.slice(0, 6);
  let tokenName = tokenMint.slice(0, 6);
  let tokenImage: string | null = null;
  let tokenDecimals = 6;
  let isTokenX = true;
  let binStep: number | null = null;
  let activeBinId: number | null = null;
  let apr24h: number | null = null;
  let currentPrice: number | null = null;

  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${lbPair}`, {
      headers: { Accept: "application/json" },
    });
    if (res.ok) {
      const p = (await res.json()) as Record<string, any>;
      const data = p?.data && typeof p.data === "object" ? p.data : p;
      if (typeof data.name === "string" && data.name) poolName = data.name;
      const mintX = data.token_x?.address ?? data.mint_x;
      const mintY = data.token_y?.address ?? data.mint_y;
      isTokenX = mintX !== WSOL_MINT && mintY === WSOL_MINT ? true : mintX === tokenMint;

      const tok = isTokenX ? data.token_x : data.token_y;
      if (tok?.symbol) tokenSymbol = String(tok.symbol);
      if (tok?.name) tokenName = String(tok.name);
      if (typeof tok?.decimals === "number") tokenDecimals = tok.decimals;
      if (typeof data.bin_step === "number") binStep = data.bin_step;
      if (typeof data.pool_config?.bin_step === "number") binStep = data.pool_config.bin_step;
      if (typeof data.active_id === "number") activeBinId = data.active_id;
      if (typeof data.active_bin_id === "number") activeBinId = data.active_bin_id;
      if (typeof data.apr === "number") apr24h = data.apr;
      if (typeof data.current_price === "number") currentPrice = data.current_price;
    }
  } catch {
    // Non-fatal; fallback below
  }

  // Enrich logo & symbol via DexScreener if missing
  if (!tokenImage || tokenSymbol === tokenMint.slice(0, 6)) {
    try {
      const ds = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${tokenMint}`, {
        headers: { Accept: "application/json" },
      });
      if (ds.ok) {
        const json = (await ds.json()) as { pairs?: Array<Record<string, any>> };
        const pair = json.pairs?.find((x) => x.chainId === "solana") ?? json.pairs?.[0];
        if (pair) {
          const base = pair.baseToken?.address === tokenMint ? pair.baseToken : pair.quoteToken;
          if (base?.symbol) tokenSymbol = String(base.symbol);
          if (base?.name) tokenName = String(base.name);
          if (pair.info?.imageUrl) tokenImage = String(pair.info.imageUrl);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    poolName,
    tokenSymbol,
    tokenName,
    tokenImage,
    tokenDecimals,
    isTokenX,
    binStep,
    activeBinId,
    apr24h,
    currentPrice,
  };
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  // Cache per address at the edge so repeat lookups don't each run getProgramAccounts on our RPC key
  res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const address = (url.searchParams.get("address") ?? "").trim();

  const decoded = decodeBase58(address);
  if (!decoded || decoded.length !== 32) {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: "Enter a valid Solana wallet address (base58, 32–44 chars)." }));
    return;
  }

  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

  try {
    // 1. Fetch PositionVault PDAs from Solana Mainnet + live Season 01 Zap Points from Vercel Blob in parallel!
    const [accounts, walletPoints] = await Promise.all([
      rpcCall<
        Array<{
          pubkey: string;
          account: { data: [string, string]; lamports: number };
        }>
      >(rpcUrl, "getProgramAccounts", [
        VAULT_PROGRAM_ID,
        {
          encoding: "base64",
          commitment: "confirmed",
          filters: [
            { dataSize: 144 },
            { memcmp: { offset: 0, bytes: POS_DISC_BASE58 } },
            { memcmp: { offset: 8, bytes: address } },
          ],
        },
      ]),
      fetchWalletPoints(address),
    ]);

    const parsedVaults = (accounts ?? [])
      .map((item) => {
        const buf = Buffer.from(item.account.data[0], "base64");
        if (buf.length < 144 || buf.subarray(0, 8).toString("ascii") !== "ZAPPOS01") {
          return null;
        }
        const owner = encodeBase58(buf.subarray(8, 40));
        const positionPubkey = encodeBase58(buf.subarray(40, 72));
        const lbPair = encodeBase58(buf.subarray(72, 104));
        const tokenMint = encodeBase58(buf.subarray(104, 136));
        const strategyByte = buf[136] ?? 0;
        const statusByte = buf[138] ?? 1;
        return {
          vaultPda: item.pubkey,
          vaultLamports: item.account.lamports,
          owner,
          positionPubkey,
          lbPair,
          tokenMint,
          strategy: strategyFromByte(strategyByte),
          status: statusByte === 2 ? "CLOSED" : "OPEN",
        };
      })
      .filter((v): v is NonNullable<typeof v> => v !== null && v.status === "OPEN");

    if (parsedVaults.length === 0) {
      res.setHeader("Cache-Control", "s-maxage=8, stale-while-revalidate=15");
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          wallet: address,
          vaultProgramId: VAULT_PROGRAM_ID,
          points: walletPoints,
          openCount: 0,
          positions: [],
          fetchedAt: new Date().toISOString(),
        })
      );
      return;
    }

    // 2. Batch-read live Meteora PositionV2 accounts + enrich pool/token info in parallel
    const posPubkeys = parsedVaults.map((v) => v.positionPubkey);
    const [multiPos, enrichments] = await Promise.all([
      rpcCall<{ value: Array<{ data: [string, string]; lamports: number } | null> }>(
        rpcUrl,
        "getMultipleAccounts",
        [posPubkeys, { encoding: "base64", commitment: "confirmed" }]
      ),
      Promise.all(parsedVaults.map((v) => fetchPoolEnrichment(v.lbPair, v.tokenMint))),
    ]);

    const positions = parsedVaults.map((v, i) => {
      const posAcc = multiPos?.value?.[i];
      const posData = posAcc ? parsePositionV2Buffer(Buffer.from(posAcc.data[0], "base64")) : null;
      const pool = enrichments[i]!;

      let rangeStatus: "IN_RANGE" | "ABOVE_RANGE" | "BELOW_RANGE" | "ACTIVE" = "ACTIVE";
      if (posData && pool.activeBinId !== null) {
        if (pool.activeBinId >= posData.lowerBinId && pool.activeBinId <= posData.upperBinId) {
          rangeStatus = "IN_RANGE";
        } else if (pool.activeBinId > posData.upperBinId) {
          rangeStatus = pool.isTokenX ? "ABOVE_RANGE" : "BELOW_RANGE";
        } else {
          rangeStatus = pool.isTokenX ? "BELOW_RANGE" : "ABOVE_RANGE";
        }
      }

      const solClaimedLamports = posData
        ? BigInt(pool.isTokenX ? posData.claimedFeeYRaw : posData.claimedFeeXRaw)
        : 0n;
      const solPendingLamports = posData
        ? BigInt(pool.isTokenX ? posData.pendingFeeYRaw : posData.pendingFeeXRaw)
        : 0n;

      return {
        vaultPda: v.vaultPda,
        positionPubkey: v.positionPubkey,
        poolAddress: v.lbPair,
        poolName: pool.poolName,
        tokenMint: v.tokenMint,
        tokenSymbol: pool.tokenSymbol,
        tokenName: pool.tokenName,
        tokenImage: pool.tokenImage,
        strategyId: v.strategy.id,
        strategyHandle: v.strategy.handle,
        strategyName: v.strategy.name,
        lowerBinId: posData?.lowerBinId ?? null,
        upperBinId: posData?.upperBinId ?? null,
        activeBinId: pool.activeBinId,
        binStep: pool.binStep,
        activeBinCount: posData?.activeBinCount ?? null,
        rangeStatus,
        claimedFeeSol: Number(solClaimedLamports) / 1e9,
        pendingFeeSol: Number(solPendingLamports) / 1e9,
        apr24h: pool.apr24h,
        lastUpdatedAt: posData?.lastUpdatedAt ? posData.lastUpdatedAt * 1000 : null,
      };
    });

    res.setHeader("Cache-Control", "s-maxage=8, stale-while-revalidate=15");
    res.statusCode = 200;
    res.end(
      JSON.stringify({
        wallet: address,
        vaultProgramId: VAULT_PROGRAM_ID,
        points: walletPoints,
        openCount: positions.length,
        positions,
        fetchedAt: new Date().toISOString(),
      })
    );
  } catch (err) {
    res.statusCode = 502;
    res.end(
      JSON.stringify({
        error: err instanceof Error ? err.message : "Failed to query Solana RPC",
      })
    );
  }
}
