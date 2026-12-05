import type { IncomingMessage, ServerResponse } from "http";

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const reqUrl = new URL(req.url || "/api/img", "https://www.zaplabs.fun");
    const target = (reqUrl.searchParams.get("url") || "").trim();
    if (!target.startsWith("https://")) {
      res.statusCode = 400;
      res.end("Invalid URL");
      return;
    }

    const upstream = await fetch(target, {
      headers: { "User-Agent": "ZapLabs/2.0", Accept: "image/*" },
    });
    if (!upstream.ok) {
      res.statusCode = upstream.status;
      res.end("Upstream error");
      return;
    }

    const ct = upstream.headers.get("content-type") || "image/png";
    if (!ct.startsWith("image/")) {
      res.statusCode = 415;
      res.end("Not an image");
      return;
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.statusCode = 200;
    res.setHeader("Content-Type", ct);
    res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(buf);
  } catch {
    res.statusCode = 502;
    res.end("Proxy error");
  }
}
