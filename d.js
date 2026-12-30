const path = require("path");
const crypto = require("crypto");
const express = require("express");
const { chromium } = require("playwright");

const app = express();
const PORT = process.env.PORT || 3000;
const TARGET_URL = "https://cmkamal.up.gov.in/Status.aspx";
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 3;

app.use(express.json({ limit: "64kb" }));
app.use(express.static(path.join(__dirname, "public")));

const sessions = new Map();
let sharedBrowser = null;
let browserLaunchPromise = null;

async function getBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  if (!browserLaunchPromise) {
    const launchOptions = {
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-extensions"
      ]
    };

    if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) {
      launchOptions.executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
    }

    browserLaunchPromise = chromium
      .launch(launchOptions)
      .then((browser) => {
        sharedBrowser = browser;
        browser.on("disconnected", () => {
          sharedBrowser = null;
          browserLaunchPromise = null;
        });
        return browser;
      })
      .finally(() => {
        browserLaunchPromise = null;
      });
  }
  return browserLaunchPromise;
}

function closeSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  sessions.delete(sessionId);
  session.context?.close().catch(() => {});
}

function enforceSessionLimit() {
  while (sessions.size >= MAX_ACTIVE_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    closeSession(oldestKey);
  }
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [id, session] of sessions.entries()) {
    if (now > session.expiresAt) {
      closeSession(id);
    }
  }
}

setInterval(cleanupExpiredSessions, 60 * 1000).unref();

function extractMathCaptcha(text) {
  const match = String(text || "").match(/(-?\d+\s*[+\-×x*/÷−]\s*-?\d+)/i);
  if (!match) return null;
  return match[1]
    .replace(/×|x/gi, "×")
    .replace(/÷/g, "÷")
    .replace(/−/g, "-")
    .trim();
}

async function openFastStatusPage() {
  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ignoreHTTPSErrors: true,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  });

  const page = await context.newPage();
  page.setDefaultTimeout(25000);

  await page.route("**/*", (route) => {
    const req = route.request();
    const type = req.resourceType();
    const url = req.url();

    if (["image", "media", "font", "stylesheet"].includes(type)) {
      return route.abort();
    }
    if (/google-analytics|googletagmanager|clarity|doubleclick|facebook|hotjar|sentry/i.test(url)) {
      return route.abort();
    }
    return route.continue();
  });

  try {
    await page.goto(TARGET_URL, { waitUntil: "commit", timeout: 35000 });
  } catch {
    await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 35000 });
  }

  await page
    .waitForFunction(
      () => {
        const t = document.body?.innerText || "";
        return /(-?\d+\s*[+\-×x*/÷−]\s*-?\d+)/.test(t);
      },
      null,
      { timeout: 30000 }
    )
    .catch(() => {});

  return { context, page };
}

async function readCaptchaFromPage(page) {
  const data = await page.evaluate(() => {
    const bodyText = document.body?.innerText || "";
    const candidates = Array.from(
      document.querySelectorAll(
        "[id*='Captcha'], [id*='captcha'], label, span, div, strong, b"
      )
    )
      .map((el) => (el.textContent || "").trim())
      .filter((t) => /(-?\d+\s*[+\-×x*/÷−]\s*-?\d+)/.test(t));

    return {
      candidate: candidates[0] || "",
      bodyText
    };
  });

  return (
    extractMathCaptcha(data.candidate) || extractMathCaptcha(data.bodyText) || null
  );
}

app.get("/api/start", async (_req, res) => {
  cleanupExpiredSessions();
  let context = null;

  try {
    const opened = await openFastStatusPage();
    context = opened.context;
    const { page } = opened;

    let captchaFormula = null;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      captchaFormula = await readCaptchaFromPage(page);
      if (captchaFormula) break;
      await page.waitForTimeout(150);
    }

    if (!captchaFormula) {
      const info = await page
        .evaluate(() => ({
          url: location.href,
          title: document.title,
          state: document.readyState,
          text: (document.body?.innerText || "").slice(0, 500)
        }))
        .catch((e) => ({ error: e.message }));
      console.log("CAPTCHA_DEBUG", JSON.stringify(info));
      await context.close().catch(() => {});
      return res.status(500).json({
        ok: false,
        error: "Status.aspx में math CAPTCHA element नहीं मिला।"
      });
    }

    enforceSessionLimit();

    const sessionId = crypto.randomUUID();
    const expiresAt = Date.now() + SESSION_TTL_MS;
    sessions.set(sessionId, {
      context,
      page,
      captchaFormula,
      expiresAt,
      createdAt: Date.now()
    });

    return res.json({
      ok: true,
      sessionId,
      expiresAt,
      captchaFormula,
      captchaImageUrl: `/api/captcha/${sessionId}`
    });
  } catch (err) {
    if (context) await context.close().catch(() => {});
    return res.status(500).json({
      ok: false,
      error: err?.message || "CAPTCHA शुरू नहीं हो सका।"
    });
  }
});

app.get("/api/captcha/:sessionId", (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session || Date.now() > session.expiresAt) {
    return res.status(404).json({ ok: false, error: "Session expire हो गया।" });
  }
  return res.json({ ok: true, captchaFormula: session.captchaFormula });
});

app.post("/api/check", async (req, res) => {
  const { sessionId, appNo = "", mobileNo = "", captcha = "" } = req.body || {};
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(400).json({
      ok: false,
      code: "SESSION_EXPIRED",
      error: "Session expire हो गया है।"
    });
  }

  if (Date.now() > session.expiresAt) {
    closeSession(sessionId);
    return res.status(400).json({
      ok: false,
      code: "SESSION_EXPIRED",
      error: "Session expire हो गया है।"
    });
  }

  sessions.delete(sessionId);

  try {
    const { page, context } = session;

    const selectors = await page.evaluate(() => {
      const findInput = (patterns) => {
        const inputs = Array.from(document.querySelectorAll("input"));
        for (const p of patterns) {
          const el = inputs.find((i) =>
            p.test(`${i.id} ${i.name} ${i.placeholder || ""}`)
          );
          if (el) return el.id ? `#${el.id}` : `[name="${el.name}"]`;
        }
        return null;
      };

      const btn =
        document.querySelector(
          "#MainContent_btnSearch, input[type='submit'], button[type='submit']"
        ) ||
        Array.from(document.querySelectorAll("input, button")).find((el) =>
          /search|status|खोज|submit/i.test(
            `${el.id} ${el.value || ""} ${el.textContent || ""}`
          )
        );

      return {
        appSel: document.querySelector("#MainContent_txtAppNo")
          ? "#MainContent_txtAppNo"
          : findInput([/app/i, /application/i]),
        mobSel: document.querySelector("#MainContent_txtMobile")
          ? "#MainContent_txtMobile"
          : findInput([/mobile/i, /mob/i]),
        capSel: document.querySelector("#MainContent_txtCaptcha")
          ? "#MainContent_txtCaptcha"
          : findInput([/captcha/i, /ans/i, /math/i]),
        btnSel: btn ? (btn.id ? `#${btn.id}` : null) : null
      };
    });

    if (selectors.appSel && appNo) {
      await page.fill(selectors.appSel, String(appNo).trim());
    }
    if (selectors.mobSel && mobileNo) {
      await page.fill(selectors.mobSel, String(mobileNo).trim());
    }
    if (selectors.capSel) {
      await page.fill(selectors.capSel, String(captcha).trim());
    }

    await Promise.all([
      page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {}),
      selectors.btnSel ? page.click(selectors.btnSel) : page.keyboard.press("Enter")
    ]);

    await page.waitForTimeout(1200);
    await page
      .waitForFunction(
        () => {
          const t = document.body?.innerText || "";
          return /CMKAMAL|आवेद|स्थिति|लंबित|प्रक्रियाधीन|अग्रसारित|त्रुटि|नहीं मिला|record not found/i.test(
            t
          );
        },
        { timeout: 6000 }
      )
      .catch(() => {});

    const extracted = await page.evaluate(() => {
      const summary = document.querySelector(
        "[id*='Summary'], .validation-summary-errors, [id*='lblMsg'], [id*='lblError']"
      );
      const alerts = summary ? [summary.innerText.trim()].filter(Boolean) : [];

      const table = document.querySelector(
        "table[id*='Grid'], table[id*='gv'], [id*='pnlResult'] table, [id*='Result'] table"
      );
      const panel =
        table ||
        document.querySelector(
          "[id*='pnlResult'], [id*='divResult'], [id*='UpdatePanel']"
        );

      const bodyText = (document.body?.innerText || "")
        .replace(/\s+/g, " ")
        .trim();

      const panelText = (panel?.innerText || "").replace(/\s+/g, " ").trim();
      const hasUsefulPanelText =
        panelText.length > 25 &&
        !/आवेदन संख्या दर्ज करें|10 अंकों का मोबाइल नंबर/i.test(panelText);

      const resultHtml =
        panel && hasUsefulPanelText
          ? panel.outerHTML
          : `<div class="raw-status-text">${bodyText.replace(/</g, "&lt;")}</div>`;

      return {
        alerts,
        resultHtml,
        resultText: hasUsefulPanelText ? panelText : bodyText
      };
    });

    await context.close().catch(() => {});

    return res.json({
      ok: true,
      alerts: extracted.alerts,
      resultHtml: extracted.resultHtml,
      resultText: extracted.resultText
    });
  } catch (err) {
    session.context?.close().catch(() => {});
    return res.status(500).json({
      ok: false,
      error: err?.message || "आवेदन स्थिति जाँचने में त्रुटि हुई।"
    });
  }
});

async function shutdown() {
  for (const id of Array.from(sessions.keys())) {
    closeSession(id);
  }
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
  }
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
