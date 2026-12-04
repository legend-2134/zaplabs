import type { IncomingMessage, ServerResponse } from "http";

const VAULT_PROGRAM_ID = "BFsp8HhY7QvnVm9kpCgvBeJ4VmGXhxCjzbehcq22NEws";
const CONFIG_PDA = "9SQR22rk728iuWGdteeGsoFCSa51jQcYCGti9Z82zS8d";

export default async function handler(_req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");

  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  try {
    const rpcRes = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getSignaturesForAddress",
        params: [VAULT_PROGRAM_ID, { limit: 10 }],
      }),
    });
    if (!rpcRes.ok) throw new Error(`RPC HTTP ${rpcRes.status}`);
    const json = (await rpcRes.json()) as {
      result?: Array<{ signature: string; blockTime: number | null; err: unknown }>;
    };
    const recentTxs = (json.result ?? [])
      .filter((tx) => !tx.err)
      .slice(0, 8)
      .map((tx) => ({
        signature: tx.signature,
        blockTime: tx.blockTime,
      }));

    res.statusCode = 200;
    res.end(
      JSON.stringify({
        programId: VAULT_PROGRAM_ID,
        configPda: CONFIG_PDA,
        recentTxs,
        fetchedAt: new Date().toISOString(),
      })
    );
  } catch (err) {
    res.statusCode = 200;
    res.end(
      JSON.stringify({
        programId: VAULT_PROGRAM_ID,
        configPda: CONFIG_PDA,
        recentTxs: [],
        error: err instanceof Error ? err.message : "RPC unavailable",
        fetchedAt: new Date().toISOString(),
      })
    );
  }
}
