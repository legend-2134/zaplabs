import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronDown, Copy, Loader2, Moon, RefreshCw, Search, Sun } from "lucide-react";
import { MeteoraBinChart } from "../components/MeteoraBinChart";
import {
  PROTOCOL_GUARDRAILS,
  STRATEGIES,
  VERIFIED_MAINNET_PROOFS,
  ZAP_POINTS_SEASON_01,
  shortAddr,
  type StrategyId,
} from "../lib/data";

interface SwissMonolithProps {
  selectedStrategy: StrategyId;
  onSelectStrategy: (s: StrategyId) => void;
  onCopy: (text: string, label: string) => void;
}

const COMPACT_FAQS = [
  {
    q: "Why do I get ~0.008 SOL of my coin bounced right back?",
    a: "Custom LP tokens break inside the Pump.fun mobile app. That tiny slice of your own coin is your Boomerang Bookmark — matched by raw token count (works even after a 50x pump or -99% dump). Tap 50% Send to claim SOL fees, or Max Send to exit 100% to SOL.",
  },
  {
    q: "What if I accidentally sell my bookmark?",
    a: "You're never stuck. Send 0.001 SOL (anything between 0.0005 and 0.01 SOL) from the exact same wallet to your strategy handle to trigger the escape-hatch full exit to SOL.",
  },
  {
    q: "What if my coin doesn't have a Meteora pool yet?",
    a: "Deposits of 0.50 SOL or more automatically deploy a new 100-bps Meteora DLMM pool (SPL & Token-2022 supported), open your 69-bin LP, and award a +1,000 Zap Points Pool Pioneer bonus.",
  },
  {
    q: "What are the minimums, fees, and safety guards?",
    a: "Minimum 0.25 SOL per zap (0.50 SOL if auto-deploying a brand-new pool) with no max cap. 0.5% entry / 1.0% exit fee, ~0.057 SOL Meteora rent refunded on close, isolated PositionV2 per deposit, and an automatic 95% Pump.fun graduation exit guard.",
  },
];

function getSimpleNote(strategy: StrategyId, shiftPct: number): string {
  if (Math.abs(shiftPct) <= 5) {
    return "In active range — earning dynamic Meteora SOL swap fees on every candle.";
  }
  if (strategy === "UPONLY") {
    if (shiftPct >= 145) return "Top hit — 100% converted to SOL, auto-closed, +500 Auto-TP Zap Points.";
    if (shiftPct > 5) return `Scaling out into SOL (+${shiftPct}%) with heavier token weight saved for higher prices.`;
    return `Price dipped (${shiftPct}%) — zero entry dump and zero impermanent loss while waiting for bounce.`;
  }
  if (strategy === "WICK") {
    if (shiftPct <= -55) return "Deep -55% buy-wall filled — captured peak 5%–10% panic volatility fees.";
    if (shiftPct < -5) return `Catching red wick (${shiftPct}%) — dynamic volatility fees ramping up on panic sells.`;
    if (shiftPct >= 35) return "V-bounce top cleared — 100% SOL auto-cashed back to your Pump.fun wallet.";
    return `Rebounding (+${shiftPct}%) — selling into green candles while farming bounce fees.`;
  }
  if (shiftPct >= 90) return "Range filled (+90%) — auto-cashed out to 100% pure SOL + rent refund.";
  if (shiftPct <= -45) return "Lower bound (-45%) — 100% coin holding dip; tap Max anytime to exit to SOL.";
  return shiftPct > 0
    ? `Trending up (+${shiftPct}%) — steadily converting into SOL + swap fees.`
    : `Chopping down (${shiftPct}%) — buying the dip with your 20% SOL cushion while farming fees.`;
}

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

interface WalletPointsResult {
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

interface WalletLookupResult {
  wallet: string;
  vaultProgramId: string;
  points?: WalletPointsResult;
  openCount: number;
  positions: LiveVaultPosition[];
  fetchedAt: string;
}

export function SwissMonolith({
  selectedStrategy,
  onSelectStrategy,
  onCopy,
}: SwissMonolithProps) {
  const [inkDark, setInkDark] = useState(false);
  const [priceShift, setPriceShift] = useState<number>(0);
  const [sampleSol, setSampleSol] = useState<number>(1.0);
  const [openFaq, setOpenFaq] = useState<number>(0);

  // Live On-Chain Wallet Position Tracker (reads Pinocchio Vault PDAs directly from Solana)
  const [walletInput, setWalletInput] = useState<string>("");
  const [lookupLoading, setLookupLoading] = useState<boolean>(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupData, setLookupData] = useState<WalletLookupResult | null>(null);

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

  const border = inkDark ? "border-white/12" : "border-black/12";
  const muted = inkDark ? "text-neutral-400" : "text-neutral-600";
  const subtle = inkDark ? "text-neutral-500" : "text-neutral-500";
  const surface = inkDark ? "bg-[#090909] text-[#F4F3EF]" : "bg-[#F4F3EF] text-[#111111]";
  const altBg = inkDark ? "bg-[#111111]" : "bg-[#EAE8E1]";
  const activeMeta = STRATEGIES[selectedStrategy];

  // Clean 24h single-zap points preview for the selected SOL size
  const est24hPoints = (id: StrategyId) => {
    const mult = STRATEGIES[id].pointsMultiplier * ZAP_POINTS_SEASON_01.genesisMultiplier;
    const entry = sampleSol * ZAP_POINTS_SEASON_01.entryPointsPerSol * mult;
    const hold24h = sampleSol * 24 * ZAP_POINTS_SEASON_01.timeInRangePointsPerSolPerHour * mult;
    return Math.round(entry + hold24h);
  };

  return (
    <div className={`min-h-screen transition-colors duration-200 ${surface}`}>
      {/* Minimal Sticky Header */}
      <header
        className={`sticky top-0 z-40 border-b ${border} backdrop-blur-md ${
          inkDark ? "bg-[#090909]/92" : "bg-[#F4F3EF]/92"
        }`}
      >
        <div className="max-w-5xl mx-auto px-5 h-14 flex items-center justify-between gap-4">
          <a href="#top" className="flex items-center gap-2.5 shrink-0">
            <img
              src="/brand/x-icon-monolith.png"
              alt="ZapLabs"
              className={`w-7 h-7 rounded-full border ${border}`}
            />
            <span className="font-display font-bold text-sm tracking-tight uppercase">
              ZAPLABS
            </span>
          </a>

          <nav className="hidden sm:flex items-center gap-6 text-[11px] font-mono-tabular uppercase tracking-wider">
            <a href="#track" className={`${muted} hover:text-[#FF4D00] transition-colors`}>
              Track LP
            </a>
            <a href="#handles" className={`${muted} hover:text-[#FF4D00] transition-colors`}>
              Handles
            </a>
            <a href="#points" className="text-[#FF4D00] font-bold hover:opacity-80">
              Points (2x)
            </a>
            <a href="#faq" className={`${muted} hover:text-[#FF4D00] transition-colors`}>
              FAQ
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onCopy(activeMeta.handle, `Copied ${activeMeta.handle}`)}
              className="px-2.5 py-1.5 text-[10px] font-mono-tabular uppercase font-bold bg-[#FF4D00] text-white hover:bg-[#ff6521] transition-colors inline-flex items-center gap-1 cursor-pointer"
            >
              <Copy className="w-2.5 h-2.5" />
              <span>{activeMeta.handle}</span>
            </button>
            <button
              type="button"
              onClick={() => setInkDark((v) => !v)}
              className={`p-1.5 border cursor-pointer ${border}`}
              title="Toggle Bone / Ink"
            >
              {inkDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="max-w-5xl mx-auto px-5">
        {/* HERO + 3-STEP EXPLAINER */}
        <section className={`py-12 sm:py-16 border-b ${border} space-y-10`}>
          <div className="max-w-2xl space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono-tabular uppercase tracking-widest">
              <span className="px-2 py-0.5 bg-[#FF4D00] text-white font-bold">
                SEASON 01 · 2.0X ZAP POINTS
              </span>
              <span className={muted}>ZERO WALLET CONNECT · SOLANA MAINNET</span>
            </div>

            <h1 className="font-display text-4xl sm:text-6xl font-bold tracking-[-0.04em] leading-[0.96]">
              Send a coin on Pump.fun.
              <br />
              <span className="text-[#FF4D00]">Farm Meteora SOL fees.</span>
            </h1>

            <p className={`text-sm sm:text-base leading-relaxed ${muted}`}>
              No dApp browser, no Phantom connect, no bin math. Send{" "}
              <strong className={inkDark ? "text-white" : "text-black"}>0.25+ SOL</strong> of any
              memecoin to one of our handles — we open an isolated 69-bin Meteora LP and bounce a
              tiny <span className="font-mono-tabular">~0.008 SOL</span> bookmark back to control it.
            </p>

            {/* Official Token CA Strip */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => onCopy(PROTOCOL_GUARDRAILS.tokenMint, "Copied official CA")}
                className={`inline-flex items-center gap-2 px-3 py-1.5 border ${border} text-[11px] font-mono-tabular cursor-pointer transition-colors ${
                  inkDark ? "bg-[#111111] hover:border-[#FF4D00]" : "bg-white hover:border-[#FF4D00]"
                }`}
                title="Click to copy official CA"
              >
                <span className="text-[#FF4D00] font-bold">CA</span>
                <span className="hidden sm:inline">{PROTOCOL_GUARDRAILS.tokenMint}</span>
                <span className="sm:hidden">{shortAddr(PROTOCOL_GUARDRAILS.tokenMint, 8, 8)}</span>
                <Copy className="w-3 h-3 opacity-70" />
              </button>
              <a
                href={`https://pump.fun/coin/${PROTOCOL_GUARDRAILS.tokenMint}`}
                target="_blank"
                rel="noreferrer"
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 border ${border} text-[11px] font-mono-tabular font-bold uppercase hover:border-[#FF4D00] hover:text-[#FF4D00] transition-colors`}
              >
                <span>PUMP.FUN</span>
                <ArrowUpRight className="w-3 h-3" />
              </a>
            </div>
          </div>

          {/* Crisp 3-Step Strip */}
          <div className={`grid grid-cols-1 md:grid-cols-3 border ${border} divide-y md:divide-y-0 md:divide-x ${border}`}>
            {[
              {
                n: "01",
                title: "Send coin in Pump.fun",
                body: "Tap Send on any coin and pick @zaplp, @uponlylp, or @wicklp (0.25+ SOL). Missing pools auto-deploy.",
              },
              {
                n: "02",
                title: "Keep your bookmark",
                body: "~0.008 SOL of your coin bounces straight back. That tiny slice is your live LP remote control.",
              },
              {
                n: "03",
                title: "50% claim · Max exit",
                body: "Send 50% back to claim SOL swap fees (bookmark bounces back). Send Max to close 100% and withdraw.",
              },
            ].map((step) => (
              <div key={step.n} className="p-5 sm:p-6 space-y-2">
                <div className="text-[11px] font-mono-tabular font-bold text-[#FF4D00]">
                  STEP {step.n}
                </div>
                <div className="font-display font-bold text-lg tracking-tight">{step.title}</div>
                <p className={`text-xs sm:text-sm leading-relaxed ${muted}`}>{step.body}</p>
              </div>
            ))}
          </div>
        </section>

        {/* TRACK LIVE ON-CHAIN LP POSITIONS (ZERO WALLET CONNECT) */}
        <section id="track" className={`py-10 border-b ${border} scroll-mt-14 space-y-5`}>
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="text-[10px] font-mono-tabular uppercase tracking-widest text-[#00B86B] font-bold">
                LIVE ON-CHAIN LP &amp; ZAP POINTS · ZERO WALLET CONNECT
              </div>
              <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight mt-0.5">
                Check your positions &amp; Season 01 points
              </h2>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runWalletLookup(walletInput);
              }}
              className={`flex items-stretch border ${border} w-full md:w-[440px] ${
                inkDark ? "bg-[#0E0E0E]" : "bg-white"
              }`}
            >
              <div className={`pl-3 flex items-center ${subtle}`}>
                <Search className="w-3.5 h-3.5" />
              </div>
              <input
                type="text"
                value={walletInput}
                onChange={(e) => setWalletInput(e.target.value)}
                placeholder="Paste your Solana / Pump.fun wallet address..."
                spellCheck={false}
                className="flex-1 px-2.5 py-2.5 text-xs font-mono-tabular bg-transparent outline-none min-w-0"
              />
              <button
                type="submit"
                disabled={lookupLoading}
                className="px-4 text-[11px] font-mono-tabular font-bold uppercase bg-[#FF4D00] text-white hover:bg-[#ff6521] disabled:opacity-60 transition-colors cursor-pointer shrink-0 inline-flex items-center gap-1.5"
              >
                {lookupLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "CHECK"}
              </button>
            </form>
          </div>

          {lookupError && (
            <div className={`p-4 border border-[#FF4D00]/40 bg-[#FF4D00]/8 text-xs font-mono-tabular text-[#FF4D00]`}>
              {lookupError}
            </div>
          )}

          {lookupData && (
            <div className="space-y-4">
              <div className={`flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-tabular ${muted}`}>
                <div>
                  WALLET{" "}
                  <strong className={inkDark ? "text-white" : "text-black"}>
                    {shortAddr(lookupData.wallet, 6, 6)}
                  </strong>{" "}
                  ·{" "}
                  <span className={lookupData.openCount > 0 ? "text-[#00B86B] font-bold" : ""}>
                    {lookupData.openCount} ACTIVE ON-CHAIN VAULT{" "}
                    {lookupData.openCount === 1 ? "POSITION" : "POSITIONS"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void runWalletLookup(lookupData.wallet)}
                  disabled={lookupLoading}
                  className={`inline-flex items-center gap-1 hover:text-[#FF4D00] cursor-pointer`}
                >
                  <RefreshCw className={`w-3 h-3 ${lookupLoading ? "animate-spin" : ""}`} />
                  <span>REFRESH</span>
                </button>
              </div>

              {/* Season 01 Zap Points Live Readout */}
              {lookupData.points && (
                <div className={`grid grid-cols-2 sm:grid-cols-4 border ${border} divide-y sm:divide-y-0 sm:divide-x ${border} font-mono-tabular ${altBg}`}>
                  <div className="p-4">
                    <div className={`text-[9px] uppercase ${subtle}`}>SEASON 01 ZAP POINTS</div>
                    <div className="text-xl font-bold text-[#FF4D00] mt-0.5">
                      {lookupData.points.totalPoints.toLocaleString(undefined, {
                        maximumFractionDigits: 2,
                      })}
                    </div>
                  </div>
                  <div className="p-4">
                    <div className={`text-[9px] uppercase ${subtle}`}>LEADERBOARD RANK</div>
                    <div className="text-xl font-bold mt-0.5">
                      {lookupData.points.rank ? `#${lookupData.points.rank}` : "—"}
                    </div>
                  </div>
                  <div className="p-4">
                    <div className={`text-[9px] uppercase ${subtle}`}>TIER</div>
                    <div className="text-sm font-bold mt-1.5">
                      {lookupData.points.tier.code} // {lookupData.points.tier.name}
                    </div>
                  </div>
                  <div className="p-4">
                    <div className={`text-[9px] uppercase ${subtle}`}>BREAKDOWN</div>
                    <div className={`text-[10px] mt-1 leading-relaxed ${muted}`}>
                      Entry {lookupData.points.entryPoints.toFixed(0)} · Time{" "}
                      {lookupData.points.timePoints.toFixed(1)} · Fees{" "}
                      {lookupData.points.feePoints.toFixed(1)}
                    </div>
                  </div>
                </div>
              )}

              {lookupData.positions.length === 0 ? (
                <div className={`p-5 border ${border} ${altBg} flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs`}>
                  <div className={muted}>
                    No open vault LP positions found on-chain for{" "}
                    <span className="font-mono-tabular font-semibold">
                      {shortAddr(lookupData.wallet, 6, 6)}
                    </span>
                    . Send 0.25+ SOL of any coin to <strong className="text-[#FF4D00]">@zaplp</strong>,{" "}
                    <strong>@uponlylp</strong>, or <strong>@wicklp</strong> and it shows up here within seconds.
                  </div>
                  <button
                    type="button"
                    onClick={() => onCopy("@zaplp", "Copied @zaplp")}
                    className="px-3 py-1.5 text-[10px] font-mono-tabular font-bold uppercase bg-[#FF4D00] text-white hover:bg-[#ff6521] shrink-0 cursor-pointer inline-flex items-center gap-1"
                  >
                    <Copy className="w-2.5 h-2.5" />
                    COPY @ZAPLP
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {lookupData.positions.map((pos) => {
                    const hasBins =
                      pos.lowerBinId !== null &&
                      pos.upperBinId !== null &&
                      pos.activeBinId !== null;
                    const needlePct = hasBins
                      ? Math.max(
                          0,
                          Math.min(
                            100,
                            ((pos.activeBinId! - pos.lowerBinId!) /
                              Math.max(1, pos.upperBinId! - pos.lowerBinId!)) *
                              100
                          )
                        )
                      : 50;

                    return (
                      <div key={pos.positionPubkey} className={`border ${border} ${altBg} p-5 space-y-4`}>
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            {pos.tokenImage ? (
                              <img
                                src={pos.tokenImage}
                                alt={pos.tokenSymbol}
                                className={`w-10 h-10 rounded-full object-cover border ${border} shrink-0`}
                              />
                            ) : (
                              <div
                                className={`w-10 h-10 rounded-full border ${border} flex items-center justify-center font-mono-tabular text-xs font-bold shrink-0`}
                              >
                                {pos.tokenSymbol.slice(0, 3)}
                              </div>
                            )}
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-display font-bold text-lg truncate">
                                  ${pos.tokenSymbol}
                                </span>
                                <span className="px-1.5 py-0.5 text-[10px] font-mono-tabular font-bold bg-[#FF4D00] text-white">
                                  {pos.strategyHandle}
                                </span>
                              </div>
                              <div className={`text-[11px] font-mono-tabular ${muted}`}>
                                {pos.strategyName} · {pos.binStep ? `${pos.binStep} bps binStep` : "69 bins"}
                              </div>
                            </div>
                          </div>

                          <span
                            className={`px-2 py-0.5 text-[10px] font-mono-tabular font-bold shrink-0 ${
                              pos.rangeStatus === "IN_RANGE"
                                ? "bg-[#00B86B]/15 text-[#00B86B]"
                                : pos.rangeStatus === "ABOVE_RANGE"
                                  ? "bg-[#FF4D00]/15 text-[#FF4D00]"
                                  : `border ${border} ${muted}`
                            }`}
                          >
                            {pos.rangeStatus === "IN_RANGE"
                              ? "● IN RANGE"
                              : pos.rangeStatus === "ABOVE_RANGE"
                                ? "● ABOVE RANGE"
                                : pos.rangeStatus === "BELOW_RANGE"
                                  ? "● BELOW RANGE"
                                  : "● LIVE"}
                          </span>
                        </div>

                        {/* Live Bin Range Indicator */}
                        {pos.lowerBinId !== null && pos.upperBinId !== null && (
                          <div className="space-y-1.5">
                            <div className={`flex items-center justify-between text-[10px] font-mono-tabular ${muted}`}>
                              <span>BIN {pos.lowerBinId}</span>
                              <span>
                                {pos.activeBinId !== null ? `ACTIVE ${pos.activeBinId}` : "LIVE RANGE"}
                              </span>
                              <span>BIN {pos.upperBinId}</span>
                            </div>
                            <div className={`relative h-2 w-full border ${border} ${surface}`}>
                              <div className="absolute inset-0 bg-[#00B86B]/25" />
                              {hasBins && (
                                <div
                                  className="absolute top-[-3px] bottom-[-3px] w-1 bg-[#FF4D00]"
                                  style={{ left: `calc(${needlePct}% - 2px)` }}
                                />
                              )}
                            </div>
                          </div>
                        )}

                        {/* Stats Row */}
                        <div className={`grid grid-cols-3 border ${border} divide-x ${border} font-mono-tabular text-[11px] ${surface}`}>
                          <div className="p-2.5">
                            <div className={`text-[9px] ${subtle}`}>CLAIMED SOL</div>
                            <div className="font-bold mt-0.5">{pos.claimedFeeSol.toFixed(4)}</div>
                          </div>
                          <div className="p-2.5">
                            <div className={`text-[9px] ${subtle}`}>PENDING SOL</div>
                            <div className="font-bold text-[#00B86B] mt-0.5">
                              {pos.pendingFeeSol.toFixed(4)}
                            </div>
                          </div>
                          <div className="p-2.5">
                            <div className={`text-[9px] ${subtle}`}>POOL APR</div>
                            <div className="font-bold mt-0.5">
                              {pos.apr24h !== null ? `${pos.apr24h.toFixed(1)}%` : "LIVE"}
                            </div>
                          </div>
                        </div>

                        {/* Links & Control Hint */}
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono-tabular pt-1">
                          <span className={muted}>50% bookmark = claim · Max = exit</span>
                          <div className="flex items-center gap-3">
                            <a
                              href={`https://app.meteora.ag/dlmm/${pos.poolAddress}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-0.5 underline decoration-current/35 hover:text-[#FF4D00]"
                            >
                              METEORA
                              <ArrowUpRight className="w-3 h-3" />
                            </a>
                            <a
                              href={`https://solscan.io/account/${pos.vaultPda}`}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-0.5 underline decoration-current/35 hover:text-[#00B86B]"
                            >
                              VAULT PDA
                              <ArrowUpRight className="w-3 h-3" />
                            </a>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* HANDLES + INTERACTIVE 69-BIN PREVIEW (UNIFIED) */}
        <section id="handles" className={`py-12 border-b ${border} scroll-mt-14 space-y-6`}>
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <div className={`text-[10px] font-mono-tabular uppercase tracking-widest ${muted}`}>
                CHOOSE A HANDLE
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight mt-0.5">
                3 LP strategies
              </h2>
            </div>
            <span className={`text-xs font-mono-tabular ${muted}`}>
              Click any handle to preview how its 69 bins behave
            </span>
          </div>

          <div className={`grid grid-cols-1 lg:grid-cols-12 border ${border}`}>
            {/* Left 5 cols: All 4 Handles with Brand PFPs */}
            <div className={`lg:col-span-5 divide-y ${border} lg:border-r ${border}`}>
              {(["BALANCED", "UPONLY", "WICK"] as StrategyId[]).map((id) => {
                const s = STRATEGIES[id];
                const active = selectedStrategy === id;
                return (
                  <div
                    key={id}
                    onClick={() => {
                      onSelectStrategy(id);
                      setPriceShift(0);
                    }}
                    className={`p-4 sm:p-5 cursor-pointer transition-colors ${
                      active
                        ? inkDark
                          ? "bg-white/[0.06]"
                          : "bg-black/[0.05]"
                        : inkDark
                          ? "hover:bg-white/[0.02]"
                          : "hover:bg-black/[0.02]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <img
                          src={s.avatar}
                          alt={s.handle}
                          className={`w-10 h-10 rounded-full border shrink-0 ${
                            active ? "border-[#FF4D00]" : border
                          }`}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-display font-bold text-lg leading-none">
                              {s.handle}
                            </span>
                            <span className="text-[10px] font-mono-tabular font-bold text-[#FF4D00]">
                              {(s.pointsMultiplier * 2).toFixed(1)}X PTS
                            </span>
                          </div>
                          <div className={`text-[11px] font-mono-tabular mt-1 ${muted}`}>
                            {s.name} · {s.rangeLabel} · {s.shortTag}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectStrategy(id);
                            onCopy(s.handle, `Copied ${s.handle}`);
                          }}
                          className={`px-2.5 py-1.5 text-[10px] font-mono-tabular font-bold uppercase border cursor-pointer transition-colors inline-flex items-center gap-1 ${
                            active
                              ? "bg-[#FF4D00] text-white border-[#FF4D00]"
                              : `${border} hover:bg-[#FF4D00] hover:text-white hover:border-[#FF4D00]`
                          }`}
                        >
                          <Copy className="w-2.5 h-2.5" />
                          COPY
                        </button>
                        <a
                          href={`https://solscan.io/account/${s.address}`}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          title={`Verify ${s.handle} on Solscan (${s.address})`}
                          className={`p-1.5 border ${border} ${muted} hover:text-[#00B86B]`}
                        >
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </a>
                      </div>
                    </div>

                    <p className={`text-xs mt-2.5 pl-[52px] leading-relaxed ${muted}`}>
                      {s.whenToPick}
                    </p>
                  </div>
                );
              })}
            </div>

            {/* Right 7 cols: Clean 69-Bin Visual + 1-Line Live Explanation */}
            <div className="lg:col-span-7 p-5 sm:p-7 flex flex-col justify-between gap-5">
              <MeteoraBinChart
                strategy={selectedStrategy}
                theme={inkDark ? "swiss-dark" : "swiss-light"}
                binStepBps={100}
                priceShiftPct={priceShift}
                onPriceShiftChange={setPriceShift}
                height={220}
                showControls
              />

              <div className={`p-3.5 border ${border} ${altBg} text-xs leading-relaxed flex items-start justify-between gap-3`}>
                <div>
                  <span className="font-mono-tabular font-bold text-[#FF4D00] mr-2">
                    {activeMeta.handle}
                  </span>
                  <span className={muted}>{getSimpleNote(selectedStrategy, priceShift)}</span>
                </div>
                <span className={`text-[10px] font-mono-tabular shrink-0 ${subtle}`}>
                  {shortAddr(activeMeta.address, 4, 4)}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* ZAP POINTS — SEASON 01 (SIMPLE & SCANNABLE) */}
        <section id="points" className={`py-12 border-b ${border} scroll-mt-14 space-y-6`}>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="text-[10px] font-mono-tabular uppercase tracking-widest text-[#FF4D00] font-bold">
                SEASON 01 // GENESIS 2.0X BOOST
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight mt-0.5">
                Zap Points — auto-tracked to your wallet
              </h2>
            </div>
            <span className={`text-xs ${muted}`}>
              Zero sign-up. Every zap credits the Pump.fun wallet you send from.
            </span>
          </div>

          {/* 4 Simple Earning Rules */}
          <div className={`grid grid-cols-2 lg:grid-cols-4 border ${border} divide-y lg:divide-y-0 sm:divide-x ${border}`}>
            {[
              {
                rate: "100 pts / SOL",
                label: "Zap Entry",
                note: "× Strategy (1x–1.5x) × 2x S01",
              },
              {
                rate: "15 pts / SOL / hr",
                label: "Time-In-Range",
                note: "5-min anti-wash threshold",
              },
              {
                rate: "1,000 pts / SOL",
                label: "SOL Fees Harvested",
                note: "Rewards high-volume pools",
              },
              {
                rate: "+1,000 pts",
                label: "Pool Pioneer",
                note: "Birth a new DLMM pool (+500 Auto-TP)",
              },
            ].map((r) => (
              <div key={r.label} className="p-5 space-y-1">
                <div className="font-mono-tabular font-bold text-base text-[#FF4D00]">{r.rate}</div>
                <div className="font-display font-bold text-sm">{r.label}</div>
                <div className={`text-[11px] ${muted}`}>{r.note}</div>
              </div>
            ))}
          </div>

          {/* Single-Slider 24h Preview Bar */}
          <div className={`border ${border} ${altBg} p-5 flex flex-col md:flex-row md:items-center justify-between gap-5`}>
            <div className="space-y-2 md:w-64 shrink-0">
              <div className="flex items-center justify-between text-xs font-mono-tabular">
                <span className={muted}>EXAMPLE 24H ZAP</span>
                <span className="font-bold text-[#FF4D00]">{sampleSol.toFixed(2)} SOL</span>
              </div>
              <input
                type="range"
                min={0.25}
                max={25.0}
                step={0.25}
                value={sampleSol}
                onChange={(e) => setSampleSol(Number(e.target.value))}
                className="w-full accent-[#FF4D00] cursor-pointer"
              />
            </div>

            <div className="grid grid-cols-3 gap-3 flex-1 font-mono-tabular">
              {(["BALANCED", "UPONLY", "WICK"] as StrategyId[]).map((id) => (
                <div key={id} className={`p-3 border ${border} ${surface}`}>
                  <div className={`text-[10px] ${muted}`}>
                    {STRATEGIES[id].handle} ({(STRATEGIES[id].pointsMultiplier * 2).toFixed(1)}x)
                  </div>
                  <div className="text-base sm:text-lg font-bold mt-0.5">
                    {est24hPoints(id).toLocaleString()} <span className="text-[10px] font-normal">pts</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* COMPACT FAQ + VERIFIED PROOF BAR */}
        <section id="faq" className={`py-12 border-b ${border} scroll-mt-14 space-y-6`}>
          <h2 className="font-display text-2xl font-bold tracking-tight">Quick FAQ</h2>

          <div className={`border ${border} divide-y ${border}`}>
            {COMPACT_FAQS.map((item, idx) => {
              const open = openFaq === idx;
              return (
                <div key={item.q}>
                  <button
                    type="button"
                    onClick={() => setOpenFaq(open ? -1 : idx)}
                    className={`w-full px-5 py-4 text-left flex items-center justify-between gap-4 cursor-pointer transition-colors ${
                      inkDark ? "hover:bg-white/[0.03]" : "hover:bg-black/[0.03]"
                    }`}
                  >
                    <span className="font-display font-bold text-sm sm:text-base">{item.q}</span>
                    <ChevronDown
                      className={`w-4 h-4 shrink-0 transition-transform ${
                        open ? "rotate-180 text-[#FF4D00]" : muted
                      }`}
                    />
                  </button>
                  {open && (
                    <div className={`px-5 pb-4 text-xs sm:text-sm leading-relaxed ${muted}`}>
                      {item.a}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Subtle Mainnet Proof & On-Chain Vault Program Links */}
          <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] font-mono-tabular pt-2 ${muted}`}>
            <span className="text-[#00B86B] font-bold">ON-CHAIN PROGRAM:</span>
            <a
              href={`https://solscan.io/account/${PROTOCOL_GUARDRAILS.vaultProgramId}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold underline decoration-current/35 hover:text-[#FF4D00]"
            >
              <span>{shortAddr(PROTOCOL_GUARDRAILS.vaultProgramId, 6, 6)}</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
            <span className="text-[#00B86B] font-bold">OPEN SOURCE:</span>
            <a
              href="https://github.com/legend-2134/zaplabs"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold underline decoration-current/35 hover:text-[#FF4D00]"
            >
              <span>github.com/legend-2134/zaplabs</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
            <span className="text-[#00B86B] font-bold">MAINNET RUNS:</span>
            {VERIFIED_MAINNET_PROOFS.slice(0, 3).map((p) => (
              <a
                key={p.id}
                href={`https://solscan.io/tx/${p.txSignature}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline decoration-current/35 hover:text-[#FF4D00]"
              >
                <span>
                  {p.token} {p.event.toLowerCase()}
                </span>
                <ArrowUpRight className="w-3 h-3" />
              </a>
            ))}
          </div>
        </section>

        {/* Minimal Footer */}
        <footer className={`py-6 font-mono-tabular text-[11px] flex flex-wrap items-center justify-between gap-2 ${muted}`}>
          <div>
            <span className="text-[#FF4D00] font-bold mr-2">{PROTOCOL_GUARDRAILS.version}</span>
            MIN {PROTOCOL_GUARDRAILS.minExistingSol} SOL ({PROTOCOL_GUARDRAILS.minNewPoolSol} NEW
            POOL) · NO MAX CAP · {PROTOCOL_GUARDRAILS.entryFeePct}{" "}
            ENTRY / {PROTOCOL_GUARDRAILS.exitFeePct} EXIT
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span>PINOCCHIO VAULT</span>
            <a
              href={`https://solscan.io/account/${PROTOCOL_GUARDRAILS.vaultProgramId}`}
              target="_blank"
              rel="noreferrer"
              className="underline decoration-current/35 hover:text-[#FF4D00]"
            >
              {shortAddr(PROTOCOL_GUARDRAILS.vaultProgramId, 5, 5)}
            </a>
            <span>·</span>
            <a
              href="https://github.com/legend-2134/zaplabs"
              target="_blank"
              rel="noreferrer"
              className="underline decoration-current/35 hover:text-[#FF4D00]"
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
