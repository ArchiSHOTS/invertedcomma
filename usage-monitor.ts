// Free-tier usage alarm.
//
// Render's Hobby plan suspends the site once the workspace sends 5 GB in a
// month, with no warning email. Neon's free plan has its own transfer cap. This
// module counts both from inside the app and emails the admin at 50% and 80%,
// so a bot burst is noticed while there's still headroom.
//
// Origin bytes are counted after compression (what Render bills), body only:
// headers and TLS add a few %, so treat it as a slight under-count. Neon bytes
// are the JSON-size estimates egress-metrics already makes for big reads.
// Counters are flushed to the DB every 10 min, so a crash loses at most that.

import type express from "express";
import { getInsight, setInsight } from "./db.ts";
import { sendEmail, emailEnabled } from "./email.ts";
import { takeNeonBytes } from "./egress-metrics.ts";

const GB = 1024 ** 3;
const LIMITS = {
  origin: Number(process.env.ORIGIN_BW_LIMIT_GB ?? 5) * GB,   // Render Hobby: 5 GB/month
  neon:   Number(process.env.NEON_EGRESS_LIMIT_GB ?? 5) * GB, // Neon free: 5 GB/month
};
const THRESHOLDS = [0.5, 0.8];
const FLUSH_MS = Number(process.env.USAGE_FLUSH_MS ?? 10 * 60_000);

type Usage = { originBytes: number; neonBytes: number; alerted: string[] };

let pendingOrigin = 0;
let pendingNeon = 0;
let current: Usage | null = null;

const monthKey = () => `usage:${new Date().toISOString().slice(0, 7)}`;

/** Mount before compression() so it sees the compressed bytes actually sent. */
export function usageCounter(): express.RequestHandler {
  return (_req, res, next) => {
    const write = res.write.bind(res) as any;
    const end = res.end.bind(res) as any;
    const size = (chunk: any, enc?: any) =>
      !chunk || typeof chunk === "function" ? 0
        : Buffer.isBuffer(chunk) ? chunk.length
        : Buffer.byteLength(String(chunk), typeof enc === "string" ? (enc as BufferEncoding) : "utf8");
    (res as any).write = (chunk: any, enc?: any, cb?: any) => { pendingOrigin += size(chunk, enc); return write(chunk, enc, cb); };
    (res as any).end = (chunk?: any, enc?: any, cb?: any) => { pendingOrigin += size(chunk, enc); return end(chunk, enc, cb); };
    next();
  };
}

async function flush(adminEmail: string) {
  const key = monthKey();
  if (!current || (current as any)._key !== key) {
    const saved = (await getInsight(key).catch(() => null)) as Usage | null;
    current = { originBytes: 0, neonBytes: 0, alerted: [], ...(saved || {}) };
    (current as any)._key = key;
  }
  pendingNeon += takeNeonBytes();
  current.originBytes += pendingOrigin; pendingOrigin = 0;
  current.neonBytes   += pendingNeon;   pendingNeon = 0;

  const fresh: string[] = [];
  for (const [name, used] of [["origin", current.originBytes], ["neon", current.neonBytes]] as const) {
    for (const t of THRESHOLDS) {
      const id = `${name}:${t}`;
      if (used >= LIMITS[name] * t && !current.alerted.includes(id)) fresh.push(id);
    }
  }
  if (fresh.length) {
    current.alerted.push(...fresh);
    const lines = fresh.map((id) => {
      const [name, t] = id.split(":");
      const used = name === "origin" ? current!.originBytes : current!.neonBytes;
      const label = name === "origin" ? "Render outbound bandwidth" : "Neon data transfer";
      return `<li><b>${label}</b> passed ${Math.round(Number(t) * 100)}%: ${(used / GB).toFixed(2)} GB of ${(LIMITS[name as "origin" | "neon"] / GB).toFixed(0)} GB this month.</li>`;
    });
    console.warn(`[usage] threshold crossed: ${fresh.join(", ")}`);
    if (adminEmail && emailEnabled()) {
      await sendEmail({
        to: adminEmail,
        subject: "Inverted Comma: free-tier usage alert",
        html: `<p>Usage this month (counted by the app):</p><ul>${lines.join("")}</ul>` +
              `<p>Check the Render and Neon dashboards. If it's a bot burst, Cloudflare → Security → Events shows who.</p>`,
      }).catch(() => false);
    }
  }
  const { _key, ...toSave } = current as any;
  await setInsight(key, toSave).catch(() => {});
}

export function startUsageMonitor(adminEmail: string) {
  setInterval(() => { flush(adminEmail).catch((e) => console.warn("[usage] flush failed:", e?.message)); }, FLUSH_MS).unref?.();
}

export function getUsage() {
  const c = current || { originBytes: 0, neonBytes: 0, alerted: [] };
  return {
    month: monthKey().slice(6),
    originGB: +((c.originBytes + pendingOrigin) / GB).toFixed(3),
    neonGB: +((c.neonBytes + pendingNeon) / GB).toFixed(3),
    originLimitGB: LIMITS.origin / GB,
    neonLimitGB: LIMITS.neon / GB,
    alerted: c.alerted,
  };
}
