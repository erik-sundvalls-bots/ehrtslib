/**
 * End-to-end Playwright verification of lazy-loaded Z3 Web Workers in Demo and
 * TAAAT over plain static HTTP WITHOUT COOP/COEP headers (`crossOriginIsolated === false`).
 *
 * Skips gracefully when Chrome or built `docs/{demo,taaat}/vendor/z3/` assets
 * are unavailable (e.g. unit-only CI jobs without a browser).
 */

import { assert, assertEquals } from "jsr:@std/assert@1";
import { extname, join, normalize, resolve } from "jsr:@std/path@1";

const REPO_ROOT = resolve(new URL("../../../", import.meta.url).pathname);
const DOCS_DIR = join(REPO_ROOT, "docs");
const CHROME_PATHS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

async function fileExists(p: string): Promise<boolean> {
  try {
    await Deno.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function canRunBrowserTests(): Promise<{ ok: boolean; reason?: string }> {
  let hasChrome = false;
  for (const p of CHROME_PATHS) {
    if (await fileExists(p)) {
      hasChrome = true;
      break;
    }
  }
  if (!hasChrome) return { ok: false, reason: "Chrome binary not installed" };
  const required = [
    join(DOCS_DIR, "demo", "bundle.js"),
    join(DOCS_DIR, "demo", "vendor", "z3", "z3-built.wasm"),
    join(DOCS_DIR, "taaat", "bundle.js"),
    join(DOCS_DIR, "taaat", "vendor", "z3", "z3-built.wasm"),
  ];
  for (const p of required) {
    if (!(await fileExists(p))) {
      return { ok: false, reason: `Missing built asset: ${p}` };
    }
  }
  return { ok: true };
}

function startStaticServer(): {
  port: number;
  close: () => Promise<void>;
} {
  const ac = new AbortController();
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      signal: ac.signal,
      onListen: () => {},
    },
    async (req) => {
      const url = new URL(req.url);
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith("/")) rel += "index.html";
      const target = normalize(join(DOCS_DIR, rel));
      if (!target.startsWith(DOCS_DIR)) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        const body = await Deno.readFile(target);
        const contentType = MIME_TYPES[extname(target).toLowerCase()] ??
          "application/octet-stream";
        // Explicitly NO Cross-Origin-Opener-Policy or Cross-Origin-Embedder-Policy headers
        return new Response(body, {
          status: 200,
          headers: { "content-type": contentType },
        });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    },
  );
  const addr = server.addr as Deno.NetAddr;
  return {
    port: addr.port,
    close: async () => {
      ac.abort();
      await server.finished;
    },
  };
}

Deno.test({
  name:
    "Demo lazy-loads Z3 Web Worker without COOP/COEP headers (crossOriginIsolated === false)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const check = await canRunBrowserTests();
    if (!check.ok) {
      console.log(`Skipping Demo browser Z3 test: ${check.reason}`);
      return;
    }
    const { chromium } = await import("npm:playwright@1.50.1");
    const srv = startStaticServer();
    const browser = await chromium.launch({
      headless: true,
      channel: "chrome",
    });
    try {
      const page = await browser.newPage();
      const requests: string[] = [];
      const pageErrors: string[] = [];
      page.on("request", (req) => requests.push(req.url()));
      page.on("pageerror", (err) => pageErrors.push(err.message));

      const res = await page.goto(`http://127.0.0.1:${srv.port}/demo/index.html`, {
        waitUntil: "networkidle",
      });
      assertEquals(res?.status(), 200);

      const isolated = await page.evaluate(() => globalThis.crossOriginIsolated);
      assertEquals(isolated, false, "plain HTTP server must not set COOP/COEP");
      assertEquals(
        requests.filter((u) => u.includes("vendor/z3") || u.endsWith(".wasm"))
          .length,
        0,
        "initial Demo load must fetch zero Z3/WASM assets",
      );

      // Switch to Template tab and upload blood pressure OPT 1.4
      await page.locator('[data-input-tab="template"]').click();
      await page.waitForSelector("#template-file-input", { state: "attached" });
      await page.setInputFiles(
        "#template-file-input",
        join(REPO_ROOT, "test_data", "opt14", "ehrbase_blood_pressure_simple.de.v0.opt"),
      );
      await page.waitForSelector("#z3-verify-panel", { state: "visible" });

      // Pure-TS SMT export must still load ZERO WASM
      await page.locator("#z3-verify-panel summary").click();
      await page.locator("#z3-btn-export-smt").click();
      await page.waitForSelector('#z3-status[data-state="ok"]', {
        timeout: 15_000,
      });
      assertEquals(
        requests.filter((u) => u.endsWith(".wasm")).length,
        0,
        "pure-TS SMT-LIB2 export must not fetch z3-built.wasm",
      );

      // Now run full Z3 consistency + dead-branch verification in Web Worker
      await page.locator("#z3-btn-verify").click();
      await page.waitForFunction(
        () => {
          const el = document.getElementById("z3-status");
          const s = el?.getAttribute("data-state");
          return s === "ok" || s === "warn" || s === "err";
        },
        undefined,
        { timeout: 60_000 },
      );
      const statusText = (await page.locator("#z3-status").textContent()) ?? "";
      const statusState = await page.locator("#z3-status").getAttribute("data-state");
      assert(
        statusState === "ok" || statusState === "warn",
        `Demo Z3 check failed (${statusState}): ${statusText}`,
      );
      assert(
        requests.some((u) => u.includes("z3-built.wasm")),
        "Z3 check should lazily fetch z3-built.wasm",
      );
      assertEquals(pageErrors, [], `unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser.close();
      await srv.close();
    }
  },
});

Deno.test({
  name:
    "TAAAT lazy-loads Z3 Web Worker without COOP/COEP headers (crossOriginIsolated === false)",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const check = await canRunBrowserTests();
    if (!check.ok) {
      console.log(`Skipping TAAAT browser Z3 test: ${check.reason}`);
      return;
    }
    const { chromium } = await import("npm:playwright@1.50.1");
    const srv = startStaticServer();
    const browser = await chromium.launch({
      headless: true,
      channel: "chrome",
    });
    try {
      const page = await browser.newPage();
      const requests: string[] = [];
      const pageErrors: string[] = [];
      page.on("request", (req) => requests.push(req.url()));
      page.on("pageerror", (err) => pageErrors.push(err.message));

      const res = await page.goto(`http://127.0.0.1:${srv.port}/taaat/index.html`, {
        waitUntil: "networkidle",
      });
      assertEquals(res?.status(), 200);

      const isolated = await page.evaluate(() => globalThis.crossOriginIsolated);
      assertEquals(isolated, false, "plain HTTP server must not set COOP/COEP");
      assertEquals(
        requests.filter((u) => u.includes("vendor/z3") || u.endsWith(".wasm"))
          .length,
        0,
        "initial TAAAT load must fetch zero Z3/WASM assets",
      );

      // Load test ADL2 fixture via TAAAT's test harness
      const testAdl = await Deno.readTextFile(
        join(
          REPO_ROOT,
          "test_data",
          "adl2",
          "openEHR-TEST_PKG-annotations_overlay.v1.0.0.adls",
        ),
      );
      await page.evaluate(
        ({ text, name }) => {
          const t = (globalThis as {
            __TAAAT__?: {
              workspace: {
                clear: () => void;
                addFile: (p: string, c: string) => void;
                setActivePath: (p: string) => void;
              };
              reloadUi: () => void;
            };
          }).__TAAAT__;
          if (!t) throw new Error("__TAAAT__ not exposed");
          t.workspace.clear();
          t.workspace.addFile(name, text);
          t.workspace.setActivePath(name);
          t.reloadUi();
        },
        { text: testAdl, name: "openEHR-TEST_PKG-annotations_overlay.v1.0.0.adls" },
      );

      await page.locator("#verify-model-btn").click();
      await page.waitForSelector("#taaat-z3-panel:not([hidden])");
      await page.locator("#taaat-z3-run").click();
      await page.waitForFunction(
        () => {
          const el = document.getElementById("taaat-z3-status");
          const s = el?.getAttribute("data-state");
          return s === "ok" || s === "warn" || s === "err";
        },
        undefined,
        { timeout: 60_000 },
      );
      const statusText = (await page.locator("#taaat-z3-status").textContent()) ?? "";
      const statusState = await page.locator("#taaat-z3-status").getAttribute("data-state");
      assert(
        statusState === "ok" || statusState === "warn",
        `TAAAT Z3 check failed (${statusState}): ${statusText}`,
      );
      assert(
        requests.some((u) => u.includes("z3-built.wasm")),
        "TAAAT Z3 check should lazily fetch z3-built.wasm",
      );
      assertEquals(pageErrors, [], `unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser.close();
      await srv.close();
    }
  },
});
