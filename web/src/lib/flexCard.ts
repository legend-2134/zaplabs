import { STRATEGIES, type StrategyId } from "./data";

export interface FlexCardSpec {
  mode: "SIMULATOR" | "LIVE_POSITION";
  tokenSymbol: string;
  tokenName?: string;
  tokenImage?: string | null;
  strategyId: StrategyId;
  headlineValue: string; // e.g. "+1.84 SOL"
  headlineLabel: string; // e.g. "EST. 24H SOL SWAP FEES" or "LIVE SOL FEES FARMED"
  subHighlight: string;  // e.g. "10 SOL DEPOSIT · 671% APR"
  stats: Array<{ label: string; value: string; accent?: "green" | "orange" | "white" }>;
  footerLeft: string;    // e.g. "METEORA DLMM · 100 BPS BIN STEP" or "VAULT PDA · 2v1k...Dp4i"
}

function loadImg(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export async function renderFlexCardDataUrl(spec: FlexCardSpec): Promise<string> {
  const W = 1200;
  const H = 675;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;

  const strat = STRATEGIES[spec.strategyId];
  const proxiedTokenImg =
    spec.tokenImage && spec.tokenImage.startsWith("https://")
      ? `/api/img?url=${encodeURIComponent(spec.tokenImage)}`
      : null;
  const [sculptureImg, zIconImg, tokenIconImg] = await Promise.all([
    loadImg(strat.avatar),
    loadImg("/brand/x-icon-prism.png"),
    proxiedTokenImg ? loadImg(proxiedTokenImg) : Promise.resolve(null),
  ]);

  // 1. Deep Obsidian Studio Ground
  ctx.fillStyle = "#050506";
  ctx.fillRect(0, 0, W, H);

  // Subtle vermilion glow behind right sculpture
  const g1 = ctx.createRadialGradient(930, 320, 20, 930, 320, 440);
  g1.addColorStop(0, "rgba(255, 77, 0, 0.20)");
  g1.addColorStop(0.55, "rgba(255, 77, 0, 0.05)");
  g1.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);

  // Subtle emerald glow bottom-left
  const g2 = ctx.createRadialGradient(210, 560, 10, 210, 560, 380);
  g2.addColorStop(0, "rgba(0, 229, 138, 0.12)");
  g2.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);

  // Ultra-fine architectural grid
  ctx.strokeStyle = "rgba(255, 255, 255, 0.028)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 48) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
  for (let y = 0; y <= H; y += 48) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }

  // 2. Sculptural Glass Strategy Art on Right (seamless lighten blend removes pure black box!)
  if (sculptureImg) {
    ctx.save();
    ctx.globalCompositeOperation = "lighten";
    ctx.drawImage(sculptureImg, 675, 48, 480, 480);
    ctx.restore();
  }

  // 3. Top Header: Z-Monolith + ZAPLABS + Live Mode Pill
  if (zIconImg) {
    ctx.save();
    roundRect(ctx, 56, 46, 44, 44, 10);
    ctx.clip();
    ctx.drawImage(zIconImg, 56, 46, 44, 44);
    ctx.restore();
    ctx.strokeStyle = "rgba(255,255,255,0.18)";
    ctx.lineWidth = 1;
    roundRect(ctx, 56, 46, 44, 44, 10);
    ctx.stroke();
  }

  ctx.fillStyle = "#F7F6F2";
  ctx.font = "700 24px 'Space Grotesk', system-ui, sans-serif";
  ctx.fillText("ZAPLABS", 114, 76);

  // Mode status pill
  const isLive = spec.mode === "LIVE_POSITION";
  const pillText = isLive ? "●  LIVE ON-CHAIN LP" : "●  METEORA FEE SCANNER";
  ctx.font = "600 13px 'JetBrains Mono', monospace";
  const pillW = ctx.measureText(pillText).width + 28;
  roundRect(ctx, 252, 53, pillW, 30, 6);
  ctx.fillStyle = isLive ? "rgba(0, 229, 138, 0.12)" : "rgba(255, 77, 0, 0.14)";
  ctx.fill();
  ctx.strokeStyle = isLive ? "rgba(0, 229, 138, 0.45)" : "rgba(255, 77, 0, 0.45)";
  ctx.stroke();
  ctx.fillStyle = isLive ? "#00E58A" : "#FF6521";
  ctx.fillText(pillText, 266, 73);

  // 4. Token & Strategy Header (with circular coin icon if available!)
  ctx.fillStyle = "rgba(245, 244, 240, 0.56)";
  ctx.font = "600 15px 'JetBrains Mono', monospace";
  ctx.fillText(
    `${strat.handle.toUpperCase()}  ·  ${strat.shortTag}  ·  ${strat.rangeLabel.toUpperCase()}`,
    58,
    144
  );

  let symX = 56;
  if (tokenIconImg) {
    const r = 28;
    const cx = 56 + r;
    const cy = 186;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(tokenIconImg, cx - r, cy - r, r * 2, r * 2);
    ctx.restore();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    symX = 56 + r * 2 + 16;
  }

  ctx.fillStyle = "#F7F6F2";
  ctx.font = "700 54px 'Space Grotesk', system-ui, sans-serif";
  ctx.fillText(`$${spec.tokenSymbol.toUpperCase()}`, symX, 206);

  // 5. Giant Emerald SOL Fee Hero Number
  ctx.fillStyle = "rgba(245, 244, 240, 0.50)";
  ctx.font = "600 14px 'JetBrains Mono', monospace";
  ctx.fillText(spec.headlineLabel.toUpperCase(), 58, 274);

  ctx.fillStyle = "#00E58A";
  ctx.font = "700 94px 'Space Grotesk', system-ui, sans-serif";
  ctx.fillText(spec.headlineValue, 54, 366);

  ctx.fillStyle = "#FF6521";
  ctx.font = "600 18px 'JetBrains Mono', monospace";
  ctx.fillText(spec.subHighlight.toUpperCase(), 58, 408);

  // 6. 3 Glass Telemetry Cards
  const cardY = 452;
  const cardH = 112;
  const cardW = 212;
  const gap = 16;
  spec.stats.slice(0, 3).forEach((st, idx) => {
    const cx = 56 + idx * (cardW + gap);
    roundRect(ctx, cx, cardY, cardW, cardH, 10);
    ctx.fillStyle = "rgba(16, 16, 18, 0.88)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = "rgba(245, 244, 240, 0.48)";
    ctx.font = "600 12px 'JetBrains Mono', monospace";
    ctx.fillText(st.label.toUpperCase(), cx + 18, cardY + 34);

    ctx.fillStyle =
      st.accent === "green"
        ? "#00E58A"
        : st.accent === "orange"
          ? "#FF6521"
          : "#F7F6F2";
    ctx.font = "700 28px 'Space Grotesk', system-ui, sans-serif";
    ctx.fillText(st.value, cx + 18, cardY + 80);
  });

  // 7. Footer Proof Line
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.beginPath();
  ctx.moveTo(56, 606);
  ctx.lineTo(W - 56, 606);
  ctx.stroke();

  ctx.fillStyle = "rgba(245, 244, 240, 0.50)";
  ctx.font = "500 14px 'JetBrains Mono', monospace";
  ctx.fillText(spec.footerLeft.toUpperCase(), 56, 640);

  const rightTxt = "1-SEND PUMP.FUN LP   ·   ZAPLABS.FUN";
  const rw = ctx.measureText(rightTxt).width;
  ctx.fillStyle = "#FF550E";
  ctx.font = "700 14px 'JetBrains Mono', monospace";
  ctx.fillText(rightTxt, W - 56 - rw, 640);

  // Subtle outer obsidian border
  ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, W - 2, H - 2);

  return canvas.toDataURL("image/png");
}

export async function downloadFlexCard(spec: FlexCardSpec, filename?: string): Promise<string> {
  const dataUrl = await renderFlexCardDataUrl(spec);
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = filename || `zaplabs-${spec.tokenSymbol.toLowerCase().replace(/[^a-z0-9]/g, "")}-flex.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  return dataUrl;
}
