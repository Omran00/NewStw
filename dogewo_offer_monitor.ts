/*
DOGEWO21 Offer Monitor (TypeScript)

Purpose: Poll https://www.dogewo21.de/wohnung-mieten-in-dortmund and notify you when new residential offers appear.

Features:
- Uses conditional GET via ETag/Last-Modified when available
- Parses page with cheerio
- Stores last-seen offers in a local JSON file and notifies on new ones
- Built-in support for Telegram / Webhook / Email notifications (configurable via env vars)
- Runs as a simple interval (default: every 2 minutes)

Usage:
1. Ensure dependencies are installed (same as stwdo-offer-monitor)
2. Create/Update .env file
3. Run with ts-node:
   npx ts-node dogewo_offer_monitor.ts
*/

import axios from "axios";
import type { AxiosRequestConfig } from "axios";
import * as cheerio from "cheerio";
import fs from "fs-extra";
import * as path from "path";
import * as dotenv from "dotenv";
import * as http from "http";
import { HttpsProxyAgent } from "https-proxy-agent";

dotenv.config();

const MONITOR_URL = process.env.DOGEWO_MONITOR_URL || "https://www.dogewo21.de/wohnung-mieten-in-dortmund";
const POLL_INTERVAL_SECONDS = Number(process.env.POLL_INTERVAL_SECONDS || "120");
const STORAGE_FILE = path.resolve(process.cwd(), "dogewo-last.json");
const META_FILE = path.resolve(process.cwd(), "dogewo-meta.json");

// Notification method: "telegram" | "webhook" | "email" | "console"
const NOTIFY_METHOD = (process.env.NOTIFY_METHOD || "console").toLowerCase();
const PERIODIC_CALL_URL = process.env.PERIODIC_CALL_URL;
const PERIODIC_CALL_SECONDS = Number(process.env.PERIODIC_CALL_SECONDS || "120");
const USE_PROXY = process.env.USE_PROXY === "true";

// Telegram config
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

// Proxy config
const PROXY_HOST = process.env.PROXY_HOST;
const PROXY_PORT = process.env.PROXY_PORT ? Number(process.env.PROXY_PORT) : undefined;
const PROXY_USERNAME = process.env.PROXY_USERNAME;
const PROXY_PASSWORD = process.env.PROXY_PASSWORD;

const proxyUrl = (PROXY_HOST && PROXY_PORT)
  ? `http://${PROXY_USERNAME && PROXY_PASSWORD ? `${PROXY_USERNAME}:${PROXY_PASSWORD}@` : ""}${PROXY_HOST}:${PROXY_PORT}`
  : undefined;

const httpsAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

// Webhook
const WEBHOOK_URL = process.env.WEBHOOK_URL;

async function loadLastSeen(): Promise<{ offers: string[] }> {
  try {
    if (!await fs.pathExists(STORAGE_FILE)) return { offers: [] };
    const data = await fs.readJson(STORAGE_FILE);
    if (!data || !Array.isArray(data.offers)) return { offers: [] };
    return data;
  } catch (e) {
    console.warn("Warning: Could not read last seen file, starting with empty list.");
    return { offers: [] };
  }
}

async function saveLastSeen(data: { offers: string[] }) {
  await fs.writeJson(STORAGE_FILE, data, { spaces: 2 });
}

async function loadMeta(): Promise<any> {
  try {
    if (!await fs.pathExists(META_FILE)) return {};
    return await fs.readJson(META_FILE);
  } catch (e) {
    return {};
  }
}

async function saveMeta(meta: any) {
  await fs.writeJson(META_FILE, meta, { spaces: 2 });
}

function extractOffersFromHtml(html: string): { id: string; title: string; url: string }[] {
  const $ = cheerio.load(html);
  const offersMap = new Map<string, { id: string; title: string; url: string }>();

  // Extract from section.housing-teaser
  $("section.housing-teaser .row.justify-content-center.mb-30").each((i: number, el: any) => {
    const txtContainer = $(el).find(".txt");
    const linkEl = txtContainer.find("a[href^='/wohnung-mieten-in-dortmund/']");
    const href = linkEl.attr("href");
    if (!href) return;

    const title = linkEl.find("h3.title").text().trim();
    const cityPart = txtContainer.find(".marker span").text().replace(/\s+/g, ' ').trim();

    // Details extraction
    const details: string[] = [];
    txtContainer.find(".row.d-flex.justify-content-between .col-auto").each((j, detailEl) => {
      const label = $(detailEl).find("strong").text().trim();
      const value = $(detailEl).find("span").text().trim();
      if (label && value) details.push(`${label}: ${value}`);
    });

    const fullTitle = `${title} (${cityPart}) - ${details.join(", ")}`;
    const absoluteUrl = new URL(href, "https://www.dogewo21.de").toString();
    const id = absoluteUrl;

    offersMap.set(id, { id, title: fullTitle, url: absoluteUrl });
  });

  return Array.from(offersMap.values());
}

async function notifyNewOffers(newOffers: { id: string; title: string; url: string }[]) {
  if (!newOffers.length) return;

  const lines = newOffers.map(o => `• ${o.title}\n  Link: ${o.url}`);
  const message = `Neue DOGEWO21 Wohnungsangebote gefunden (${new Date().toLocaleString()}):\n\n${lines.join("\n\n")}`;

  switch (NOTIFY_METHOD) {
    case "telegram":
      if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
        console.error("Telegram selected but TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing in env.");
        break;
      }
      console.log(`Sending Telegram notification...`);
      try {
        await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
          chat_id: TELEGRAM_CHAT_ID,
          text: message,
          disable_web_page_preview: false,
        }, {
          httpsAgent: USE_PROXY ? httpsAgent : undefined,
          proxy: false,
          timeout: 15_000,
        });
        console.log("✅ Sent Telegram notification");
      } catch (err: any) {
        console.error("❌ Telegram notify error:", err.message || err);
      }
      break;

    case "webhook":
      if (!WEBHOOK_URL) {
        console.error("Webhook selected but WEBHOOK_URL is missing in env.");
        break;
      }
      try {
        await axios.post(WEBHOOK_URL, { content: message });
        console.log("✅ Sent webhook notification");
      } catch (err: any) {
        console.error("❌ Webhook notify error", err.message || err);
      }
      break;

    default:
      console.log(message);
  }
}

async function checkOnce() {
  const meta = await loadMeta();
  const headers: Record<string, string> = { "User-Agent": "dogewo-offer-monitor/1.0 (+https://github.com)" };
  if (meta.etag) headers["If-None-Match"] = meta.etag;
  if (meta.lastModified) headers["If-Modified-Since"] = meta.lastModified;

  const axiosConfig: AxiosRequestConfig = {
    url: MONITOR_URL,
    method: "GET",
    headers,
    responseType: "text",
    validateStatus: s => (s >= 200 && s < 300) || s === 304,
    timeout: 30_000,
  };

  try {
    const res = await axios(axiosConfig);
    if (res.status === 304) {
      console.log(new Date().toLocaleString(), "- Not modified (304). No changes.");
      return;
    }

    console.log(new Date().toLocaleString(), `- Successfully fetched ${MONITOR_URL} (Status: ${res.status})`);

    const newMeta = { ...meta };
    if (res.headers["etag"]) newMeta.etag = res.headers["etag"];
    if (res.headers["last-modified"]) newMeta.lastModified = res.headers["last-modified"];
    await saveMeta(newMeta);

    const html = typeof res.data === "string" ? res.data : "";
    const offers = extractOffersFromHtml(html);

    let last;
    try {
      last = await loadLastSeen();
    } catch (e) {
      console.error("Failed to load last seen offers, skipping this check to avoid data loss.");
      return;
    }

    const lastSeenIds = new Set<string>(last.offers || []);
    const newOffers = offers.filter(o => !lastSeenIds.has(o.id));

    if (newOffers.length) {
      console.log(new Date().toLocaleString(), "- Detected new offers:", newOffers.map(o => o.title));
      await notifyNewOffers(newOffers);

      newOffers.forEach(o => lastSeenIds.add(o.id));
      await saveLastSeen({ offers: Array.from(lastSeenIds) });
    } else {
      console.log(new Date().toLocaleString(), "- No new offers (count:", offers.length, ")");
    }
  } catch (err: any) {
    console.error("Fetch or processing error:", err.message || err);
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function runPeriodicJob() {
  if (!PERIODIC_CALL_URL) return;
  while (true) {
    try {
      console.log(`[${new Date().toLocaleString()}] Periodic job: Calling ${PERIODIC_CALL_URL}`);
      await axios.get(PERIODIC_CALL_URL, {
        timeout: 20_000,
      });
      console.log(`[${new Date().toLocaleString()}] Periodic job: Success ✅`);
    } catch (err: any) {
      console.error(`[${new Date().toLocaleString()}] Periodic job error:`, err.message || err);
    }
    await sleep(PERIODIC_CALL_SECONDS * 1000);
  }
}

async function main() {
  console.log("Starting DOGEWO21 offer monitor for:", MONITOR_URL);

  // Send a test notification on startup
  await notifyNewOffers([{
    id: "startup-test",
    title: "DOGEWO21 Monitor Test-Benachrichtigung (Programmstart)",
    url: MONITOR_URL
  }]);

  const PORT = process.env.PORT || 7861;
  http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("OK");
  }).listen(PORT, () => {
    console.log(`Health check server listening on port ${PORT}`);
  });

  runPeriodicJob().catch(err => console.error("Periodic job critical error:", err));

  while (true) {
    try {
      await checkOnce();
    } catch (err) {
      console.error("Main loop error:", err);
    }
    await sleep(POLL_INTERVAL_SECONDS * 1000);
  }
}

main().catch(err => {
  console.error("Critical error:", err);
  process.exit(1);
});
