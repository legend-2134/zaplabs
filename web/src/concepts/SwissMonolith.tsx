import { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  Copy,
  Download,
  Flame,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { MeteoraBinChart } from "../components/MeteoraBinChart";
import {
  PROTOCOL_GUARDRAILS,
  STRATEGIES,
  VERIFIED_MAINNET_PROOFS,
  shortAddr,
  type StrategyId,
} from "../lib/data";
import {
  downloadFlexCard,
  renderFlexCardDataUrl,
  type FlexCardSpec,
} from "../lib/flexCard";

interface SwissMonolithProps {
  selectedStrategy: StrategyId;
  onSelectStrategy: (s: StrategyId) => void;
  onCopy: (text: string, label: string) => void;
}

const COMPACT_FAQS = [
  {
    q: "Why does ~0.008 SOL of my coin bounce straight back?",
    a: "Custom LP receipt tokens break inside the Pump.fun mobile app. That tiny slice of your own coin is your live LP remote control — matched by exact raw token count (works even after a 50x pump or -99% dump). Tap 50% Send to claim SOL swap fees, or Max Send to close everything back to SOL.",
  },
  {
    q: "Am I trusting a shared hot wallet with my LP?",
    a: "No. Every position opens inside your own deterministic per-owner Pinocchio Vault PDA on Solana mainnet (BFsp8HhY...NEws) with whitelisted Meteora DLMM CPIs, hard-capped fees in bytecode, and 0%-fee permissionless owner self-exit anytime.",
  },
  {
    q: "What if I accidentally sell my bookmark slice?",
    a: "You're never stuck. Send 0.001 SOL (anything between 0.0005 and 0.01 SOL) from the exact same wallet to your strategy handle to trigger the escape-hatch full exit back to SOL.",
  },
  {
    q: "What if my coin doesn't have a Meteora DLMM pool yet?",
    a: "Deposits of 0.50 SOL or more automatically deploy a fresh 100-bps Meteora DLMM pool (SPL & Token-2022 supported) and open your 69-bin LP in one send. Minimum 0.25 SOL on existing pools, no max cap.",
  },
];

function getSimpleNote(strategy: StrategyId, shiftPct: number): string {
  if (Math.abs(shiftPct) <= 5) {
    return "In active range — printing dynamic Meteora SOL swap fees on every candle.";
  }
  if (strategy === "UPONLY") {
    if (shiftPct >= 145) return "Top cleared — 100% scaled out to SOL and auto-closed back to your wallet.";
    if (shiftPct > 5) return `Scaling out into green candles (+${shiftPct}%) with heavier token weight saved for higher prices.`;
    return `Price dipped (${shiftPct}%) — zero entry dump and zero impermanent loss while waiting for bounce.`;
  }
  if (strategy === "WICK") {
    if (shiftPct <= -55) return "Deep -55% buy-wall filled — captured peak 5%–10% panic volatility fees.";
    if (shiftPct < -5) return `Catching red wick (${shiftPct}%) — dynamic volatility fees ramping up on panic sells.`;
    if (shiftPct >= 35) return "V-bounce top cleared — 100% SOL auto-settled back to your Pump.fun wallet.";
    return `Rebounding (+${shiftPct}%) — selling into green candles while farming bounce fees.`;
  }
  if (shiftPct >= 90) return "Range filled (+90%) — auto-cashed out to 100% SOL + reclaimed rent.";
  if (shiftPct <= -45) return "Lower bound (-45%) — holding dip; tap Max anytime to close to SOL.";
  return shiftPct > 0
    ? `Trending up (+${shiftPct}%) — steadily converting into SOL + swap fees.`
    : `Chopping down (${shiftPct}%) — buying the dip with your 20% SOL cushion while farming fees.`;
}

interface ScannedPool {
  hasDlmmPool: boolean;
  canAutoDeploy: boolean;
  isPump?: boolean;
  heatingUp?: boolean;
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
  volume1hUsd?: number;
  volume24hUsd: number;
  fees1hUsd?: number;
  fees24hUsd: number;
  dailyYieldPct: number;
  apr24hPct: number;
}

type LeaderboardFilter = "ALL" | "PUMP" | "HOT1H" | "WIDE";
type LeaderboardSort = "yield" | "fees1h" | "fees24h" | "vol24h" | "tvl";

interface LiveVaultPosition {
  vaultPda: string;
  positionPubkey: string;
  poolAddress: string;
  poolName: string;
  tokenMint: string;
  tokenSymbol: string;
  tokenName: string;
  tokenImage: string | null;
  strategyId: StrategyId;
  strategyHandle: string;
  strategyName: string;
  lowerBinId: number | null;
  upperBinId: number | null;
  activeBinId: number | null;
  binStep: number | null;
  activeBinCount: number | null;
  rangeStatus: "IN_RANGE" | "ABOVE_RANGE" | "BELOW_RANGE" | "ACTIVE";
  claimedFeeSol: number;
  pendingFeeSol: number;
  apr24h: number | null;
  lastUpdatedAt: number | null;
}

interface WalletLookupResult {
  wallet: string;
  vaultProgramId: string;
  openCount: number;
  positions: LiveVaultPosition[];
  fetchedAt: string;
}

interface FeedTx {
  signature: string;
  blockTime: number | null;
}

function fmtUsd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1_000_000_000) return `$${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${v.toFixed(2)}`;
}

function fmtAgo(blockTime: number | null): string {
  if (!blockTime) return "confirmed";
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - blockTime));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

// Concentration factor per strategy shape relative to pool-wide average TVL yield
const STRATEGY_YIELD_FACTOR: Record<StrategyId, number> = {
  BALANCED: 1.0,
  UPONLY: 0.85,
  WICK: 1.35,
};

export function SwissMonolith({
  selectedStrategy,
  onSelectStrategy,
  onCopy,
}: SwissMonolithProps) {
  const [priceShift, setPriceShift] = useState<number>(0);
  const [openFaq, setOpenFaq] = useState<number>(0);

  // Live Mainnet Vault Pulse Feed
  const [feedTxs, setFeedTxs] = useState<FeedTx[]>([]);

  // Live Meteora Coin Fee Scanner & Top-20 Fee-Printers Leaderboard
  const [scanInput, setScanInput] = useState<string>("");
  const [scanSol, setScanSol] = useState<number>(5);
  const [scanLoading, setScanLoading] = useState<boolean>(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [hotPools, setHotPools] = useState<ScannedPool[]>([]);
  const [leaderboard, setLeaderboard] = useState<ScannedPool[]>([]);
  const [lbFilter, setLbFilter] = useState<LeaderboardFilter>("ALL");
  const [lbSort, setLbSort] = useState<LeaderboardSort>("yield");
  const [lbLoading, setLbLoading] = useState<boolean>(false);
  const [lbUpdatedAt, setLbUpdatedAt] = useState<string | null>(null);
  const [activePool, setActivePool] = useState<ScannedPool | null>(null);
  const [solPriceUsd, setSolPriceUsd] = useState<number>(150);

  // Live On-Chain Wallet Tracker
  const [walletInput, setWalletInput] = useState<string>("");
  const [lookupLoading, setLookupLoading] = useState<boolean>(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupData, setLookupData] = useState<WalletLookupResult | null>(null);

  // Flex Card Preview Modal
  const [flexModal, setFlexModal] = useState<{
    dataUrl: string;
    spec: FlexCardSpec;
  } | null>(null);
  const [flexGenerating, setFlexGenerating] = useState<boolean>(false);

  const activeMeta = STRATEGIES[selectedStrategy];

  const loadLeaderboard = async (silent = false) => {
    if (!silent) setLbLoading(true);
    try {
      const res = await fetch("/api/scan");
      if (res.ok) {
        const d = (await res.json()) as {
          solPriceUsd?: number;
          hotPools?: ScannedPool[];
          leaderboard?: ScannedPool[];
          fetchedAt?: string;
        };
        if (d.solPriceUsd) setSolPriceUsd(d.solPriceUsd);
        if (d.leaderboard && d.leaderboard.length > 0) {
          setLeaderboard(d.leaderboard);
        }
        if (d.hotPools && d.hotPools.length > 0) {
          setHotPools(d.hotPools);
          setActivePool((prev) => prev ?? d.hotPools![0]);
        }
        if (d.fetchedAt) setLbUpdatedAt(d.fetchedAt);
      }
    } catch {
      // non-fatal
    } finally {
      if (!silent) setLbLoading(false);
    }
  };

  // Fetch initial Top-20 Fee Printers + Live Mainnet Vault Feed on mount + 30s auto-refresh
  useEffect(() => {
    void loadLeaderboard(false);
    const interval = setInterval(() => void loadLeaderboard(true), 30000);

    void (async () => {
      try {
        const res = await fetch("/api/feed");
        if (res.ok) {
          const d = (await res.json()) as { recentTxs?: FeedTx[] };
          if (d.recentTxs) setFeedTxs(d.recentTxs);
        }
      } catch {
        // non-fatal
      }
    })();

    return () => clearInterval(interval);
  }, []);

  const filteredLeaderboard = useMemo(() => {
    let rows = [...leaderboard];
    if (lbFilter === "PUMP") rows = rows.filter((r) => r.isPump || r.tokenMint.endsWith("pump"));
    else if (lbFilter === "HOT1H") rows = rows.filter((r) => r.heatingUp || (r.fees1hUsd ?? 0) >= 30);
    else if (lbFilter === "WIDE") rows = rows.filter((r) => r.binStep >= 80);

    rows.sort((a, b) => {
      switch (lbSort) {
        case "fees1h":
          return (b.fees1hUsd ?? 0) - (a.fees1hUsd ?? 0);
        case "fees24h":
          return b.fees24hUsd - a.fees24hUsd;
        case "vol24h":
          return b.volume24hUsd - a.volume24hUsd;
        case "tvl":
          return b.tvlUsd - a.tvlUsd;
        case "yield":
        default:
          return b.dailyYieldPct - a.dailyYieldPct || b.fees24hUsd - a.fees24hUsd;
      }
    });
    return rows.slice(0, 20);
  }, [leaderboard, lbFilter, lbSort]);

  const runCoinScan = async (rawQuery: string) => {
    const q = rawQuery.trim();
    if (!q) return;
    setScanLoading(true);
    setScanError(null);
    try {
      const res = await fetch(`/api/scan?query=${encodeURIComponent(q)}`);
      const json = (await res.json()) as {
        solPriceUsd?: number;
        pool?: ScannedPool;
        error?: string;
      };
      if (!res.ok || !json.pool) {
        throw new Error(json.error || `Token scan failed (${res.status})`);
      }
      if (json.solPriceUsd) setSolPriceUsd(json.solPriceUsd);
      setActivePool(json.pool);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : "Could not scan coin");
    } finally {
      setScanLoading(false);
    }
  };

  const runWalletLookup = async (rawAddress: string) => {
    const addr = rawAddress.trim();
    if (!addr) {
      setLookupData(null);
      setLookupError(null);
      return;
    }
    setLookupLoading(true);
    setLookupError(null);
    try {
      const res = await fetch(`/api/wallet?address=${encodeURIComponent(addr)}`);
      const json = (await res.json()) as WalletLookupResult & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || `Lookup failed (${res.status})`);
      }
      setLookupData(json);
    } catch (err) {
      setLookupData(null);
      setLookupError(err instanceof Error ? err.message : "Could not fetch positions");
    } finally {
      setLookupLoading(false);
    }
  };

  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("wallet");
    if (param && param.trim().length >= 32) {
      setWalletInput(param.trim());
      void runWalletLookup(param.trim());
    }
  }, []);

  // Computed live SOL fee estimate for scanned coin + chosen SOL size + strategy
  const scanEstimate = useMemo(() => {
    if (!activePool || !activePool.hasDlmmPool) return null;
    const factor = STRATEGY_YIELD_FACTOR[selectedStrategy];
    const effectiveDailyPct = Math.min(95, activePool.dailyYieldPct * factor);
    const est24hSol = scanSol * (effectiveDailyPct / 100);
    const est7dSol = est24hSol * 7;
    const est24hUsd = est24hSol * solPriceUsd;
    const estApr = effectiveDailyPct * 365;
    return {
      effectiveDailyPct,
      est24hSol,
      est7dSol,
      est24hUsd,
      estApr,
    };
  }, [activePool, scanSol, selectedStrategy, solPriceUsd]);

  const openPoolFlexCard = async (
    pool: ScannedPool,
    solAmt = scanSol,
    stratId: StrategyId = selectedStrategy
  ) => {
    if (!pool.hasDlmmPool) return;
    setFlexGenerating(true);
    try {
      const factor = STRATEGY_YIELD_FACTOR[stratId];
      const effectiveDailyPct = Math.min(95, pool.dailyYieldPct * factor);
      const est24hSol = solAmt * (effectiveDailyPct / 100);
      const est7dSol = est24hSol * 7;
      const estApr = effectiveDailyPct * 365;
      const spec: FlexCardSpec = {
        mode: "SIMULATOR",
        tokenSymbol: pool.tokenSymbol,
        tokenName: pool.tokenName,
        tokenImage: pool.tokenImage,
        strategyId: stratId,
        headlineValue: `+${est24hSol.toFixed(est24hSol >= 1 ? 2 : 3)} SOL`,
        headlineLabel: "EST. 24H METEORA SOL SWAP FEES",
        subHighlight: `${solAmt} SOL ZAP  ·  ${effectiveDailyPct.toFixed(2)}% / DAY  ·  ${Math.round(estApr).toLocaleString()}% APR`,
        stats: [
          {
            label: "24H POOL FEES",
            value: fmtUsd(pool.fees24hUsd),
            accent: "green",
          },
          {
            label: "7D PROJECTION",
            value: `+${est7dSol.toFixed(2)} SOL`,
            accent: "orange",
          },
          {
            label: "METEORA BIN STEP",
            value: `${pool.binStep} BPS`,
            accent: "white",
          },
        ],
        footerLeft: `METEORA DLMM · ${pool.poolName || pool.tokenSymbol + "-SOL"}`,
      };
      const dataUrl = await renderFlexCardDataUrl(spec);
      setFlexModal({ dataUrl, spec });
    } finally {
      setFlexGenerating(false);
    }
  };

  const openScannerFlexCard = async () => {
    if (!activePool || !scanEstimate) return;
    await openPoolFlexCard(activePool, scanSol, selectedStrategy);
  };

  const openPositionFlexCard = async (pos: LiveVaultPosition) => {
    setFlexGenerating(true);
    try {
      const totalSol = pos.claimedFeeSol + pos.pendingFeeSol;
      const spec: FlexCardSpec = {
        mode: "LIVE_POSITION",
        tokenSymbol: pos.tokenSymbol,
        tokenName: pos.tokenName,
        tokenImage: pos.tokenImage,
        strategyId: pos.strategyId,
        headlineValue: `+${totalSol.toFixed(4)} SOL`,
        headlineLabel: "LIVE ON-CHAIN SOL FEES FARMED",
        subHighlight: `${pos.rangeStatus.replace("_", " ")}  ·  ${pos.apr24h != null ? `${pos.apr24h.toFixed(0)}% LIVE 24H APR` : "METEORA DLMM ACTIVE"}`,
        stats: [
          {
            label: "CLAIMED FEES",
            value: `${pos.claimedFeeSol.toFixed(4)} SOL`,
            accent: "green",
          },
          {
            label: "PENDING FEES",
            value: `${pos.pendingFeeSol.toFixed(4)} SOL`,
            accent: "orange",
          },
          {
            label: "BIN RANGE",
            value:
              pos.lowerBinId != null && pos.upperBinId != null
                ? `${pos.upperBinId - pos.lowerBinId + 1} BINS`
                : "69 BINS",
            accent: "white",
          },
        ],
        footerLeft: `PINOCCHIO VAULT PDA · ${shortAddr(pos.vaultPda, 6, 6)}`,
      };
      const dataUrl = await renderFlexCardDataUrl(spec);
      setFlexModal({ dataUrl, spec });
    } finally {
      setFlexGenerating(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#040405] text-[#F4F3EF] relative overflow-x-hidden">
      {/* FLEX CARD MODAL */}
      {flexModal && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
          onClick={() => setFlexModal(null)}
        >
          <div
            className="w-full max-w-3xl bg-[#0B0B0D] border border-white/15 rounded-2xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-white/10 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-mono-tabular uppercase tracking-wider">
                <span className="w-2 h-2 rounded-full bg-[#00E58A]" />
                <span className="font-bold">ZAPLABS FLEX CARD</span>
                <span className="text-neutral-500">· 1200×675 PNG</span>
              </div>
              <button
                type="button"
                onClick={() => setFlexModal(null)}
                className="p-1.5 text-neutral-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 bg-black">
              <img
                src={flexModal.dataUrl}
                alt="ZapLabs Flex Card"
                className="w-full aspect-video rounded-lg border border-white/10 block"
              />
            </div>
            <div className="px-5 py-4 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs font-mono-tabular text-neutral-400">
                Save PNG &amp; drop straight into your X post.
              </div>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void downloadFlexCard(flexModal.spec)}
                  className="px-4 py-2 rounded-lg bg-[#FF4D00] hover:bg-[#ff6521] text-white text-xs font-mono-tabular font-bold uppercase inline-flex items-center gap-2 cursor-pointer transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download PNG</span>
                </button>
                <a
                  href={`https://x.com/intent/tweet?text=${encodeURIComponent(
                    flexModal.spec.mode === "SIMULATOR"
                      ? `$${flexModal.spec.tokenSymbol} is printing ${flexModal.spec.headlineValue} in 24h Meteora swap fees via ${STRATEGIES[flexModal.spec.strategyId].handle} inside Pump.fun (zero wallet connect)\n\ncheck your coin -> https://www.zaplabs.fun`
                      : `farming ${flexModal.spec.headlineValue} live on $${flexModal.spec.tokenSymbol} via ${STRATEGIES[flexModal.spec.strategyId].handle} straight inside Pump.fun\n\nhttps://www.zaplabs.fun`
                  )}`}
                  target="_blank"
                  rel="noreferrer"
                  className="px-4 py-2 rounded-lg bg-white text-black hover:bg-neutral-200 text-xs font-mono-tabular font-bold uppercase inline-flex items-center gap-1.5 transition-colors"
                >
                  <span>Post on X</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* LIVE MAINNET PULSE TAPE */}
      <div className="border-b border-white/8 bg-[#08080A] text-[11px] font-mono-tabular">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-9 flex items-center justify-between gap-4 overflow-x-auto no-scrollbar">
          <div className="flex items-center gap-3 shrink-0">
            <span className="inline-flex items-center gap-1.5 text-[#00E58A] font-bold">
              <span className="w-1.5 h-1.5 rounded-full bg-[#00E58A] animate-pulse" />
              MAINNET VAULT LIVE
            </span>
            <span className="text-neutral-600">|</span>
            <button
              type="button"
              onClick={() => onCopy(PROTOCOL_GUARDRAILS.tokenMint, "Copied official CA")}
              className="inline-flex items-center gap-1.5 text-neutral-300 hover:text-[#FF550E] transition-colors cursor-pointer"
            >
              <span className="text-[#FF550E] font-bold">CA</span>
              <span>{shortAddr(PROTOCOL_GUARDRAILS.tokenMint, 6, 6)}</span>
              <Copy className="w-3 h-3 opacity-60" />
            </button>
          </div>

          <div className="flex items-center gap-3 shrink-0 text-neutral-400">
            {feedTxs.length > 0 ? (
              <>
                <span className="text-neutral-500 hidden md:inline">RECENT VAULT TXS:</span>
                {feedTxs.slice(0, 3).map((tx) => (
                  <a
                    key={tx.signature}
                    href={`https://solscan.io/tx/${tx.signature}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-neutral-300 hover:text-[#00E58A] transition-colors"
                  >
                    <span>{tx.signature.slice(0, 6)}…</span>
                    <span className="text-neutral-500">{fmtAgo(tx.blockTime)}</span>
                    <ArrowUpRight className="w-2.5 h-2.5" />
                  </a>
                ))}
              </>
            ) : (
              <a
                href={`https://solscan.io/account/${PROTOCOL_GUARDRAILS.vaultProgramId}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 hover:text-[#FF550E]"
              >
                <span>PROGRAM {shortAddr(PROTOCOL_GUARDRAILS.vaultProgramId, 5, 5)}</span>
                <ArrowUpRight className="w-3 h-3" />
              </a>
            )}
          </div>
        </div>
      </div>

      {/* STICKY OBSIDIAN GLASS HEADER */}
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#050506]/85 backdrop-blur-xl">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <a href="#top" className="flex items-center gap-2.5 shrink-0">
            <img
              src="/brand/x-icon-prism.png"
              alt="ZapLabs"
              className="w-8 h-8 rounded-lg border border-white/15 bg-black"
            />
            <span className="font-display font-bold text-base tracking-tight uppercase">
              ZAPLABS
            </span>
          </a>

          <nav className="hidden md:flex items-center gap-7 text-[11px] font-mono-tabular uppercase tracking-wider text-neutral-400">
            <a href="#printers" className="text-[#00E58A] font-bold hover:opacity-80">
              Fee Printers
            </a>
            <a href="#scanner" className="hover:text-white transition-colors">
              Scan CA
            </a>
            <a href="#track" className="hover:text-white transition-colors">
              Track LP
            </a>
            <a href="#handles" className="hover:text-white transition-colors">
              Strategies
            </a>
            <a href="#faq" className="hover:text-white transition-colors">
              FAQ
            </a>
            <a
              href="https://github.com/legend-2134/zaplabs"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 hover:text-white transition-colors"
            >
              <span>GitHub</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <a
              href={`https://pump.fun/coin/${PROTOCOL_GUARDRAILS.tokenMint}`}
              target="_blank"
              rel="noreferrer"
              className="hidden sm:inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-white/12 bg-white/[0.03] hover:border-[#FF4D00] text-[11px] font-mono-tabular font-bold uppercase transition-colors"
            >
              <span>PUMP.FUN</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
            <button
              type="button"
              onClick={() => onCopy(activeMeta.handle, `Copied ${activeMeta.handle}`)}
              className="px-3.5 py-2 rounded-lg text-[11px] font-mono-tabular uppercase font-bold bg-[#FF4D00] text-white hover:bg-[#ff6521] transition-colors inline-flex items-center gap-1.5 cursor-pointer shadow-[0_0_24px_rgba(255,77,0,0.35)]"
            >
              <Copy className="w-3 h-3" />
              <span>{activeMeta.handle}</span>
            </button>
          </div>
        </div>
      </header>

      {/* OBSIDIAN CINEMA HERO */}
      <section id="top" className="relative border-b border-white/10 overflow-hidden">
        {/* Seamless looping Veo 3.1 crystal obsidian monolith background */}
        <div className="absolute inset-0 pointer-events-none select-none overflow-hidden">
          <video
            autoPlay
            loop
            muted
            playsInline
            poster="/brand/x-banner-monolith-clean.png"
            className="w-full h-full object-cover object-right opacity-55 scale-105"
          >
            <source src="/brand/hero-monolith-loop.mp4" type="video/mp4" />
          </video>
          <div className="absolute inset-0 bg-gradient-to-r from-[#040405] via-[#040405]/85 to-[#040405]/25" />
          <div className="absolute inset-0 bg-gradient-to-t from-[#040405] via-transparent to-[#040405]/60" />
        </div>

        <div className="relative max-w-6xl mx-auto px-4 sm:px-6 py-14 sm:py-20 space-y-12">
          <div className="max-w-2xl space-y-6">
            <div className="inline-flex flex-wrap items-center gap-2.5 text-[11px] font-mono-tabular uppercase tracking-widest">
              <span className="px-2.5 py-1 rounded bg-[#FF4D00]/15 border border-[#FF4D00]/45 text-[#FF6521] font-bold">
                1-SEND METEORA DLMM
              </span>
              <span className="text-neutral-400">ZERO WALLET CONNECT · PUMP.FUN NATIVE</span>
            </div>

            <h1 className="font-display text-4xl sm:text-6xl lg:text-[66px] font-bold tracking-[-0.035em] leading-[0.95]">
              Send a coin on Pump.fun.
              <br />
              <span className="text-[#FF550E]">Print Meteora SOL fees.</span>
            </h1>

            <p className="text-sm sm:text-base text-neutral-300/85 leading-relaxed max-w-xl">
              No dApp browser, no Phantom connect, no bin math. Send{" "}
              <strong className="text-white">0.25+ SOL</strong> of any graduated coin to{" "}
              <span className="font-mono-tabular text-[#FF6521]">@zaplp</span>,{" "}
              <span className="font-mono-tabular text-[#FF982A]">@uponlylp</span>, or{" "}
              <span className="font-mono-tabular text-[#00E58A]">@wicklp</span> — we open an
              isolated 69-bin Meteora LP in your own on-chain Pinocchio vault and bounce a tiny{" "}
              <span className="font-mono-tabular text-white">~0.008 SOL</span> bookmark back to
              control it.
            </p>

            {/* Primary Action + Official CA Bar */}
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <a
                href="#scanner"
                className="px-5 py-3 rounded-lg bg-[#FF4D00] hover:bg-[#ff6521] text-white text-xs font-mono-tabular font-bold uppercase tracking-wider inline-flex items-center gap-2 shadow-[0_0_30px_rgba(255,77,0,0.4)] transition-all"
              >
                <Flame className="w-4 h-4" />
                <span>Scan Any Coin's SOL Fees</span>
              </a>
              <button
                type="button"
                onClick={() => onCopy(PROTOCOL_GUARDRAILS.tokenMint, "Copied official CA")}
                className="px-4 py-3 rounded-lg bg-black/75 border border-white/15 hover:border-[#FF550E] text-xs font-mono-tabular inline-flex items-center gap-2 cursor-pointer backdrop-blur-md transition-colors"
              >
                <span className="text-[#FF550E] font-bold">CA</span>
                <span className="hidden sm:inline text-neutral-200">
                  {PROTOCOL_GUARDRAILS.tokenMint}
                </span>
                <span className="sm:hidden text-neutral-200">
                  {shortAddr(PROTOCOL_GUARDRAILS.tokenMint, 8, 8)}
                </span>
                <Copy className="w-3.5 h-3.5 text-neutral-400" />
              </button>
            </div>
          </div>

          {/* 3-Step Obsidian Glass Flow Strip */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              {
                n: "01",
                accent: "text-[#FF550E]",
                title: "Send coin inside Pump.fun",
                body: "Tap Send on any graduated coin to @zaplp, @uponlylp, or @wicklp (0.25+ SOL). Missing DLMM pools auto-deploy at 0.50+ SOL.",
              },
              {
                n: "02",
                accent: "text-white",
                title: "Keep your tiny bookmark",
                body: "~0.008 SOL of your coin bounces straight back to your wallet. That slice is your zero-UI remote control (50x / -99% safe).",
              },
              {
                n: "03",
                accent: "text-[#00E58A]",
                title: "50% claim · Max exit",
                body: "Tap 50% Send back anytime to beam 100% of your SOL swap fees straight to your wallet. Tap Max to close & pull everything out.",
              },
            ].map((step) => (
              <div
                key={step.n}
                className="p-5 sm:p-6 rounded-xl bg-[#0A0A0C]/85 border border-white/10 backdrop-blur-md space-y-2"
              >
                <div className={`text-[11px] font-mono-tabular font-bold ${step.accent}`}>
                  STEP {step.n}
                </div>
                <div className="font-display font-bold text-lg tracking-tight">{step.title}</div>
                <p className="text-xs sm:text-sm leading-relaxed text-neutral-400">{step.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <main className="max-w-6xl mx-auto px-4 sm:px-6">
        {/* TOP-20 PUMP.FUN & SOLANA METEORA FEE-PRINTERS LEADERBOARD */}
        <section id="printers" className="py-14 border-b border-white/10 scroll-mt-16 space-y-6">
          <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-2 text-[11px] font-mono-tabular uppercase tracking-widest text-[#00E58A] font-bold">
                <span className="w-2 h-2 rounded-full bg-[#00E58A] animate-pulse" />
                <span>LIVE METEORA DLMM FEE-PRINTERS LEADERBOARD</span>
              </div>
              <h2 className="font-display text-2xl sm:text-4xl font-bold tracking-tight">
                Top Pump.fun &amp; meme pools printing SOL right now.
              </h2>
              <p className="text-xs sm:text-sm text-neutral-400 max-w-2xl">
                Real-time Solana memecoin Meteora DLMM pools ranked by daily SOL fee yield (stocks &amp;
                stables stripped). Tap any row to scan, generate a Flex Card, or copy{" "}
                <span className="font-mono-tabular text-[#FF6521]">{activeMeta.handle}</span> to zap
                straight inside Pump.fun.
              </p>
            </div>

            <div className="flex items-center gap-2.5 text-[11px] font-mono-tabular text-neutral-400 shrink-0">
              {lbUpdatedAt && (
                <span className="hidden sm:inline text-neutral-500">
                  AUTO-SYNC 30S
                </span>
              )}
              <button
                type="button"
                onClick={() => void loadLeaderboard(false)}
                disabled={lbLoading}
                className="px-3 py-2 rounded-lg border border-white/12 bg-[#0B0B0D] hover:border-[#00E58A] text-neutral-200 inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${lbLoading ? "animate-spin text-[#00E58A]" : ""}`} />
                <span>REFRESH</span>
              </button>
            </div>
          </div>

          {/* Filter & Sort Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "ALL", label: "ALL MEMES" },
                  { id: "PUMP", label: "PUMP.FUN ONLY" },
                  { id: "HOT1H", label: "HEATING UP (1H)" },
                  { id: "WIDE", label: "WIDE >= 80 BPS" },
                ] as Array<{ id: LeaderboardFilter; label: string }>
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setLbFilter(f.id)}
                  className={`px-3 py-1.5 rounded-lg text-[11px] font-mono-tabular font-bold border transition-colors cursor-pointer ${
                    lbFilter === f.id
                      ? "bg-[#FF4D00] border-[#FF4D00] text-white"
                      : "bg-[#0B0B0D] border-white/10 text-neutral-400 hover:border-white/25 hover:text-white"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono-tabular">
              <span className="text-neutral-500 mr-1">SORT:</span>
              {(
                [
                  { id: "yield", label: "24H YIELD" },
                  { id: "fees1h", label: "1H FEES" },
                  { id: "fees24h", label: "24H FEES" },
                  { id: "vol24h", label: "24H VOL" },
                  { id: "tvl", label: "TVL" },
                ] as Array<{ id: LeaderboardSort; label: string }>
              ).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setLbSort(s.id)}
                  className={`px-2.5 py-1.5 rounded-md border transition-colors cursor-pointer ${
                    lbSort === s.id
                      ? "bg-white text-black border-white font-bold"
                      : "bg-[#0B0B0D] text-neutral-400 border-white/10 hover:border-white/25"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          {/* Obsidian Live Leaderboard Table */}
          <div className="rounded-2xl border border-white/12 bg-[#09090B] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-white/10 bg-[#0D0D10] text-[10px] font-mono-tabular uppercase tracking-wider text-neutral-500">
                    <th className="py-3.5 pl-4 pr-2 w-10">#</th>
                    <th className="py-3.5 px-3">TOKEN / POOL</th>
                    <th className="py-3.5 px-3 text-right">24H YIELD</th>
                    <th className="py-3.5 px-3 text-right">1H FEES</th>
                    <th className="py-3.5 px-3 text-right">24H FEES</th>
                    <th className="py-3.5 px-3 text-right hidden sm:table-cell">24H VOL</th>
                    <th className="py-3.5 px-3 text-right hidden md:table-cell">TVL</th>
                    <th className="py-3.5 pl-3 pr-4 text-right">ACTIONS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06] text-xs font-mono-tabular">
                  {filteredLeaderboard.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-neutral-500">
                        {lbLoading
                          ? "Scanning live Meteora DLMM pools..."
                          : "No pools matched this filter right now. Switch filter or paste any CA below."}
                      </td>
                    </tr>
                  ) : (
                    filteredLeaderboard.map((row, idx) => {
                      const est10Sol = 10 * (row.dailyYieldPct / 100);
                      const isSelected = activePool?.tokenMint === row.tokenMint;
                      return (
                        <tr
                          key={row.tokenMint}
                          onClick={() => {
                            setActivePool(row);
                            setScanInput(row.tokenSymbol);
                            setScanError(null);
                          }}
                          className={`cursor-pointer transition-colors ${
                            isSelected ? "bg-[#FF4D00]/[0.08]" : "hover:bg-white/[0.03]"
                          }`}
                        >
                          <td className="py-3.5 pl-4 pr-2 text-neutral-500 font-bold">
                            {String(idx + 1).padStart(2, "0")}
                          </td>

                          <td className="py-3.5 px-3">
                            <div className="flex items-center gap-2.5 min-w-[165px]">
                              {row.tokenImage ? (
                                <img
                                  src={row.tokenImage}
                                  alt={row.tokenSymbol}
                                  className="w-8 h-8 rounded-full border border-white/15 bg-black object-cover shrink-0"
                                />
                              ) : (
                                <div className="w-8 h-8 rounded-full border border-white/15 bg-white/5 flex items-center justify-center text-[10px] font-bold shrink-0">
                                  {row.tokenSymbol.slice(0, 3)}
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-display font-bold text-sm text-white truncate max-w-[110px]">
                                    ${row.tokenSymbol}
                                  </span>
                                  {(row.isPump || row.tokenMint.endsWith("pump")) && (
                                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-[#00E58A]/12 text-[#00E58A]">
                                      PUMP
                                    </span>
                                  )}
                                  {row.heatingUp && (
                                    <span
                                      className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-[#FF4D00]/20 text-[#FF6521] inline-flex items-center gap-0.5"
                                      title="1h fee rate surging above 24h average"
                                    >
                                      <Flame className="w-2.5 h-2.5" />
                                      HOT
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10px] text-neutral-500 flex items-center gap-1.5 mt-0.5">
                                  <span>{row.binStep}bps</span>
                                  {row.priceChange24h != null && (
                                    <span
                                      className={
                                        row.priceChange24h >= 0
                                          ? "text-[#00E58A]/80"
                                          : "text-red-400/80"
                                      }
                                    >
                                      {row.priceChange24h >= 0 ? "+" : ""}
                                      {row.priceChange24h.toFixed(0)}%
                                    </span>
                                  )}
                                  {row.poolAddress && (
                                    <a
                                      href={`https://app.meteora.ag/dlmm/${row.poolAddress}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      onClick={(e) => e.stopPropagation()}
                                      className="hover:text-[#FF550E] inline-flex items-center"
                                      title="Open pool on Meteora"
                                    >
                                      <ArrowUpRight className="w-2.5 h-2.5" />
                                    </a>
                                  )}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="py-3.5 px-3 text-right">
                            <div className="text-sm font-bold text-[#00E58A]">
                              {row.dailyYieldPct.toFixed(2)}%/d
                            </div>
                            <div className="text-[10px] text-neutral-500">
                              +{est10Sol.toFixed(2)} SOL / 10 SOL
                            </div>
                          </td>

                          <td className="py-3.5 px-3 text-right">
                            <span
                              className={
                                row.heatingUp
                                  ? "text-[#FF6521] font-bold"
                                  : "text-neutral-300"
                              }
                            >
                              {fmtUsd(row.fees1hUsd ?? 0)}
                            </span>
                          </td>

                          <td className="py-3.5 px-3 text-right font-bold text-white">
                            {fmtUsd(row.fees24hUsd)}
                          </td>

                          <td className="py-3.5 px-3 text-right text-neutral-300 hidden sm:table-cell">
                            {fmtUsd(row.volume24hUsd)}
                          </td>

                          <td className="py-3.5 px-3 text-right text-neutral-400 hidden md:table-cell">
                            {fmtUsd(row.tvlUsd)}
                          </td>

                          <td className="py-3.5 pl-3 pr-4 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onCopy(row.tokenMint, `Copied $${row.tokenSymbol} CA`);
                                }}
                                className="px-2 py-1.5 rounded-md border border-white/12 bg-black/50 hover:border-[#00E58A] text-neutral-300 hover:text-white text-[10px] font-bold uppercase inline-flex items-center gap-1 cursor-pointer transition-colors"
                                title={`Copy $${row.tokenSymbol} CA (${row.tokenMint})`}
                              >
                                <Copy className="w-2.5 h-2.5" />
                                <span>CA</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openPoolFlexCard(row, 10, selectedStrategy);
                                }}
                                className="px-2.5 py-1.5 rounded-md bg-white/10 hover:bg-white text-white hover:text-black text-[10px] font-bold uppercase inline-flex items-center gap-1 cursor-pointer transition-colors"
                                title="Generate 1200×675 Flex Card"
                              >
                                <Sparkles className="w-2.5 h-2.5" />
                                <span>FLEX</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onCopy(
                                    activeMeta.handle,
                                    `Copied ${activeMeta.handle} — send $${row.tokenSymbol} in Pump.fun`
                                  );
                                }}
                                className="px-2.5 py-1.5 rounded-md bg-[#FF4D00] hover:bg-[#ff6521] text-white text-[10px] font-bold uppercase cursor-pointer transition-colors"
                                title={`Copy ${activeMeta.handle} to zap $${row.tokenSymbol}`}
                              >
                                ZAP
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* LIVE MEMECOIN METEORA FEE SCANNER + FLEX CARD GENERATOR */}
        <section id="scanner" className="py-14 border-b border-white/10 scroll-mt-16 space-y-6">
          <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-5">
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-2 text-[11px] font-mono-tabular uppercase tracking-widest text-[#00E58A] font-bold">
                <Zap className="w-3.5 h-3.5" />
                <span>LIVE METEORA DLMM FEE SCANNER</span>
              </div>
              <h2 className="font-display text-2xl sm:text-4xl font-bold tracking-tight">
                See what your bag prints in SOL fees.
              </h2>
              <p className="text-xs sm:text-sm text-neutral-400 max-w-xl">
                Paste any Solana / Pump.fun CA or tap a live pool below — real 24h Meteora DLMM
                volume &amp; fee yields, plus instant shareable Flex Cards.
              </p>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runCoinScan(scanInput);
              }}
              className="flex items-stretch rounded-xl border border-white/15 bg-[#0B0B0D] focus-within:border-[#FF550E] w-full lg:w-[460px] overflow-hidden transition-colors"
            >
              <div className="pl-3.5 flex items-center text-neutral-500">
                <Search className="w-4 h-4" />
              </div>
              <input
                type="text"
                value={scanInput}
                onChange={(e) => setScanInput(e.target.value)}
                placeholder="Paste any Solana CA or symbol (e.g. Fartcoin)..."
                spellCheck={false}
                className="flex-1 px-3 py-3 text-xs font-mono-tabular bg-transparent outline-none min-w-0 text-white placeholder:text-neutral-500"
              />
              <button
                type="submit"
                disabled={scanLoading}
                className="px-5 text-[11px] font-mono-tabular font-bold uppercase bg-[#FF4D00] text-white hover:bg-[#ff6521] disabled:opacity-60 transition-colors cursor-pointer shrink-0 inline-flex items-center gap-1.5"
              >
                {scanLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "SCAN"}
              </button>
            </form>
          </div>

          {/* Live Hot Meteora Fee Printers Quick Pills */}
          {hotPools.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[10px] font-mono-tabular uppercase tracking-widest text-neutral-500 mr-1">
                LIVE HOT POOLS:
              </span>
              {hotPools.map((hp) => {
                const isSelected = activePool?.tokenMint === hp.tokenMint;
                return (
                  <button
                    key={hp.tokenMint}
                    type="button"
                    onClick={() => {
                      setActivePool(hp);
                      setScanInput(hp.tokenSymbol);
                      setScanError(null);
                    }}
                    className={`px-3 py-1.5 rounded-lg text-[11px] font-mono-tabular inline-flex items-center gap-2 border transition-all cursor-pointer ${
                      isSelected
                        ? "border-[#FF550E] bg-[#FF4D00]/15 text-white font-bold"
                        : "border-white/10 bg-[#0B0B0D] text-neutral-300 hover:border-white/25"
                    }`}
                  >
                    {hp.tokenImage && (
                      <img
                        src={hp.tokenImage}
                        alt={hp.tokenSymbol}
                        className="w-4 h-4 rounded-full object-cover"
                      />
                    )}
                    <span>${hp.tokenSymbol}</span>
                    <span className="text-[#00E58A] font-bold">
                      {hp.dailyYieldPct.toFixed(1)}%/d
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {scanError && (
            <div className="p-4 rounded-xl border border-[#FF4D00]/40 bg-[#FF4D00]/10 text-xs font-mono-tabular text-[#FF6521]">
              {scanError}
            </div>
          )}

          {/* Scanned Coin Live Fee Terminal Card */}
          {activePool && (
            <div className="rounded-2xl border border-white/12 bg-gradient-to-br from-[#0D0D10] via-[#09090B] to-[#060607] p-6 sm:p-8 relative overflow-hidden">
              {/* Ambient glow */}
              <div className="absolute -right-24 -top-24 w-80 h-80 rounded-full bg-[#FF4D00]/10 blur-3xl pointer-events-none" />
              <div className="absolute -left-24 -bottom-24 w-72 h-72 rounded-full bg-[#00E58A]/8 blur-3xl pointer-events-none" />

              <div className="relative grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
                {/* Left 7 cols: Coin + Controls + Giant SOL Fee Output */}
                <div className="lg:col-span-7 space-y-6">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3.5">
                      {activePool.tokenImage ? (
                        <img
                          src={activePool.tokenImage}
                          alt={activePool.tokenSymbol}
                          className="w-12 h-12 rounded-full border border-white/15 bg-black object-cover"
                        />
                      ) : (
                        <div className="w-12 h-12 rounded-full border border-white/15 bg-white/5 flex items-center justify-center font-mono-tabular font-bold text-sm">
                          {activePool.tokenSymbol.slice(0, 3)}
                        </div>
                      )}
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-display text-2xl font-bold tracking-tight">
                            ${activePool.tokenSymbol}
                          </span>
                          <span className="px-2 py-0.5 rounded text-[10px] font-mono-tabular font-bold bg-white/8 text-neutral-300">
                            {activePool.binStep} BPS
                          </span>
                          {activePool.hasDlmmPool ? (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono-tabular font-bold bg-[#00E58A]/12 text-[#00E58A]">
                              METEORA LIVE
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono-tabular font-bold bg-[#FF4D00]/15 text-[#FF6521]">
                              AUTO-DEPLOY READY
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-mono-tabular text-neutral-400 mt-0.5">
                          {activePool.poolName} · 24h Vol {fmtUsd(activePool.volume24hUsd)}
                          {activePool.tvlUsd > 0 && ` · TVL ${fmtUsd(activePool.tvlUsd)}`}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          onCopy(activePool.tokenMint, `Copied $${activePool.tokenSymbol} CA`)
                        }
                        className="px-2.5 py-1.5 rounded-md border border-white/12 bg-black/50 hover:border-[#00E58A] text-[11px] font-mono-tabular text-neutral-300 hover:text-white inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                        title={activePool.tokenMint}
                      >
                        <Copy className="w-3 h-3 text-[#00E58A]" />
                        <span>{shortAddr(activePool.tokenMint, 4, 4)}</span>
                      </button>
                      {activePool.poolAddress && (
                        <a
                          href={`https://app.meteora.ag/dlmm/${activePool.poolAddress}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[11px] font-mono-tabular text-neutral-400 hover:text-[#FF550E] inline-flex items-center gap-1"
                        >
                          <span>METEORA</span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </a>
                      )}
                    </div>
                  </div>

                  {/* SOL Deposit Size + Strategy Toggles */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <div className="text-[10px] font-mono-tabular uppercase tracking-widest text-neutral-500">
                        ZAP SIZE (SOL)
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {[0.5, 2, 5, 10, 25].map((amt) => (
                          <button
                            key={amt}
                            type="button"
                            onClick={() => setScanSol(amt)}
                            className={`px-3 py-1.5 rounded-lg text-xs font-mono-tabular font-bold border transition-colors cursor-pointer ${
                              scanSol === amt
                                ? "bg-white text-black border-white"
                                : "bg-black/50 text-neutral-300 border-white/12 hover:border-white/30"
                            }`}
                          >
                            {amt} SOL
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="text-[10px] font-mono-tabular uppercase tracking-widest text-neutral-500">
                        STRATEGY HANDLE
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(["BALANCED", "UPONLY", "WICK"] as StrategyId[]).map((sid) => {
                          const s = STRATEGIES[sid];
                          const active = selectedStrategy === sid;
                          return (
                            <button
                              key={sid}
                              type="button"
                              onClick={() => onSelectStrategy(sid)}
                              className={`px-3 py-1.5 rounded-lg text-xs font-mono-tabular font-bold border transition-colors cursor-pointer ${
                                active
                                  ? "bg-[#FF4D00] text-white border-[#FF4D00]"
                                  : "bg-black/50 text-neutral-300 border-white/12 hover:border-white/30"
                              }`}
                            >
                              {s.handle}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {/* Result Hero Readout */}
                  {activePool.hasDlmmPool && scanEstimate ? (
                    <div className="p-5 rounded-xl bg-black/65 border border-white/10 space-y-4">
                      <div className="flex flex-wrap items-baseline justify-between gap-4">
                        <div>
                          <div className="text-[10px] font-mono-tabular uppercase tracking-widest text-neutral-500">
                            EST. 24H SOL SWAP FEES ({activeMeta.handle.toUpperCase()})
                          </div>
                          <div className="font-display text-4xl sm:text-5xl font-bold text-[#00E58A] tracking-tight mt-1">
                            +{scanEstimate.est24hSol.toFixed(scanEstimate.est24hSol >= 1 ? 2 : 3)}{" "}
                            SOL
                            <span className="text-base sm:text-lg font-mono-tabular font-normal text-neutral-400 ml-2.5">
                              ({fmtUsd(scanEstimate.est24hUsd)}/day)
                            </span>
                          </div>
                        </div>
                        <div className="text-right font-mono-tabular">
                          <div className="text-[10px] text-neutral-500 uppercase">LIVE 24H APR</div>
                          <div className="text-xl font-bold text-[#FF6521]">
                            {Math.round(scanEstimate.estApr).toLocaleString()}%
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-3 pt-3 border-t border-white/10 text-xs font-mono-tabular">
                        <div>
                          <div className="text-[10px] text-neutral-500">POOL 24H FEES</div>
                          <div className="font-bold text-white mt-0.5">
                            {fmtUsd(activePool.fees24hUsd)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-neutral-500">7D ESTIMATE</div>
                          <div className="font-bold text-[#00E58A] mt-0.5">
                            +{scanEstimate.est7dSol.toFixed(2)} SOL
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-neutral-500">DYNAMIC FEE</div>
                          <div className="font-bold text-white mt-0.5">
                            {activePool.dynamicFeePct.toFixed(2)}%
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="p-5 rounded-xl bg-[#FF4D00]/10 border border-[#FF4D00]/35 space-y-2">
                      <div className="text-xs font-mono-tabular font-bold uppercase text-[#FF6521]">
                        NO METEORA DLMM POOL DEPLOYED YET
                      </div>
                      <p className="text-sm text-neutral-200 leading-relaxed">
                        Send <strong>0.50+ SOL</strong> of <strong>${activePool.tokenSymbol}</strong>{" "}
                        to <span className="font-mono-tabular text-[#FF6521]">{activeMeta.handle}</span>{" "}
                        inside Pump.fun and ZapLabs will automatically birth a fresh{" "}
                        <span className="font-mono-tabular">100-bps</span> Meteora DLMM pool and
                        open your 69-bin LP in one transaction.
                      </p>
                    </div>
                  )}

                  {/* Action Buttons */}
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() =>
                        onCopy(
                          activeMeta.handle,
                          `Copied ${activeMeta.handle} — send $${activePool.tokenSymbol} inside Pump.fun`
                        )
                      }
                      className="px-5 py-3 rounded-lg bg-[#FF4D00] hover:bg-[#ff6521] text-white text-xs font-mono-tabular font-bold uppercase inline-flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy {activeMeta.handle} &amp; Zap ${activePool.tokenSymbol}</span>
                    </button>

                    {activePool.hasDlmmPool && scanEstimate && (
                      <button
                        type="button"
                        disabled={flexGenerating}
                        onClick={() => void openScannerFlexCard()}
                        className="px-4 py-3 rounded-lg bg-white text-black hover:bg-neutral-200 text-xs font-mono-tabular font-bold uppercase inline-flex items-center gap-2 cursor-pointer transition-colors"
                      >
                        {flexGenerating ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        <span>Generate Flex Card</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Right 5 cols: Sculptural Strategy Visual Spotlight */}
                <div className="lg:col-span-5 flex flex-col items-center justify-center text-center space-y-4">
                  <div className="relative w-64 h-64 sm:w-72 sm:h-72 flex items-center justify-center">
                    <img
                      src={activeMeta.avatar}
                      alt={activeMeta.handle}
                      className="w-full h-full object-contain mix-blend-lighten"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="font-mono-tabular text-xs font-bold text-[#FF6521]">
                      {activeMeta.handle} · {activeMeta.name.toUpperCase()}
                    </div>
                    <div className="text-xs text-neutral-400 max-w-xs">
                      {activeMeta.splitLabel} · {activeMeta.rangeLabel} · {activeMeta.bins} bins
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* TRACK LIVE ON-CHAIN LP POSITIONS (ZERO WALLET CONNECT · ZERO POINTS) */}
        <section id="track" className="py-14 border-b border-white/10 scroll-mt-16 space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="text-[11px] font-mono-tabular uppercase tracking-widest text-[#00E58A] font-bold">
                LIVE ON-CHAIN PINOCCHIO VAULT INSPECTOR · ZERO WALLET CONNECT
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight mt-1">
                Track your live LP positions &amp; SOL fees
              </h2>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runWalletLookup(walletInput);
              }}
              className="flex items-stretch rounded-xl border border-white/15 bg-[#0B0B0D] focus-within:border-[#00E58A] w-full md:w-[440px] overflow-hidden transition-colors"
            >
              <div className="pl-3.5 flex items-center text-neutral-500">
                <Search className="w-4 h-4" />
              </div>
              <input
                type="text"
                value={walletInput}
                onChange={(e) => setWalletInput(e.target.value)}
                placeholder="Paste your Solana / Pump.fun wallet address..."
                spellCheck={false}
                className="flex-1 px-3 py-3 text-xs font-mono-tabular bg-transparent outline-none min-w-0 text-white placeholder:text-neutral-500"
              />
              <button
                type="submit"
                disabled={lookupLoading}
                className="px-5 text-[11px] font-mono-tabular font-bold uppercase bg-[#00E58A] text-black hover:bg-[#19f49d] disabled:opacity-60 transition-colors cursor-pointer shrink-0 inline-flex items-center gap-1.5"
              >
                {lookupLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "CHECK"}
              </button>
            </form>
          </div>

          {lookupError && (
            <div className="p-4 rounded-xl border border-[#FF4D00]/40 bg-[#FF4D00]/10 text-xs font-mono-tabular text-[#FF6521]">
              {lookupError}
            </div>
          )}

          {lookupData && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-tabular text-neutral-400">
                <div>
                  WALLET{" "}
                  <strong className="text-white">{shortAddr(lookupData.wallet, 6, 6)}</strong> ·{" "}
                  <span className={lookupData.openCount > 0 ? "text-[#00E58A] font-bold" : ""}>
                    {lookupData.openCount} ACTIVE ON-CHAIN{" "}
                    {lookupData.openCount === 1 ? "POSITION" : "POSITIONS"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void runWalletLookup(lookupData.wallet)}
                  disabled={lookupLoading}
                  className="inline-flex items-center gap-1 hover:text-[#00E58A] cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${lookupLoading ? "animate-spin" : ""}`} />
                  <span>REFRESH</span>
                </button>
              </div>

              {lookupData.positions.length === 0 ? (
                <div className="p-6 rounded-xl border border-white/10 bg-[#0A0A0C] text-xs font-mono-tabular text-neutral-400">
                  No open on-chain Pinocchio vault positions found for{" "}
                  <strong className="text-white">{shortAddr(lookupData.wallet, 6, 6)}</strong>. Send
                  0.25+ SOL of any coin to{" "}
                  <span className="text-[#FF550E] font-bold">@zaplp</span>,{" "}
                  <span className="text-[#FF982A] font-bold">@uponlylp</span>, or{" "}
                  <span className="text-[#00E58A] font-bold">@wicklp</span> inside Pump.fun to open
                  one in seconds.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {lookupData.positions.map((pos) => {
                    const stratMeta = STRATEGIES[pos.strategyId];
                    const statusColor =
                      pos.rangeStatus === "IN_RANGE"
                        ? "bg-[#00E58A]/15 text-[#00E58A]"
                        : pos.rangeStatus === "ABOVE_RANGE"
                          ? "bg-[#FF4D00]/15 text-[#FF6521]"
                          : "bg-white/10 text-neutral-300";

                    return (
                      <div
                        key={pos.vaultPda}
                        className="p-5 rounded-xl border border-white/12 bg-[#0B0B0D] space-y-4"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            {pos.tokenImage ? (
                              <img
                                src={pos.tokenImage}
                                alt={pos.tokenSymbol}
                                className="w-10 h-10 rounded-full border border-white/15 shrink-0 object-cover"
                              />
                            ) : (
                              <img
                                src={stratMeta.avatar}
                                alt={pos.strategyHandle}
                                className="w-10 h-10 rounded-full border border-white/15 shrink-0"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-display font-bold text-lg truncate">
                                  ${pos.tokenSymbol}
                                </span>
                                <span className="text-[11px] font-mono-tabular font-bold text-[#FF6521]">
                                  {pos.strategyHandle}
                                </span>
                              </div>
                              <div className="text-[11px] font-mono-tabular text-neutral-500 truncate">
                                {pos.poolName}
                                {pos.binStep ? ` · ${pos.binStep}bps` : ""}
                              </div>
                            </div>
                          </div>

                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-mono-tabular font-bold uppercase shrink-0 ${statusColor}`}
                          >
                            {pos.rangeStatus.replace("_", " ")}
                          </span>
                        </div>

                        <div className="grid grid-cols-3 gap-2 py-3 border-y border-white/10 text-xs font-mono-tabular">
                          <div>
                            <div className="text-[10px] text-neutral-500">PENDING SOL</div>
                            <div className="font-bold text-[#00E58A] mt-0.5">
                              {pos.pendingFeeSol.toFixed(4)} SOL
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-neutral-500">CLAIMED SOL</div>
                            <div className="font-bold text-white mt-0.5">
                              {pos.claimedFeeSol.toFixed(4)} SOL
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-neutral-500">24H APR</div>
                            <div className="font-bold text-[#FF6521] mt-0.5">
                              {pos.apr24h != null ? `${pos.apr24h.toFixed(0)}%` : "LIVE"}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-tabular">
                          <div className="flex items-center gap-3 text-neutral-400">
                            <a
                              href={`https://solscan.io/account/${pos.vaultPda}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-0.5 hover:text-white"
                            >
                              <span>Vault</span>
                              <ArrowUpRight className="w-3 h-3" />
                            </a>
                            <a
                              href={`https://app.meteora.ag/dlmm/${pos.poolAddress}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-0.5 hover:text-[#FF550E]"
                            >
                              <span>Meteora</span>
                              <ArrowUpRight className="w-3 h-3" />
                            </a>
                          </div>

                          <button
                            type="button"
                            onClick={() => void openPositionFlexCard(pos)}
                            className="px-3 py-1.5 rounded-lg bg-white text-black hover:bg-neutral-200 text-[10px] font-bold uppercase inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Sparkles className="w-3 h-3" />
                            <span>Flex Card</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* THE 3 STRATEGY HANDLES + INTERACTIVE BIN SIMULATOR */}
        <section id="handles" className="py-14 border-b border-white/10 scroll-mt-16 space-y-8">
          <div>
            <div className="text-[11px] font-mono-tabular uppercase tracking-widest text-[#FF550E] font-bold">
              THREE HANDLES · THREE METEORA SHAPES
            </div>
            <h2 className="font-display text-2xl sm:text-4xl font-bold tracking-tight mt-1">
              Pick your weapon inside Pump.fun
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {(["BALANCED", "UPONLY", "WICK"] as StrategyId[]).map((id) => {
              const s = STRATEGIES[id];
              const isSelected = selectedStrategy === id;
              return (
                <div
                  key={id}
                  onClick={() => {
                    onSelectStrategy(id);
                    setPriceShift(0);
                  }}
                  className={`p-6 rounded-2xl border cursor-pointer transition-all flex flex-col justify-between gap-5 ${
                    isSelected
                      ? "bg-[#101013] border-[#FF550E] shadow-[0_0_36px_rgba(255,77,0,0.14)]"
                      : "bg-[#0A0A0C] border-white/10 hover:border-white/25"
                  }`}
                >
                  <div className="space-y-4">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <img
                          src={s.avatar}
                          alt={s.handle}
                          className="w-12 h-12 rounded-full border border-white/15 bg-black"
                        />
                        <div>
                          <div className="font-mono-tabular font-bold text-base text-[#FF6521]">
                            {s.handle}
                          </div>
                          <div className="font-display font-bold text-sm text-white">{s.name}</div>
                        </div>
                      </div>
                      <span className="text-[10px] font-mono-tabular font-bold px-2 py-1 rounded bg-white/8 text-neutral-300">
                        {s.shortTag}
                      </span>
                    </div>

                    <p className="text-xs sm:text-sm text-neutral-400 leading-relaxed">
                      {s.plainEnglish}
                    </p>
                  </div>

                  <div className="space-y-3 pt-4 border-t border-white/10">
                    <div className="flex items-center justify-between text-[11px] font-mono-tabular text-neutral-400">
                      <span>{s.splitLabel}</span>
                      <span className="text-white font-bold">{s.rangeLabel}</span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCopy(s.handle, `Copied ${s.handle}`);
                      }}
                      className={`w-full py-2.5 rounded-lg text-[11px] font-mono-tabular font-bold uppercase inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                        isSelected
                          ? "bg-[#FF4D00] text-white hover:bg-[#ff6521]"
                          : "bg-white/8 text-white hover:bg-white/15"
                      }`}
                    >
                      <Copy className="w-3 h-3" />
                      <span>Copy {s.handle}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Interactive 69-Bin Meteora DLMM Curve Preview */}
          <div className="p-6 rounded-2xl border border-white/10 bg-[#09090B] space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="text-[11px] font-mono-tabular uppercase tracking-widest text-[#FF550E] font-bold">
                  LIVE BIN SIMULATOR · {activeMeta.handle} ({activeMeta.bins} BINS)
                </div>
                <div className="text-xs sm:text-sm text-neutral-300 mt-1">
                  {getSimpleNote(selectedStrategy, priceShift)}
                </div>
              </div>
              <div className="flex items-center gap-3 font-mono-tabular text-xs">
                <span className="text-neutral-500">PRICE SHIFT</span>
                <input
                  type="range"
                  min={-60}
                  max={160}
                  step={5}
                  value={priceShift}
                  onChange={(e) => setPriceShift(Number(e.target.value))}
                  className="w-36 accent-[#FF4D00] cursor-pointer"
                />
                <span className="w-12 text-right font-bold text-[#00E58A]">
                  {priceShift > 0 ? `+${priceShift}%` : `${priceShift}%`}
                </span>
              </div>
            </div>

            <MeteoraBinChart
              strategy={selectedStrategy}
              priceShiftPct={priceShift}
              theme="swiss-dark"
            />
          </div>
        </section>

        {/* COMPACT FAQ + VERIFIED MAINNET PROOF */}
        <section id="faq" className="py-14 border-b border-white/10 scroll-mt-16 space-y-6">
          <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight">Quick FAQ</h2>

          <div className="rounded-2xl border border-white/10 bg-[#0A0A0C] divide-y divide-white/10 overflow-hidden">
            {COMPACT_FAQS.map((item, idx) => {
              const open = openFaq === idx;
              return (
                <div key={item.q}>
                  <button
                    type="button"
                    onClick={() => setOpenFaq(open ? -1 : idx)}
                    className="w-full px-6 py-4 text-left flex items-center justify-between gap-4 cursor-pointer hover:bg-white/[0.03] transition-colors"
                  >
                    <span className="font-display font-bold text-sm sm:text-base">{item.q}</span>
                    <ChevronDown
                      className={`w-4 h-4 shrink-0 transition-transform ${
                        open ? "rotate-180 text-[#FF550E]" : "text-neutral-500"
                      }`}
                    />
                  </button>
                  {open && (
                    <div className="px-6 pb-5 text-xs sm:text-sm leading-relaxed text-neutral-400">
                      {item.a}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[11px] font-mono-tabular pt-2 text-neutral-400">
            <span className="text-[#00E58A] font-bold">ON-CHAIN PROGRAM:</span>
            <a
              href={`https://solscan.io/account/${PROTOCOL_GUARDRAILS.vaultProgramId}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-neutral-200 underline decoration-white/25 hover:text-[#FF550E]"
            >
              <span>{shortAddr(PROTOCOL_GUARDRAILS.vaultProgramId, 6, 6)}</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
            <span className="text-[#00E58A] font-bold">OPEN SOURCE:</span>
            <a
              href="https://github.com/legend-2134/zaplabs"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-neutral-200 underline decoration-white/25 hover:text-[#FF550E]"
            >
              <span>github.com/legend-2134/zaplabs</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
            <span className="text-[#00E58A] font-bold">MAINNET RUNS:</span>
            {VERIFIED_MAINNET_PROOFS.slice(0, 3).map((p) => (
              <a
                key={p.id}
                href={`https://solscan.io/tx/${p.txSignature}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline decoration-white/25 hover:text-[#FF550E]"
              >
                <span>
                  {p.token} {p.event.toLowerCase()}
                </span>
                <ArrowUpRight className="w-3 h-3" />
              </a>
            ))}
          </div>
        </section>

        {/* FOOTER */}
        <footer className="py-8 font-mono-tabular text-[11px] flex flex-wrap items-center justify-between gap-3 text-neutral-500">
          <div>
            <span className="text-[#FF550E] font-bold mr-2">ZAPLABS</span>
            MIN {PROTOCOL_GUARDRAILS.minExistingSol} SOL ({PROTOCOL_GUARDRAILS.minNewPoolSol} NEW
            POOL) · NO MAX CAP · {PROTOCOL_GUARDRAILS.entryFeePct} ENTRY /{" "}
            {PROTOCOL_GUARDRAILS.exitFeePct} EXIT
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <span>PINOCCHIO VAULT</span>
            <a
              href={`https://solscan.io/account/${PROTOCOL_GUARDRAILS.vaultProgramId}`}
              target="_blank"
              rel="noreferrer"
              className="text-neutral-300 underline decoration-white/25 hover:text-[#FF550E]"
            >
              {shortAddr(PROTOCOL_GUARDRAILS.vaultProgramId, 5, 5)}
            </a>
            <span>·</span>
            <a
              href="https://github.com/legend-2134/zaplabs"
              target="_blank"
              rel="noreferrer"
              className="text-neutral-300 underline decoration-white/25 hover:text-[#FF550E]"
            >
              GITHUB
            </a>
            <span>· 95% GRADUATION GUARD</span>
          </div>
        </footer>
      </main>
    </div>
  );
}
