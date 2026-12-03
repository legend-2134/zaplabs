import { useState } from "react";
import { motion } from "framer-motion";
import {
  generate69BinDistribution,
  STRATEGIES,
  type BinBar,
  type StrategyId,
} from "../lib/data";

export type ChartTheme = "swiss-light" | "swiss-dark";

interface MeteoraBinChartProps {
  strategy: StrategyId;
  theme: ChartTheme;
  priceShiftPct?: number;
  binStepBps?: number;
  height?: number;
  showControls?: boolean;
  onPriceShiftChange?: (val: number) => void;
}

export function MeteoraBinChart({
  strategy,
  theme,
  priceShiftPct = 0,
  binStepBps = 100,
  height = 225,
  showControls = false,
  onPriceShiftChange,
}: MeteoraBinChartProps) {
  const [hoveredBin, setHoveredBin] = useState<BinBar | null>(null);
  const {
    bars,
    activeIndex,
    solSharePct,
    tokenSharePct,
    autoTpTriggered,
    outOfRangeDown,
    simulatedDynamicFeePct,
    simulatedFeesEarnedSol,
  } = generate69BinDistribution(strategy, priceShiftPct, binStepBps);

  const meta = STRATEGIES[strategy];
  const isLight = theme === "swiss-light";

  const colors = isLight
    ? {
        solBar: "bg-[#FF4D00] hover:bg-[#ff6d2d]",
        tokenBar: "bg-[#111111] hover:bg-[#333333]",
        activeBar: "bg-[#00B86B]",
        needle: "bg-[#00B86B]",
        grid: "border-black/15",
        label: "text-neutral-500",
        pill: "bg-black/[0.04] border-black/15 text-neutral-800",
        solDot: "bg-[#FF4D00]",
        tokenDot: "bg-[#111111]",
        strong: "text-black",
      }
    : {
        solBar: "bg-[#FF4D00] hover:bg-[#ff6e2e]",
        tokenBar: "bg-[#F4F3EF] hover:bg-white",
        activeBar: "bg-[#00E58B]",
        needle: "bg-[#00E58B]",
        grid: "border-white/15",
        label: "text-neutral-400",
        pill: "bg-white/[0.06] border-white/15 text-neutral-200",
        solDot: "bg-[#FF4D00]",
        tokenDot: "bg-[#F4F3EF]",
        strong: "text-white",
      };

  const activeBar = hoveredBin ?? bars[activeIndex];

  return (
    <div className="w-full select-none">
      {/* Telemetry Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono-tabular">
          <span className="inline-flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full ${colors.solDot}`} />
            <span className={colors.label}>SOL BIDS</span>
            <span className={`${colors.strong} font-bold`}>{solSharePct}%</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full ${colors.tokenDot}`} />
            <span className={colors.label}>COIN ASKS</span>
            <span className={`${colors.strong} font-bold`}>{tokenSharePct}%</span>
          </span>
          <span className={`inline-flex items-center gap-1 px-2 py-0.5 border text-[10px] ${colors.pill}`}>
            {meta.shape.toUpperCase()} · {meta.bins} BINS · {binStepBps}BPS
          </span>
        </div>

        <div className="text-[11px] font-mono-tabular flex items-center gap-2">
          {autoTpTriggered ? (
            <span className="px-2 py-0.5 bg-[#00B86B] text-white font-bold">
              100% SOL · AUTO-TP FIRED
            </span>
          ) : outOfRangeDown ? (
            <span className="px-2 py-0.5 bg-[#FF4D00] text-white font-bold">
              WICK WALL FILLED · {simulatedDynamicFeePct}% VOL FEE
            </span>
          ) : activeBar ? (
            <span className={colors.label}>
              BIN{" "}
              <span className={`${colors.strong} font-bold`}>
                {activeBar.relIndex >= 0 ? `+${activeBar.relIndex}` : activeBar.relIndex}
              </span>{" "}
              ·{" "}
              <span className={`${colors.strong} font-bold`}>
                {activeBar.priceDeltaPct >= 0 ? "+" : ""}
                {activeBar.priceDeltaPct.toFixed(1)}%
              </span>
            </span>
          ) : null}
        </div>
      </div>

      {/* 69-Bin Histogram Canvas */}
      <div
        className={`relative w-full border-b ${colors.grid} pt-6 pb-1`}
        style={{ height }}
        onMouseLeave={() => setHoveredBin(null)}
      >
        <div className={`pointer-events-none absolute inset-x-0 top-1/4 border-t border-dashed ${colors.grid}`} />
        <div className={`pointer-events-none absolute inset-x-0 top-2/4 border-t border-dashed ${colors.grid}`} />
        <div className={`pointer-events-none absolute inset-x-0 top-3/4 border-t border-dashed ${colors.grid}`} />

        {/* Live Animated Active Bin Needle */}
        <motion.div
          className="pointer-events-none absolute top-0 bottom-0 z-10 flex flex-col items-center"
          animate={{
            left: `${((activeIndex + 0.5) / bars.length) * 100}%`,
          }}
          transition={{ type: "spring", stiffness: 260, damping: 28 }}
        >
          <div className="-translate-x-1/2 px-1.5 py-0.5 text-[9px] font-mono-tabular font-bold tracking-wider whitespace-nowrap bg-[#00B86B] text-white">
            {autoTpTriggered ? "AUTO-TP" : "ACTIVE BIN"}
          </div>
          <div className={`-translate-x-1/2 w-[1.5px] flex-1 ${colors.needle}`} />
        </motion.div>

        {/* 69 Vertical Animated Bars */}
        <div className="relative h-full w-full flex items-end gap-[2px] sm:gap-[3px]">
          {bars.map((bar) => {
            const barColor = bar.isActive
              ? colors.activeBar
              : bar.side === "SOL"
                ? colors.solBar
                : colors.tokenBar;

            return (
              <div
                key={bar.index}
                className="relative flex-1 h-full flex items-end cursor-crosshair"
                onMouseEnter={() => setHoveredBin(bar)}
              >
                <motion.div
                  className={`w-full transition-colors duration-150 ${barColor}`}
                  initial={false}
                  animate={{ height: `${Math.round(bar.weight * 100)}%` }}
                  transition={{
                    type: "spring",
                    stiffness: 250,
                    damping: 26,
                    mass: 0.7,
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Price Axis Labels */}
      <div className={`flex items-center justify-between pt-2 text-[10px] font-mono-tabular ${colors.label}`}>
        <span>{meta.minDeltaPct > 0 ? `+${meta.minDeltaPct}%` : `${meta.minDeltaPct}%`}</span>
        <span>
          SIMULATED SPOT ({priceShiftPct >= 0 ? `+${priceShiftPct}%` : `${priceShiftPct}%`})
        </span>
        <span>+{meta.maxDeltaPct}% ({meta.autoTpLabel})</span>
      </div>

      {/* Interactive Price Scrubber (-55% to +150%) + Dynamic Fee Readout */}
      {showControls && onPriceShiftChange && (
        <div className={`mt-5 pt-4 border-t ${colors.grid} space-y-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono-tabular">
            <span className={`uppercase tracking-widest ${colors.label}`}>
              SIMULATE SWING (-55% PANIC WICK → +150% PUMP)
            </span>
            <div className="flex items-center gap-3">
              <span className={colors.label}>
                DYN FEE{" "}
                <strong className="text-[#FF4D00]">{simulatedDynamicFeePct}%</strong>
              </span>
              <span className={colors.label}>
                EST 2-SOL YIELD{" "}
                <strong className="text-[#00B86B]">+{simulatedFeesEarnedSol.toFixed(4)} SOL</strong>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <input
              type="range"
              min={-55}
              max={150}
              step={1}
              value={priceShiftPct}
              onChange={(e) => onPriceShiftChange(Number(e.target.value))}
              className="flex-1 min-w-[180px] accent-[#FF4D00] h-1.5 cursor-pointer"
            />
            <div className="flex items-center gap-1 font-mono-tabular text-[10px]">
              {[-50, -25, 0, 50, 120].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onPriceShiftChange(preset)}
                  className={`px-2 py-0.5 border cursor-pointer transition-colors ${
                    priceShiftPct === preset
                      ? "bg-[#FF4D00] text-white border-[#FF4D00] font-bold"
                      : colors.pill
                  }`}
                >
                  {preset > 0 ? `+${preset}%` : `${preset}%`}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
