export type StrategyId = "BALANCED" | "UPONLY" | "WICK";

export interface StrategyMeta {
  id: StrategyId;
  code: string;
  handle: string;
  name: string;
  shortTag: string;
  tagline: string;
  plainEnglish: string;
  whenToPick: string;
  splitLabel: string;
  rangeLabel: string;
  shape: "Spot" | "BidAsk";
  bins: number;
  solPct: number;
  tokenPct: number;
  minDeltaPct: number;
  maxDeltaPct: number;
  pointsMultiplier: number;
  avatar: string;
  address: string;
  autoTpLabel: string;
  bestFor: string;
}

export const STRATEGIES: Record<StrategyId, StrategyMeta> = {
  BALANCED: {
    id: "BALANCED",
    code: "01",
    handle: "@zaplp",
    name: "Wide Chop",
    shortTag: "80/20 SPOT",
    tagline: "Set-and-forget range farming across wide memecoin swings",
    plainEnglish:
      "Spreads 80% of your coin and 20% SOL evenly across 69 bins from -45% down to +90% up. Earns steady swap fees whether the chart chops sideways or trends upward.",
    whenToPick: "Best default when a coin has healthy two-way volume and you want passive SOL fees.",
    splitLabel: "80% Coin · 20% SOL",
    rangeLabel: "-45% to +90%",
    shape: "Spot",
    bins: 69,
    solPct: 20,
    tokenPct: 80,
    minDeltaPct: -45,
    maxDeltaPct: 90,
    pointsMultiplier: 1.0,
    avatar: "/brand/zaplp.png",
    address: "G2doa6eXEGmRBz3ghjZWay7oLGfi6h9qeVNY95Z19Hqq",
    autoTpLabel: "Auto-SOL @ +90%",
    bestFor: "Volatile memecoins with two-way chop & sustained upside drift",
  },
  UPONLY: {
    id: "UPONLY",
    code: "02",
    handle: "@uponlylp",
    name: "Scale-Out Ladder",
    shortTag: "100% BIDASK",
    tagline: "Zero entry dump; weights tokens heavily toward 2x–2.5x highs",
    plainEnglish:
      "Never sells your coin at entry. Places 100% of your tokens strictly above spot price (+1% to +150%) on an ascending BidAsk ladder — light near spot, heavy near 2.5x — then auto-cashes out to 100% SOL.",
    whenToPick: "Best when you're bullish, don't want to hurt the chart on entry, and want automated profit-taking.",
    splitLabel: "100% Coin · 0% SOL",
    rangeLabel: "+1% to +150%",
    shape: "BidAsk",
    bins: 68,
    solPct: 0,
    tokenPct: 100,
    minDeltaPct: 1,
    maxDeltaPct: 150,
    pointsMultiplier: 1.25,
    avatar: "/brand/uponlylp.png",
    address: "8ds45dTdAogcHXig6Ay6HRSc4vAhjcnmThndknHdF4EQ",
    autoTpLabel: "Auto-TP → 100% SOL",
    bestFor: "Zero sell pressure on entry — scales out into SOL & auto-cashes out",
  },
  WICK: {
    id: "WICK",
    code: "03",
    handle: "@wicklp",
    name: "Wick Catcher",
    shortTag: "50/50 U-BIDASK",
    tagline: "Deep SOL walls catch violent -55% panic flushes at peak dynamic fees",
    plainEnglish:
      "Stacks heavy SOL buy-walls deep down at -35% to -55% and sell-walls on +25% to +35% V-bounces. When panic sellers nuke the chart, Meteora's dynamic volatility fee spikes to 5%–10% right into your bins.",
    whenToPick: "Best for chaotic trench charts with violent red wicks and fast V-rebounds. Highest Points multiplier.",
    splitLabel: "50% Coin · 50% SOL",
    rangeLabel: "-55% to +35%",
    shape: "BidAsk",
    bins: 69,
    solPct: 50,
    tokenPct: 50,
    minDeltaPct: -55,
    maxDeltaPct: 35,
    pointsMultiplier: 1.5,
    avatar: "/brand/wicklp.png",
    address: "7YeP9CQxw7cG1BLaz1D2pZKPQd5KDcv4ZSrjDnsCzJm6",
    autoTpLabel: "V-Bounce Sniper",
    bestFor: "Farming 5%–10% dynamic volatility fees on sharp wicks & rebounds",
  },
};

export const CLAIM_VAULT = {
  code: "04",
  handle: "@claimlp",
  name: "Fee Harvest Relay",
  tagline: "Send 50% or Max bookmark here to claim SOL fees without closing LP",
  avatar: "/brand/claimlp.png",
  address: "41rK5mdXuPHnzYeyceikR7iBujmDCE3wHsstYkEnTDBz",
};

export const PROTOCOL_GUARDRAILS = {
  version: "BETA v0.1",
  minExistingSol: 0.25,
  minNewPoolSol: 0.5,
  maxDepositSol: null as number | null,
  entryFeePct: "0.5%",
  exitFeePct: "1.0%",
  positionRentRefundSol: "~0.057 SOL",
  boomerangSol: "~0.008 SOL",
  graduationGuardPct: "95%",
  vaultProgramId: "BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws",
  vaultConfigPda: "9SQR22rk728iuWGdteeGsoFCSa51jQcYCGti9Z82zS8d",
  tokenMint: "DL5ArTF4A4oMgXS2H5BQn8PBJGvUGeVy3gCjxKz5pump",
};

export interface PointsTierSpec {
  code: string;
  name: string;
  minPoints: number;
  perk: string;
}

/** Mirrors backend `src/engine/points.ts` exact Season 01 constants */
export const ZAP_POINTS_SEASON_01 = {
  seasonLabel: "SEASON 01 // GENESIS",
  genesisMultiplier: 2.0,
  entryPointsPerSol: 100,
  timeInRangePointsPerSolPerHour: 15,
  feeHarvestPointsPerSol: 1000,
  poolBirthBonusBase: 500,
  autoTpBonusBase: 250,
  antiWashMinutes: 5,
  tiers: [
    {
      code: "01",
      name: "SCOUT",
      minPoints: 0,
      perk: "Season 01 Genesis wallet tracked automatically",
    },
    {
      code: "02",
      name: "MAKER",
      minPoints: 1_000,
      perk: "Verified Genesis LP status + leaderboard badge",
    },
    {
      code: "03",
      name: "TRENCH MM",
      minPoints: 5_000,
      perk: "Priority access to early fee rebates & custom ranges",
    },
    {
      code: "04",
      name: "WHALE DESK",
      minPoints: 25_000,
      perk: "Protocol fee rebate tier & custom strategy handles",
    },
    {
      code: "05",
      name: "GENESIS APEX",
      minPoints: 100_000,
      perk: "Top of the Season 01 leaderboard",
    },
  ] as PointsTierSpec[],
};

export function estimateSeason01Points(params: {
  strategy: StrategyId;
  depositSol: number;
  holdHours: number;
  feesHarvestedSol: number;
  createdNewPool: boolean;
  hitAutoTp: boolean;
}): {
  strategyMult: number;
  effectiveMult: number;
  entryPoints: number;
  timePoints: number;
  feePoints: number;
  poolBirthPoints: number;
  autoTpPoints: number;
  totalPoints: number;
  tier: PointsTierSpec;
  nextTier: PointsTierSpec | null;
  progressToNextPct: number;
} {
  const s = STRATEGIES[params.strategy];
  const strategyMult = s.pointsMultiplier;
  const genesis = ZAP_POINTS_SEASON_01.genesisMultiplier;
  const effectiveMult = strategyMult * genesis;

  const entryPoints = Math.round(
    params.depositSol * ZAP_POINTS_SEASON_01.entryPointsPerSol * effectiveMult
  );
  const timePoints = Math.round(
    params.depositSol *
      params.holdHours *
      ZAP_POINTS_SEASON_01.timeInRangePointsPerSolPerHour *
      effectiveMult
  );
  const feePoints = Math.round(
    params.feesHarvestedSol * ZAP_POINTS_SEASON_01.feeHarvestPointsPerSol * effectiveMult
  );
  const poolBirthPoints = params.createdNewPool
    ? Math.round(ZAP_POINTS_SEASON_01.poolBirthBonusBase * genesis)
    : 0;
  const autoTpPoints = params.hitAutoTp
    ? Math.round(ZAP_POINTS_SEASON_01.autoTpBonusBase * genesis)
    : 0;

  const totalPoints =
    entryPoints + timePoints + feePoints + poolBirthPoints + autoTpPoints;

  let tierIdx = 0;
  for (let i = 0; i < ZAP_POINTS_SEASON_01.tiers.length; i++) {
    if (totalPoints >= ZAP_POINTS_SEASON_01.tiers[i]!.minPoints) {
      tierIdx = i;
    }
  }
  const tier = ZAP_POINTS_SEASON_01.tiers[tierIdx]!;
  const nextTier = ZAP_POINTS_SEASON_01.tiers[tierIdx + 1] ?? null;
  const progressToNextPct = nextTier
    ? Math.min(
        100,
        Math.max(
          0,
          ((totalPoints - tier.minPoints) /
            Math.max(1, nextTier.minPoints - tier.minPoints)) *
            100
        )
      )
    : 100;

  return {
    strategyMult,
    effectiveMult,
    entryPoints,
    timePoints,
    feePoints,
    poolBirthPoints,
    autoTpPoints,
    totalPoints,
    tier,
    nextTier,
    progressToNextPct,
  };
}

export interface FaqItem {
  q: string;
  tag: string;
  a: string;
}

export const EXPLAINER_FAQS: FaqItem[] = [
  {
    tag: "BOOKMARK UX",
    q: "Why do I get a tiny ~0.008 SOL slice of my coin sent right back to me?",
    a: "Custom LP receipt tokens don't open cleanly inside the Pump.fun mobile app. Instead, Pump-Zap-LP carves out ~0.008 SOL of your own coin and boomerangs it right back to your wallet as a live remote control: tap 50% Send on it anytime to harvest SOL fees, or tap Max Send to close 100% into pure SOL.",
  },
  {
    tag: "VOLATILITY",
    q: "What if my coin pumps 50x or dumps 99% — does my bookmark still work?",
    a: "Yes. The engine tracks your Boomerang Bookmark by exact raw on-chain token units, never USD or SOL value. Whether your bookmark slice is worth $0.01 or $500 later, tapping 50% still harvests fees and tapping Max still executes a clean 100% exit.",
  },
  {
    tag: "ESCAPE HATCH",
    q: "What if I accidentally sell or transfer away my Boomerang Bookmark?",
    a: "You are never locked out. Simply send any tiny native SOL amount between 0.0005 and 0.01 SOL (e.g. 0.001 SOL) from the exact same Pump.fun wallet to your strategy handle (@zaplp, @uponlylp, or @wicklp) to force a full exit to SOL + refund your trigger SOL.",
  },
  {
    tag: "POOL BIRTHING",
    q: "What if my Pump.fun coin doesn't have a Meteora DLMM pool yet?",
    a: "If your deposit is at least 0.50 SOL, the engine automatically deploys a brand-new permissionless 100-bps Meteora DLMM pool for that token (both SPL and Token-2022 supported), opens your 69-bin position inside it, and credits you the +1,000 Zap Points Pool Pioneer bonus.",
  },
  {
    tag: "SAFETY CAPS",
    q: "What happens if I send over the 5.0 SOL beta cap or a coin hits 95% graduation?",
    a: "Deposits above 5.0 SOL are automatically refunded 100% in raw tokens before any swap or fee skim occurs. For ungraduated Pump.fun bonding-curve tokens, our background watcher exits your LP safely at 95% completion so you never get caught in PumpSwap migration pauses.",
  },
  {
    tag: "ZAP POINTS",
    q: "How do I register my wallet for Season 01 Zap Points?",
    a: "You don't need to register or connect a wallet. Every on-chain zap automatically binds Zap Points to the exact Pump.fun wallet address you sent from — earning on Entry size, Time-In-Range (5-min anti-wash window), real SOL swap fees harvested, Pool Pioneer deploys, and Auto-TP fills, all boosted 2.0x during Season 01 Genesis.",
  },
];

export interface VerifiedProofTx {
  id: string;
  token: string;
  mint: string;
  tokenStandard: "Token-2022" | "SPL";
  event: string;
  strategyHandle: string;
  resultText: string;
  poolAddress: string;
  txSignature: string;
  image: string;
}

/** Real verified Solana Mainnet proofs from live Pump.fun mobile app runs */
export const VERIFIED_MAINNET_PROOFS: VerifiedProofTx[] = [
  {
    id: "s3nd-pool",
    token: "$S3ND",
    mint: "7ohrTMvMus53asker4tj6YX5P8Gw1AjHHDiLcRuspump",
    tokenStandard: "Token-2022",
    event: "AUTO-POOL DEPLOY + OPEN LP",
    strategyHandle: "@zaplp",
    resultText: "0.9505 SOL · 69 Bins [-784..-716]",
    poolAddress: "CDcxHnpoRQybvdMCAjQiq9RYaWJCCjwBTAqQ2Y7waDkz",
    txSignature:
      "2PT7TD1eW9eZa8MdzZHUcT5kWD5t3FYMuhnW1RAVKo11Jad9b9DYq7DVtUNokdF489ZKSUkFPGUmnNZUe2ZyvUHD",
    image:
      "https://ipfs.io/ipfs/bafkreiblmbqpjhzlvpws7thktvyjgjwidr77zogik6dv3ro7xugcgii4nm",
  },
  {
    id: "s3nd-harvest",
    token: "$S3ND",
    mint: "7ohrTMvMus53asker4tj6YX5P8Gw1AjHHDiLcRuspump",
    tokenStandard: "Token-2022",
    event: "50% BOOKMARK → FEE HARVEST",
    strategyHandle: "@claimlp",
    resultText: "+0.01143 SOL Fees (6 min) + Bounce",
    poolAddress: "CDcxHnpoRQybvdMCAjQiq9RYaWJCCjwBTAqQ2Y7waDkz",
    txSignature:
      "2Xe1nDTQ34KL1J1JPMRxAguBMBVPMH73zoM6czL5poD4DtyNRok2V4ZzSazNEZCPeB6znLJHf16dCfF5jL2XGPng",
    image:
      "https://ipfs.io/ipfs/bafkreiblmbqpjhzlvpws7thktvyjgjwidr77zogik6dv3ro7xugcgii4nm",
  },
  {
    id: "s3nd-exit",
    token: "$S3ND",
    mint: "7ohrTMvMus53asker4tj6YX5P8Gw1AjHHDiLcRuspump",
    tokenStandard: "Token-2022",
    event: "MAX BOOKMARK → FULL EXIT",
    strategyHandle: "@zaplp",
    resultText: "+0.77692 SOL (+0.057 Rent Refund)",
    poolAddress: "CDcxHnpoRQybvdMCAjQiq9RYaWJCCjwBTAqQ2Y7waDkz",
    txSignature:
      "3u1P1beFW6c8vY264irh6pFxD1S88HwfVyoqiKRRsSR8czfUQwhCsiLtyyPBACNricxczbET3hhUFS5buqY8Bwzg",
    image:
      "https://ipfs.io/ipfs/bafkreiblmbqpjhzlvpws7thktvyjgjwidr77zogik6dv3ro7xugcgii4nm",
  },
  {
    id: "fartcoin-open",
    token: "$Fartcoin",
    mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump",
    tokenStandard: "SPL",
    event: "69-BIN LP OPEN",
    strategyHandle: "@zaplp",
    resultText: "0.3198 SOL · Bins [65..133]",
    poolAddress: "6wJ7W3oHj7ex6MVFp2o26NSof3aey7U8Brs8E371WCXA",
    txSignature:
      "UrfN7wVmyWTiCzVaRp8QvoCycugBZfzSrNsY9rVkpoephUGmmsPV5XkMssPMHqw9Rbi2qfaw7kCFZE9mX1n7aAY",
    image:
      "https://ipfs.io/ipfs/QmQr3Fz4h1etNsF7oLGMRHiCzhB5y9a7GjyodnF7zLHK1g",
  },
  {
    id: "fartcoin-exit",
    token: "$Fartcoin",
    mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump",
    tokenStandard: "SPL",
    event: "FULL EXIT + POSITIONV2 CLOSE",
    strategyHandle: "@zaplp",
    resultText: "+0.16679 SOL Final Tranche + Rent",
    poolAddress: "6wJ7W3oHj7ex6MVFp2o26NSof3aey7U8Brs8E371WCXA",
    txSignature:
      "uBGaWeg2QKeugE8ciZyy51Cs51tod7nJZXJWVkUTEGGZL2RNw7D3p9ccgSeyhoUR2H4gfTjHHY8fQUSvmQ3XTMc",
    image:
      "https://ipfs.io/ipfs/QmQr3Fz4h1etNsF7oLGMRHiCzhB5y9a7GjyodnF7zLHK1g",
  },
];

export interface BinBar {
  index: number;
  relIndex: number;
  priceDeltaPct: number;
  weight: number;
  side: "SOL" | "ACTIVE" | "TOKEN";
  isActive: boolean;
}

export function generate69BinDistribution(
  strategy: StrategyId,
  priceShiftPct = 0,
  binStepBps = 100
): {
  bars: BinBar[];
  activeIndex: number;
  solSharePct: number;
  tokenSharePct: number;
  autoTpTriggered: boolean;
  outOfRangeDown: boolean;
  simulatedDynamicFeePct: number;
  simulatedFeesEarnedSol: number;
} {
  const totalBins = 69;
  const meta = STRATEGIES[strategy];
  const baseActiveIdx =
    strategy === "BALANCED" ? 24 : strategy === "UPONLY" ? 0 : 45;

  const stepRatio = 1 + binStepBps / 10_000;
  const shiftBins =
    priceShiftPct === 0
      ? 0
      : Math.round(
          Math.log(Math.max(0.2, 1 + priceShiftPct / 100)) / Math.log(stepRatio)
        );

  const unclampedActive = baseActiveIdx + shiftBins;
  const activeIndex = Math.max(0, Math.min(totalBins - 1, unclampedActive));
  const autoTpTriggered = unclampedActive >= totalBins - 1;
  const outOfRangeDown = strategy !== "UPONLY" && unclampedActive <= 0;

  const bars: BinBar[] = [];
  let solWeightSum = 0;
  let tokenWeightSum = 0;

  for (let i = 0; i < totalBins; i++) {
    const relFromBase = i - baseActiveIdx;
    const priceDeltaPct =
      relFromBase < 0
        ? (relFromBase / Math.max(1, baseActiveIdx)) * Math.abs(meta.minDeltaPct)
        : (relFromBase / Math.max(1, totalBins - 1 - baseActiveIdx)) * meta.maxDeltaPct;

    let weight = 0;
    if (strategy === "BALANCED") {
      weight = i < baseActiveIdx ? 0.56 : i === baseActiveIdx ? 0.68 : 0.66;
      weight += Math.sin(i * 0.4) * 0.025;
    } else if (strategy === "UPONLY") {
      if (i === 0) {
        weight = 0.04;
      } else {
        const t = i / (totalBins - 1);
        weight = 0.14 + Math.pow(t, 1.55) * 0.86;
      }
    } else {
      if (i <= baseActiveIdx) {
        const distDown = (baseActiveIdx - i) / Math.max(1, baseActiveIdx);
        weight = 0.15 + Math.pow(distDown, 1.45) * 0.85;
      } else {
        const distUp = (i - baseActiveIdx) / Math.max(1, totalBins - 1 - baseActiveIdx);
        weight = 0.15 + Math.pow(distUp, 1.4) * 0.78;
      }
    }

    weight = Math.max(0.04, Math.min(1, weight));
    const isActive = i === activeIndex && !autoTpTriggered && !outOfRangeDown;
    const side: BinBar["side"] = autoTpTriggered
      ? "SOL"
      : outOfRangeDown
        ? "TOKEN"
        : isActive
          ? "ACTIVE"
          : i < activeIndex
            ? "SOL"
            : "TOKEN";

    if (side === "SOL") solWeightSum += weight;
    else if (side === "TOKEN") tokenWeightSum += weight;
    else {
      solWeightSum += weight * 0.5;
      tokenWeightSum += weight * 0.5;
    }

    bars.push({
      index: i,
      relIndex: i - activeIndex,
      priceDeltaPct,
      weight,
      side,
      isActive,
    });
  }

  const totalW = Math.max(0.001, solWeightSum + tokenWeightSum);
  const absMove = Math.abs(priceShiftPct);
  const baseDynamicFee =
    strategy === "WICK"
      ? 1.0 + Math.min(8.5, absMove * 0.14)
      : strategy === "UPONLY"
        ? 1.0 + Math.min(5.0, Math.max(0, priceShiftPct) * 0.04)
        : 1.0 + Math.min(6.0, absMove * 0.06);

  return {
    bars,
    activeIndex,
    solSharePct: Math.round((solWeightSum / totalW) * 100),
    tokenSharePct: Math.round((tokenWeightSum / totalW) * 100),
    autoTpTriggered,
    outOfRangeDown,
    simulatedDynamicFeePct: Number(baseDynamicFee.toFixed(2)),
    simulatedFeesEarnedSol: Number(
      (0.012 + absMove * (strategy === "WICK" ? 0.0024 : 0.0014)).toFixed(4)
    ),
  };
}

export function shortAddr(addr: string, head = 4, tail = 4): string {
  if (!addr || addr.length <= head + tail + 2) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}
