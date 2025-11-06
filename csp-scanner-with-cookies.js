// csp-scanner-with-cookies.js
// Usage examples:
// node csp-scanner-with-cookies.js --cookies cookies.json --file urls.txt
// node csp-scanner-with-cookies.js --cookies cookies.json https://example.com/page1 https://example.com/page2
//
// package.json should contain "type": "module"

import fs from "fs";
import path from "path";
import puppeteer from "puppeteer";

const argv = process.argv.slice(2);

const parseArgs = (args) => {
  const out = { urls: [], cookiesFile: null, localStorageFile: null, saveCookies: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--file" && args[i+1]) { out.urls = fs.readFileSync(path.resolve(args[i+1]), "utf8").split(/\r?\n/).map(s=>s.trim()).filter(Boolean); i++; }
    else if (a === "--cookies" && args[i+1]) { out.cookiesFile = path.resolve(args[i+1]); i++; }
    else if (a === "--localstorage" && args[i+1]) { out.localStorageFile = path.resolve(args[i+1]); i++; }
    else if (a === "--save-cookies") { out.saveCookies = true; }
    else if (a.startsWith("http")) { out.urls.push(a); }
    else { console.warn("Unknown arg:", a); }
  }
  return out;
};

const cfg = parseArgs(argv);
if (cfg.urls.length === 0) {
  console.error("Usage: node csp-scanner-with-cookies.js --cookies cookies.json [--localstorage localstorage.json] --file urls.txt");
  process.exit(1);
}

// load cookies if provided
let rawCookies = [];
if (cfg.cookiesFile) {
  if (!fs.existsSync(cfg.cookiesFile)) {
    console.error("Cookies file not found:", cfg.cookiesFile);
    process.exit(1);
  }
  try {
    rawCookies = JSON.parse(fs.readFileSync(cfg.cookiesFile, "utf8"));
    if (!Array.isArray(rawCookies)) {
      console.error("Cookies file should be an array of cookie objects (Chrome/Puppeteer style).");
      process.exit(1);
    }
  } catch (e) {
    console.error("Failed to parse cookies file:", e.message);
    process.exit(1);
  }
}

// load localStorage mapping if provided
let localStorageMap = {};
if (cfg.localStorageFile) {
  if (!fs.existsSync(cfg.localStorageFile)) {
    console.error("LocalStorage file not found:", cfg.localStorageFile);
    process.exit(1);
  }
  try {
    localStorageMap = JSON.parse(fs.readFileSync(cfg.localStorageFile, "utf8"));
  } catch (e) {
    console.error("Failed to parse localStorage file:", e.message);
    process.exit(1);
  }
}

const mapType = (t) => {
  switch (t) {
    case "script": return "script";
    case "stylesheet": return "style";
    case "image": return "image";
    case "font": return "font";
    case "media": return "media";
    case "xhr":
    case "fetch":
    case "websocket":
      return "connect";
    case "document":
    case "frame":
    case "iframe":
      return "frame";
    case "other":
    default:
      return "other";
  }
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const report = {}; // per-page

  // Group cookies by domain for quick lookup and normalization
  // Puppeteer page.setCookie expects "url" or domain/name/value etc.
  // We'll prepare cookies in a format suitable for page.setCookie
  const normalizedCookies = (rawCookies || []).map(c => {
    // ensure domain field doesn't start with dot for puppeteer
    const domain = c.domain?.startsWith(".") ? c.domain.slice(1) : c.domain;
    // ensure expires is a number (if -1 or 0, keep as undefined)
    const expires = (typeof c.expires === "number" && c.expires > 0) ? c.expires : undefined;
    return {
      name: c.name,
      value: c.value,
      domain,
      path: c.path || "/",
      httpOnly: !!c.httpOnly,
      secure: !!c.secure,
      sameSite: c.sameSite || "Lax",
      expires
    };
  });

  for (const url of cfg.urls) {
    console.log(`🔍 Scanning ${url} ...`);
    const page = await browser.newPage();

    // set UA if you want
    await page.setUserAgent('csp-scanner-bot/1.0 (+https://example.com)');

    // set cookies relevant to this URL (match by domain)
    try {
      const u = new URL(url);
      // pick cookies whose domain matches the URL domain or parent domains
      const applicable = normalizedCookies.filter(c => {
        if (!c.domain) return false;
        // exact match or parent domain match
        return u.hostname === c.domain || u.hostname.endsWith("." + c.domain);
      });

      if (applicable.length > 0) {
        // page.setCookie requires either a "url" or domain + name/value. To be safe we set cookie with url.
        const cookiesToSet = applicable.map(c => {
          // construct cookie object for setCookie; include url to avoid domain mismatch issues
          const cookie = {
            name: c.name,
            value: c.value,
            path: c.path,
            httpOnly: c.httpOnly,
            secure: c.secure,
          };
          // include expires if exists
          if (c.expires) cookie.expires = c.expires;
          // include sameSite if present and valid
          if (c.sameSite) cookie.sameSite = c.sameSite;
          // include url (puppeteer uses url property to scope cookie)
          cookie.url = `${u.protocol}//${c.domain}`;
          return cookie;
        });
        await page.setCookie(...cookiesToSet);
        console.log(`  ✓ Set ${cookiesToSet.length} cookie(s) for ${u.hostname}`);
      } else {
        console.log("  - No cookies matched for this URL domain (page will be unauthenticated).");
      }
    } catch (e) {
      console.warn("  ! Error preparing cookies:", e.message);
    }

    // if localStorage mapping exists for this origin, set them BEFORE navigation
    try {
      const lsEntry = localStorageMap[url] || localStorageMap[(new URL(url)).origin];
      if (lsEntry) {
        // go to about:blank and set localStorage via evaluateOnNewDocument to ensure it's present on first load
        await page.goto('about:blank');
        await page.evaluateOnNewDocument((entries) => {
          for (const k of Object.keys(entries)) {
            try { localStorage.setItem(k, entries[k]); } catch(e) {}
          }
        }, lsEntry);
        console.log("  ✓ localStorage preset for origin");
      }
    } catch (e) {
      console.warn("  ! Error setting localStorage:", e.message);
    }

    // per-page structure
    const per = {
      script: new Set(),
      style: new Set(),
      image: new Set(),
      font: new Set(),
      frame: new Set(),
      connect: new Set(),
      media: new Set(),
      other: new Set(),
      requests: [],
      domResources: [],
      allUrls: new Set() // Track all unique URLs for debugging
    };

    // Enhanced request tracking
    page.on("request", (req) => {
      try {
        const reqUrl = req.url();
        if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) return;
        
        const origin = new URL(reqUrl).origin;
        const rType = mapType(req.resourceType());
        
        // Track all URLs
        per.allUrls.add(reqUrl);
        
        if (per[rType]) per[rType].add(origin);
        per.requests.push({ 
          url: reqUrl, 
          resourceType: req.resourceType(), 
          method: req.method(),
          origin: origin,
          mappedType: rType
        });
        
        console.log(`  📥 ${req.resourceType()} -> ${rType}: ${reqUrl}`);
      } catch (e) {
        console.warn(`  ⚠️  Error processing request: ${e.message}`);
      }
    });

    // Also track responses to see successful loads
    page.on("response", (resp) => {
      try {
        const respUrl = resp.url();
        if (respUrl.startsWith("data:") || respUrl.startsWith("blob:")) return;
        console.log(`  📤 Response ${resp.status()}: ${respUrl}`);
      } catch (e) {
        // ignore
      }
    });

    page.setDefaultNavigationTimeout(60000);

    try {
      console.log("  🚀 Navigating to page...");
      await page.goto(url, { waitUntil: "networkidle0", timeout: 60000 });
      
      console.log("  ⏳ Waiting for initial content...");
      await sleep(2000);

      // scroll to trigger lazy load with more aggressive approach
      console.log("  📜 Scrolling to load lazy content...");
      const scrollSteps = 10;
      for (let i = 0; i < scrollSteps; i++) {
        await page.evaluate(() => {
          window.scrollBy(0, window.innerHeight);
          // Also try to trigger any hover or focus events that might load resources
          document.querySelectorAll('img[data-src], img[loading="lazy"]').forEach(img => {
            if (img.dataset.src && !img.src) {
              img.src = img.dataset.src;
            }
          });
        });
        await sleep(800);
      }
      
      // Scroll back to top and wait
      await page.evaluate(() => window.scrollTo(0, 0));
      await sleep(1000);
      
      // Wait for any remaining network activity
      console.log("  🔄 Waiting for network idle...");
      await page.waitForLoadState?.('networkidle') || await sleep(3000);

      console.log("  🔍 Analyzing DOM resources...");
      const domResources = await page.evaluate(() => {
        const out = [];
        
        // Scripts
        document.querySelectorAll('script').forEach(s => {
          const src = s.src;
          if (src) {
            out.push({ tag: 'script', src: src, inline: false, type: s.type || 'text/javascript' });
          } else {
            out.push({ tag: 'script', inline: true, type: s.type || 'text/javascript' });
          }
        });
        
        // Stylesheets and CSS imports
        document.querySelectorAll('link[rel="stylesheet"], link[rel="preload"][as="style"]').forEach(l => {
          if (l.href) out.push({ tag: 'style', src: l.href, rel: l.rel });
        });
        
        // Inline styles
        document.querySelectorAll('style').forEach(s => {
          const content = s.textContent || s.innerText || '';
          // Check for @import rules in inline styles
          const importMatches = content.match(/@import\s+(?:url\()?['"]?([^'")]+)['"]?\)?/g);
          if (importMatches) {
            importMatches.forEach(imp => {
              const urlMatch = imp.match(/['"]?([^'")]+)['"]?/);
              if (urlMatch) {
                out.push({ tag: 'style', src: urlMatch[1], inline: false, fromImport: true });
              }
            });
          }
          out.push({ tag: 'style', inline: true });
        });
        
        // Images (including lazy loaded)
        document.querySelectorAll('img').forEach(i => {
          const src = i.currentSrc || i.src || i.dataset.src;
          if (src) out.push({ tag: 'img', src: src });
        });
        
        // Background images from computed styles
        document.querySelectorAll('*').forEach(el => {
          const computed = window.getComputedStyle(el);
          const bgImage = computed.backgroundImage;
          if (bgImage && bgImage !== 'none') {
            const urlMatch = bgImage.match(/url\(['"]?([^'")]+)['"]?\)/);
            if (urlMatch && !urlMatch[1].startsWith('data:')) {
              out.push({ tag: 'background-image', src: urlMatch[1] });
            }
          }
        });
        
        // Fonts
        document.querySelectorAll('link[rel="preload"][as="font"], link[href*="font"]').forEach(l => {
          if (l.href) out.push({ tag: 'font', src: l.href });
        });
        
        // Iframes
        document.querySelectorAll('iframe').forEach(f => {
          if (f.src) out.push({ tag: 'iframe', src: f.src });
        });
        
        // Video and audio
        document.querySelectorAll('video, audio').forEach(m => {
          if (m.src) out.push({ tag: m.tagName.toLowerCase(), src: m.src });
          m.querySelectorAll('source').forEach(s => {
            if (s.src) out.push({ tag: 'media-source', src: s.src });
          });
        });
        
        return out;
      });

      per.domResources = domResources;

      // if save-cookies flagged, extract cookies after navigation (to capture updated session cookies)
      if (cfg.saveCookies) {
        const pageCookies = await page.cookies();
        // append/merge into rawCookies and write back file (simple approach: overwrite)
        // We will merge by name+domain to avoid duplicates
        const merged = [...rawCookies];
        for (const pc of pageCookies) {
          const existsIdx = merged.findIndex(c => c.name === pc.name && (c.domain || '').replace(/^\./,'') === (pc.domain || '').replace(/^\./,''));
          const toWrite = {
            name: pc.name, value: pc.value, domain: pc.domain, path: pc.path, expires: pc.expires || undefined,
            httpOnly: pc.httpOnly, secure: pc.secure, sameSite: pc.sameSite
          };
          if (existsIdx >= 0) merged[existsIdx] = toWrite; else merged.push(toWrite);
        }
        try {
          fs.writeFileSync(cfg.cookiesFile, JSON.stringify(merged, null, 2), "utf8");
          console.log("  ✓ Cookies file updated with fresh cookies.");
        } catch (e) {
          console.warn("  ! Failed to write cookies file:", e.message);
        }
      }

    } catch (err) {
      console.error(`! Error scanning ${url}:`, err.message);
    }

    // convert sets to arrays and add summary
    const clean = {};
    for (const [k, s] of Object.entries(per)) {
      if (s instanceof Set) clean[k] = [...s];
      else clean[k] = s;
    }
    
    // Add summary statistics
    clean.summary = {
      totalRequests: per.requests.length,
      totalUniqueUrls: per.allUrls.size,
      externalDomains: [...new Set(per.requests.map(r => {
        try {
          const reqOrigin = new URL(r.url).origin;
          const pageOrigin = new URL(url).origin;
          return reqOrigin !== pageOrigin ? reqOrigin : null;
        } catch { return null; }
      }).filter(Boolean))],
      resourceTypeCounts: per.requests.reduce((acc, r) => {
        acc[r.resourceType] = (acc[r.resourceType] || 0) + 1;
        return acc;
      }, {})
    };
    
    console.log(`  📊 Summary: ${clean.summary.totalRequests} requests, ${clean.summary.externalDomains.length} external domains`);
    console.log(`  🌐 External domains: ${clean.summary.externalDomains.join(', ')}`);

    report[url] = clean;

    await page.close();
    await sleep(300);
  }

  await browser.close();

  const outPath = "csp-report-per-page-with-cookies.json";
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`✅ Per-page report saved to ${outPath}`);
})();
