#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, Page } from "playwright";
import * as fs from "fs";

// ─── Browser singleton ───────────────────────────────────────────────────────

let browser: Browser | null = null;

/**
 * Returns the path to the full Chromium binary if available. Passing this as
 * executablePath forces Playwright to use the full Chrome binary instead of
 * chrome-headless-shell, which can crash on JavaScript-heavy pages (e.g. eBay)
 * in some environments. Falls back to Playwright's default if unavailable.
 */
function fullChromiumPath(): string | undefined {
  try {
    const p = chromium.executablePath();
    return fs.existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

async function getBrowser(): Promise<Browser> {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      executablePath: fullChromiumPath(),
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
  }
  return browser;
}

async function newPage(): Promise<Page> {
  const b = await getBrowser();
  const ctx = await b.newContext({
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
  });
  return ctx.newPage();
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function ebayUrl(path: string): string {
  return `https://www.ebay.com${path}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeText(page: Page, selector: string): Promise<string> {
  try {
    return (await page.textContent(selector, { timeout: 3000 })) ?? "";
  } catch {
    return "";
  }
}

// ─── Tool implementations ────────────────────────────────────────────────────

async function searchProducts(args: {
  query: string;
  max_results?: number;
  min_price?: number;
  max_price?: number;
  condition?: string;
  sort?: string;
}): Promise<string> {
  const page = await newPage();
  try {
    const params = new URLSearchParams({ _nkw: args.query });
    if (args.min_price) params.set("_udlo", String(args.min_price));
    if (args.max_price) params.set("_udhi", String(args.max_price));
    if (args.condition) params.set("LH_ItemCondition", args.condition);
    if (args.sort) params.set("_sop", args.sort);

    await page.goto(ebayUrl(`/sch/i.html?${params}`), { waitUntil: "domcontentloaded" });
    try { await page.waitForSelector(".s-card", { timeout: 5000 }); } catch { /* no results */ }

    const items = await page.evaluate((maxResults: number) => {
      const cards = Array.from(document.querySelectorAll(".s-card")).slice(0, maxResults + 5);
      return cards.map((card) => {
        const title =
          card.querySelector(".s-card__title")?.textContent
            ?.replace("Opens in a new window or tab", "")
            ?.trim() ?? "";
        const price = card.querySelector(".s-card__price")?.textContent?.trim() ?? "";
        const url = (card.querySelector("a.s-card__link") as HTMLAnchorElement)?.href ?? "";
        const condition = card.querySelector(".s-card__subtitle")?.textContent?.trim() ?? "";
        const rows = Array.from(card.querySelectorAll(".s-card__attribute-row span"))
          .map((el) => el.textContent?.trim())
          .filter(Boolean) as string[];
        const shipping = rows.find((t) => /delivery|shipping/i.test(t)) ?? "";
        const bids = "";
        const itemId = url.match(/\/itm\/(\d+)/)?.[1] ?? "";
        return { itemId, title, price, condition, shipping, bids, url };
      }).filter((i) => i.title && i.title !== "Shop on eBay" && i.itemId && i.itemId !== "123456")
        .slice(0, maxResults);
    }, args.max_results ?? 10);

    return JSON.stringify({ query: args.query, count: items.length, results: items }, null, 2);
  } finally {
    await page.close();
  }
}

async function getItemDetails(args: { item_id: string }): Promise<string> {
  const page = await newPage();
  try {
    // Warm up session via search page — direct item links trigger bot detection
    await page.goto(ebayUrl("/sch/i.html?_nkw=tablet"), { waitUntil: "domcontentloaded" });
    try { await page.waitForSelector(".s-card", { timeout: 5000 }); } catch { /* ok */ }
    await page.goto(ebayUrl(`/itm/${args.item_id}`), { waitUntil: "domcontentloaded" });
    try { await page.waitForSelector("h1", { timeout: 5000 }); } catch { /* ok */ }

    const details = await page.evaluate(() => {
      const get = (sel: string) =>
        document.querySelector(sel)?.textContent?.trim() ?? "";

      const title = get("h1 span.ux-textspans") || get("h1");
      const price = get("[class*=x-price-primary] span.ux-textspans--BOLD") ||
        get("[class*=x-price-primary] span");
      const condition = get(".x-item-condition-text .ux-textspans");
      const seller =
        get(".ux-seller-section__item--seller a") || get(".x-seller-account-text");
      const sellerRating = get(".ux-seller-section__item--feedback");
      const bids = get(".x-bid-count") || get(".vi-qtyS-bid-cnt");
      const timeLeft = get(".x-time-left .ux-textspans") || get(".vi-tm-left");
      const buyItNowPrice = get(".x-bin-price__content [class*=x-price-primary] span");

      // All label/value pairs (shipping, location, returns, specs, etc.)
      const descItems: string[] = [];
      document.querySelectorAll(".ux-labels-values").forEach((el) => {
        const label = el.querySelector(".ux-labels-values__labels")?.textContent?.trim() ?? "";
        const value = el.querySelector(".ux-labels-values__values")?.textContent?.trim() ?? "";
        if (label && value) descItems.push(`${label}: ${value}`);
      });

      const images: string[] = [];
      document.querySelectorAll(".ux-image-carousel-item img").forEach((img) => {
        const src = (img as HTMLImageElement).src;
        if (src && !src.includes("data:")) images.push(src);
      });

      return {
        title,
        price,
        buyItNowPrice,
        condition,
        bids,
        timeLeft,
        seller,
        sellerRating,
        specs: descItems.slice(0, 20),
        images: images.slice(0, 5),
      };
    });

    return JSON.stringify({ itemId: args.item_id, ...details }, null, 2);
  } finally {
    await page.close();
  }
}

async function trackBids(args: { item_id: string }): Promise<string> {
  const page = await newPage();
  try {
    await page.goto(ebayUrl(`/bfl/viewbids/${args.item_id}`), { waitUntil: "domcontentloaded" });

    const bidData = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll(".ui-component-table__body tr, .bfl-row"));
      const bids = rows.map((row) => {
        const cols = Array.from(row.querySelectorAll("td, .bfl-col"));
        return {
          bidder: cols[0]?.textContent?.trim() ?? "",
          amount: cols[1]?.textContent?.trim() ?? "",
          time: cols[2]?.textContent?.trim() ?? "",
        };
      }).filter((b) => b.bidder || b.amount);

      const currentBid = document.querySelector(".x-bid-count")?.textContent?.trim() ??
        document.querySelector(".vi-qtyS-bid-cnt")?.textContent?.trim() ?? "";
      const timeLeft = document.querySelector(".x-time-left .ux-textspans")?.textContent?.trim() ?? "";
      const totalBids = bids.length;

      return { currentBid, timeLeft, totalBids, bids };
    });

    // Fallback: parse item page if bid page unavailable
    if (!bidData.bids.length) {
      await page.goto(ebayUrl(`/itm/${args.item_id}`), { waitUntil: "domcontentloaded" });
      const fallback = await page.evaluate(() => ({
        currentBid: document.querySelector(".x-price-primary span.ux-textspans")?.textContent?.trim() ?? "",
        timeLeft: document.querySelector(".x-time-left .ux-textspans")?.textContent?.trim() ?? "",
        totalBids: document.querySelector(".x-bid-count")?.textContent?.trim() ?? "0",
        bids: [],
      }));
      return JSON.stringify({ itemId: args.item_id, ...fallback }, null, 2);
    }

    return JSON.stringify({ itemId: args.item_id, ...bidData }, null, 2);
  } finally {
    await page.close();
  }
}

async function placeBid(args: {
  item_id: string;
  bid_amount: number;
  username: string;
  password: string;
}): Promise<string> {
  const page = await newPage();
  try {
    // Sign in
    await page.goto(ebayUrl("/signin/"), { waitUntil: "domcontentloaded" });
    await page.fill("#userid", args.username);
    await page.click("#signin-continue-btn");
    await page.waitForSelector("#pass", { timeout: 5000 });
    await page.fill("#pass", args.password);
    await page.click("#sgnBt");
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 });

    // Navigate to item
    await page.goto(ebayUrl(`/itm/${args.item_id}`), { waitUntil: "domcontentloaded" });

    // Enter bid amount
    const bidInput = await page.$("input#MaxBid, input[name='maxbid']");
    if (!bidInput) {
      return JSON.stringify({ success: false, error: "No bid input found — item may not be an auction" });
    }

    await bidInput.fill(String(args.bid_amount));
    await page.click("a.btn-prim[href*='placebit'], button#bidBtn_btn, #bidbutton");
    await sleep(2000);

    // Confirm page
    const confirmBtn = await page.$("button#confirmBidBtn_btn, button#confirm-bid-btn, #reviewBid button");
    if (confirmBtn) {
      await confirmBtn.click();
      await sleep(2000);
    }

    const result = await safeText(page, ".bid-status, .vi-bid-action-txt, h1.y-h1");
    return JSON.stringify({
      success: true,
      itemId: args.item_id,
      bidAmount: args.bid_amount,
      status: result || "Bid placed — check eBay for confirmation",
    });
  } catch (err: unknown) {
    return JSON.stringify({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await page.close();
  }
}

async function buyItNow(args: {
  item_id: string;
  username: string;
  password: string;
  quantity?: number;
}): Promise<string> {
  const page = await newPage();
  try {
    // Sign in
    await page.goto(ebayUrl("/signin/"), { waitUntil: "domcontentloaded" });
    await page.fill("#userid", args.username);
    await page.click("#signin-continue-btn");
    await page.waitForSelector("#pass", { timeout: 5000 });
    await page.fill("#pass", args.password);
    await page.click("#sgnBt");
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 });

    // Navigate to item
    await page.goto(ebayUrl(`/itm/${args.item_id}`), { waitUntil: "domcontentloaded" });

    // Set quantity if needed
    if (args.quantity && args.quantity > 1) {
      const qtyInput = await page.$("input#qtyTextBox, input[name='quantity']");
      if (qtyInput) {
        await qtyInput.fill(String(args.quantity));
      }
    }

    // Click Buy It Now
    const binBtn = await page.$("a#binBtn_btn, button#binBtn_btn, a[href*='bin'], .x-btn-primary a");
    if (!binBtn) {
      return JSON.stringify({ success: false, error: "Buy It Now not available for this item" });
    }
    await binBtn.click();
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 });

    const pageTitle = await safeText(page, "h1, .page-title");
    const orderTotal = await safeText(page, ".order-total, .orderTotal, .vi-price");

    return JSON.stringify({
      success: true,
      itemId: args.item_id,
      quantity: args.quantity ?? 1,
      orderTotal,
      status: pageTitle || "Proceeded to checkout — review your order on eBay",
      note: "Complete payment on eBay checkout page",
    });
  } catch (err: unknown) {
    return JSON.stringify({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await page.close();
  }
}

async function viewOrderHistory(args: {
  username: string;
  password: string;
  days?: number;
}): Promise<string> {
  const page = await newPage();
  try {
    // Sign in
    await page.goto(ebayUrl("/signin/"), { waitUntil: "domcontentloaded" });
    await page.fill("#userid", args.username);
    await page.click("#signin-continue-btn");
    await page.waitForSelector("#pass", { timeout: 5000 });
    await page.fill("#pass", args.password);
    await page.click("#sgnBt");
    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 });

    // Go to purchase history
    const filter = args.days ?? 60;
    await page.goto(
      ebayUrl(`/mye/myebay/purchase?filter=days:${filter}`),
      { waitUntil: "domcontentloaded" }
    );

    const orders = await page.evaluate(() => {
      const items = Array.from(
        document.querySelectorAll(".purchase-history-item, .m-item-listing-action-area, [data-testid='item-card']")
      );
      return items.map((item) => {
        const title = item.querySelector(".item-title a, .s-item__title, [data-testid='item-title']")?.textContent?.trim() ?? "";
        const price = item.querySelector(".transaction-price, .s-item__price, [data-testid='item-price']")?.textContent?.trim() ?? "";
        const status = item.querySelector(".purchase-status, .order-status, [data-testid='item-status']")?.textContent?.trim() ?? "";
        const orderId = item.querySelector("[data-testid='order-id']")?.textContent?.trim() ?? "";
        const date = item.querySelector(".order-date, [data-testid='order-date']")?.textContent?.trim() ?? "";
        const trackingUrl = (item.querySelector("a[href*='track']") as HTMLAnchorElement)?.href ?? "";
        return { orderId, title, price, status, date, trackingUrl };
      }).filter((o) => o.title);
    });

    return JSON.stringify({
      username: args.username,
      periodDays: filter,
      orderCount: orders.length,
      orders,
    }, null, 2);
  } catch (err: unknown) {
    return JSON.stringify({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await page.close();
  }
}

async function trackShipment(args: {
  tracking_number?: string;
  item_id?: string;
  username?: string;
  password?: string;
}): Promise<string> {
  const page = await newPage();
  try {
    if (args.tracking_number) {
      // Direct tracking via eBay tracking page
      await page.goto(
        ebayUrl(`/usr/trackpackage?tracking_number=${encodeURIComponent(args.tracking_number)}`),
        { waitUntil: "domcontentloaded" }
      );

      const trackingInfo = await page.evaluate(() => {
        const status = document.querySelector(".tracking-status, .tc-status")?.textContent?.trim() ?? "";
        const location = document.querySelector(".tracking-location, .tc-location")?.textContent?.trim() ?? "";
        const eta = document.querySelector(".tracking-eta, .estimated-delivery")?.textContent?.trim() ?? "";

        const events = Array.from(document.querySelectorAll(".tracking-event, .tc-event")).map((ev) => ({
          date: ev.querySelector(".tracking-date, .tc-date")?.textContent?.trim() ?? "",
          description: ev.querySelector(".tracking-desc, .tc-desc")?.textContent?.trim() ?? "",
          location: ev.querySelector(".tracking-loc, .tc-loc")?.textContent?.trim() ?? "",
        }));

        return { status, location, eta, events };
      });

      return JSON.stringify({
        trackingNumber: args.tracking_number,
        ...trackingInfo,
      }, null, 2);
    }

    if (args.item_id && args.username && args.password) {
      // Sign in and find tracking from order
      await page.goto(ebayUrl("/signin/"), { waitUntil: "domcontentloaded" });
      await page.fill("#userid", args.username);
      await page.click("#signin-continue-btn");
      await page.waitForSelector("#pass", { timeout: 5000 });
      await page.fill("#pass", args.password);
      await page.click("#sgnBt");
      await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 });

      await page.goto(ebayUrl("/mye/myebay/purchase"), { waitUntil: "domcontentloaded" });

      const tracking = await page.evaluate((itemId: string) => {
        const items = Array.from(document.querySelectorAll("[data-itemid], .m-item-listing"));
        for (const item of items) {
          if (item.getAttribute("data-itemid") === itemId || item.innerHTML.includes(itemId)) {
            const trackLink = item.querySelector("a[href*='track']") as HTMLAnchorElement;
            const status = item.querySelector(".purchase-status")?.textContent?.trim() ?? "";
            const trackingNum = item.querySelector("[data-tracking]")?.getAttribute("data-tracking") ?? "";
            return { trackingLink: trackLink?.href ?? "", status, trackingNumber: trackingNum };
          }
        }
        return null;
      }, args.item_id);

      if (tracking?.trackingLink) {
        await page.goto(tracking.trackingLink, { waitUntil: "domcontentloaded" });
        const detail = await page.evaluate(() => ({
          status: document.querySelector(".tracking-status")?.textContent?.trim() ?? "",
          eta: document.querySelector(".estimated-delivery")?.textContent?.trim() ?? "",
        }));
        return JSON.stringify({ itemId: args.item_id, ...tracking, ...detail }, null, 2);
      }

      return JSON.stringify({
        itemId: args.item_id,
        status: tracking?.status ?? "Tracking info not found",
        note: "Item may not have shipped yet or tracking not available",
      }, null, 2);
    }

    return JSON.stringify({ error: "Provide tracking_number or item_id with credentials" });
  } catch (err: unknown) {
    return JSON.stringify({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await page.close();
  }
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: "search_products",
    description: "Search eBay for products by keyword, with optional filters for price, condition, and sort order.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords" },
        max_results: { type: "number", description: "Max results to return (default 10)" },
        min_price: { type: "number", description: "Minimum price filter (USD)" },
        max_price: { type: "number", description: "Maximum price filter (USD)" },
        condition: {
          type: "string",
          description: "Item condition code: 1000=New, 2000=Refurbished, 3000=Used",
          enum: ["1000", "2000", "3000"],
        },
        sort: {
          type: "string",
          description: "Sort: 12=Best Match, 15=Time:ending soonest, 16=Time:newly listed, 3=Price+shipping:lowest",
          enum: ["12", "15", "16", "3"],
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_item_details",
    description: "Get full details for an eBay item by its item ID, including price, condition, seller info, and specs.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "eBay item ID (numeric string)" },
      },
      required: ["item_id"],
    },
  },
  {
    name: "track_bids",
    description: "View the current bid history and status for an eBay auction item.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "eBay auction item ID" },
      },
      required: ["item_id"],
    },
  },
  {
    name: "place_bid",
    description: "Place a bid on an eBay auction item. Requires eBay credentials.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "eBay auction item ID" },
        bid_amount: { type: "number", description: "Maximum bid amount in USD" },
        username: { type: "string", description: "eBay username or email" },
        password: { type: "string", description: "eBay password" },
      },
      required: ["item_id", "bid_amount", "username", "password"],
    },
  },
  {
    name: "buy_it_now",
    description: "Purchase an eBay item immediately using Buy It Now. Proceeds to checkout — final payment must be completed on eBay.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "eBay item ID" },
        username: { type: "string", description: "eBay username or email" },
        password: { type: "string", description: "eBay password" },
        quantity: { type: "number", description: "Quantity to purchase (default 1)" },
      },
      required: ["item_id", "username", "password"],
    },
  },
  {
    name: "view_order_history",
    description: "View your eBay purchase history. Requires eBay credentials.",
    inputSchema: {
      type: "object",
      properties: {
        username: { type: "string", description: "eBay username or email" },
        password: { type: "string", description: "eBay password" },
        days: { type: "number", description: "Number of past days to retrieve orders for (default 60)" },
      },
      required: ["username", "password"],
    },
  },
  {
    name: "track_shipment",
    description: "Track a shipment by tracking number, or look up tracking for a specific item from your order history.",
    inputSchema: {
      type: "object",
      properties: {
        tracking_number: { type: "string", description: "Shipment tracking number" },
        item_id: { type: "string", description: "eBay item ID (requires username/password)" },
        username: { type: "string", description: "eBay username (required if using item_id)" },
        password: { type: "string", description: "eBay password (required if using item_id)" },
      },
    },
  },
];

// ─── MCP Server ───────────────────────────────────────────────────────────────

const server = new Server(
  { name: "@striderlabs/mcp-ebay", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    let result: string;

    switch (name) {
      case "search_products":
        result = await searchProducts(args as Parameters<typeof searchProducts>[0]);
        break;
      case "get_item_details":
        result = await getItemDetails(args as Parameters<typeof getItemDetails>[0]);
        break;
      case "track_bids":
        result = await trackBids(args as Parameters<typeof trackBids>[0]);
        break;
      case "place_bid":
        result = await placeBid(args as Parameters<typeof placeBid>[0]);
        break;
      case "buy_it_now":
        result = await buyItNow(args as Parameters<typeof buyItNow>[0]);
        break;
      case "view_order_history":
        result = await viewOrderHistory(args as Parameters<typeof viewOrderHistory>[0]);
        break;
      case "track_shipment":
        result = await trackShipment(args as Parameters<typeof trackShipment>[0]);
        break;
      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }

    return { content: [{ type: "text", text: result }] };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────

process.on("SIGINT", async () => {
  if (browser) await browser.close();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  if (browser) await browser.close();
  process.exit(0);
});

// ─── Start ────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("@striderlabs/mcp-ebay MCP server running\n");
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err}\n`);
  process.exit(1);
});
