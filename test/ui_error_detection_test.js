/**
 * Read-Only UI, Login & Browser Error Detection Program
 * Runs static EJS/DOM/reference checks + live Headless Chrome CDP inspection
 * across desktop & mobile, light & dark modes without modifying database records.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const ejs = require('ejs');

const ROOT = path.resolve(__dirname, '..');
const BASE_URL = process.env.APP_URL || 'http://127.0.0.1:3000';
const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

const LEGACY_HEX_RE = /#(?:0B1C30|102034|16263B|1B2B3F|26364A|031427|0037B0|B7C4FF|002682|006C4A|68DBA9|005137|003825|82F5C1|BEFFDC|C4C5D7|434655|D3E4FE|747686|8E90A0)/gi;

function findBrowser() {
  return CHROME_PATHS.find(p => fs.existsSync(p)) || null;
}

function walkFiles(dir, ext) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, ext));
    else if (!ext || full.endsWith(ext)) out.push(full);
  }
  return out;
}

function runStaticAudit() {
  console.log('\n--- 1. Static Template, Asset & Integrity Audit ---');
  const errors = [];
  const warnings = [];

  // 1a. Verify critical public assets
  for (const rel of ['public/images/logo.png', 'public/images/nirmana_bill_logo.png', 'public/css/serene-theme.css', 'public/js/app.js']) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      errors.push(`Missing required static asset: ${rel}`);
    }
  }

  // 1b. Compile all EJS views & scan legacy tokens / unclosed tags
  const ejsFiles = walkFiles(path.join(ROOT, 'src/views'), '.ejs');
  const headerIds = new Set();
  const footerSrc = fs.readFileSync(path.join(ROOT, 'src/views/partials/footer.ejs'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.join(ROOT, 'src/views/partials/sidebar.ejs'), 'utf8');
  const sharedSrc = footerSrc + '\n' + sidebarSrc;
  for (const m of sharedSrc.matchAll(/\bid="([^"<]+)"/g)) headerIds.add(m[1]);

  for (const f of ejsFiles) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    const src = fs.readFileSync(f, 'utf8');
    try {
      ejs.compile(src, { filename: f });
    } catch (err) {
      errors.push(`EJS syntax/compile error in ${rel}: ${err.message}`);
    }

    const legacy = src.match(LEGACY_HEX_RE);
    if (legacy) {
      errors.push(`Legacy palette hex leak in ${rel}: ${legacy.length} occurrence(s) (${[...new Set(legacy)].join(', ')})`);
    }

    // Check Bootstrap data-bs-target="#id" existence (only static IDs)
    const viewIds = new Set(headerIds);
    for (const m of src.matchAll(/\bid="([^"<${}]+)"/g)) viewIds.add(m[1]);
    for (const m of src.matchAll(/data-bs-target="#([A-Za-z0-9_-]+)"/g)) {
      const targetId = m[1];
      // Ignore dynamic nav pill targets unless missing
      if (!viewIds.has(targetId)) {
        errors.push(`Missing data-bs-target element #${targetId} in ${rel}`);
      }
    }
  }

  // 1c. Login UI specific static checks
  const loginSrc = fs.readFileSync(path.join(ROOT, 'src/views/auth/login.ejs'), 'utf8');
  if (!loginSrc.includes('/images/logo.png')) errors.push('login.ejs missing /images/logo.png');
  if (!loginSrc.includes('action="/login"')) errors.push('login.ejs form missing action="/login"');
  if (!loginSrc.includes('togglePasswordBtn')) errors.push('login.ejs missing password visibility toggle');
  if (!loginSrc.includes('startViewTransition')) errors.push('login.ejs missing circular view transition');
  if (/value="Password123!"/.test(loginSrc)) {
    warnings.push('login.ejs has hardcoded pre-filled password value="Password123!" in public HTML form');
  }

  // 1d. Check global toggleDarkMode + modal targets match app shell
  if (!footerSrc.includes('window.toggleDarkMode')) errors.push('footer.ejs missing window.toggleDarkMode');
  if (!footerSrc.includes('openCommandPalette')) errors.push('footer.ejs missing openCommandPalette');
  if (!sidebarSrc.includes('toggleSidebarCollapse')) errors.push('sidebar.ejs missing toggleSidebarCollapse');

  console.log(`Checked ${ejsFiles.length} EJS files -> ${errors.length} error(s), ${warnings.length} warning(s).`);
  for (const w of warnings) console.log('  WARN:', w);
  for (const e of errors) console.error('  ERROR:', e);
  return { errors, warnings };
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
  return res.json();
}

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    ws.onopen = () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej, method });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        close() {
          try { ws.close(); } catch (_) {}
        }
      });
    };
    ws.onmessage = (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) fn(msg.params || {});
      }
    };
    ws.onerror = (err) => reject(err);
  });
}

async function waitForPort(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const data = await getJson(url);
      if (data && data.length > 0) return data;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for CDP at ${url}`);
}

async function runBrowserAudit(saveLoginScreenshotDir) {
  console.log('\n--- 2. Live HTTP & Headless Browser Runtime Audit ---');
  const errors = [];
  const warnings = [];

  const healthRes = await fetch(`${BASE_URL}/api/health`);
  const health = await healthRes.json();
  if (healthRes.status !== 200 || !health.dbInitialized) {
    errors.push(`Server/DB unhealthy: ${JSON.stringify(health)}`);
    return { errors, warnings };
  }
  console.log(`  ✓ Server health OK (${health.dbDialect}, ${health.sriLankaTime})`);

  // Test invalid login renders clean error alert on /login (non-destructive)
  const badLogin = await fetch(`${BASE_URL}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'WrongPassword!' }).toString(),
    redirect: 'manual',
  });
  const badHtml = await badLogin.text();
  if (badLogin.status !== 200 || !/Invalid|incorrect|error/i.test(badHtml)) {
    errors.push(`Invalid login did not render friendly error alert (status=${badLogin.status})`);
  } else {
    console.log('  ✓ Invalid login error banner verified cleanly.');
  }

  // Sign in cleanly as admin
  const loginRes = await fetch(`${BASE_URL}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'Password123!' }).toString(),
    redirect: 'manual',
  });
  const setCookieHeader = loginRes.headers.get('set-cookie') || '';
  const tokenMatch = setCookieHeader.match(/auth_token=([^;,\s]+)/);
  if (!tokenMatch) {
    errors.push(`Valid admin login failed to issue auth_token cookie (header=${setCookieHeader})`);
    return { errors, warnings };
  }
  console.log('  ✓ Admin login auth_token cookie obtained.');

  const browserExe = findBrowser();
  if (!browserExe) {
    warnings.push('No Chrome/Edge binary found; skipping live headless browser DOM/console audit');
    return { errors, warnings };
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirmana-cdp-'));
  const port = 9333 + Math.floor(Math.random() * 200);
  const chrome = spawn(browserExe, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ], { stdio: 'ignore' });

  let client;
  try {
    const targets = await waitForPort(`http://127.0.0.1:${port}/json/list`, 12000);
    const pageTarget = targets.find(t => t.type === 'page') || targets[0];
    client = await createCdpClient(pageTarget.webSocketDebuggerUrl);

    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    await client.send('Log.enable');

    const routeErrors = [];
    const sameOriginFailures = [];
    let currentRoute = '';

    client.on('Runtime.exceptionThrown', (params) => {
      const desc = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Unknown JS exception';
      routeErrors.push(`[${currentRoute}] Uncaught JS Exception: ${desc.split('\n')[0]}`);
    });
    client.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
        if (!/favicon\.ico/i.test(text)) {
          routeErrors.push(`[${currentRoute}] Console Error: ${text}`);
        }
      }
    });
    client.on('Network.responseReceived', (params) => {
      const status = params.response?.status || 0;
      const url = params.response?.url || '';
      if (status >= 400 && url.startsWith(BASE_URL) && !url.endsWith('/favicon.ico')) {
        sameOriginFailures.push(`[${currentRoute}] HTTP ${status} for ${url}`);
      }
    });

    // Public guest pages check BEFORE injecting staff auth cookie
    const guestPages = [
      { path: '/login', theme: 'dark', vp: { width: 1440, height: 900 }, isLogin: true },
      { path: '/login', theme: 'light', vp: { width: 1440, height: 900 }, isLogin: true },
      { path: '/login', theme: 'dark', vp: { width: 390, height: 844 }, isLogin: true },
      { path: '/register', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/upload', theme: 'light', vp: { width: 390, height: 844 } },
    ];

    const staffPages = [
      { path: '/dashboard', theme: 'light', vp: { width: 1440, height: 900 } },
      { path: '/dashboard', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/dashboard', theme: 'dark', vp: { width: 390, height: 844 } },
      { path: '/quick-sell', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/orders', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/orders?type=frame', theme: 'light', vp: { width: 1440, height: 900 } },
      { path: '/orders/new', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/pos', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/stock', theme: 'light', vp: { width: 1440, height: 900 } },
      { path: '/stock/54', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/customers', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/quick-print', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/products', theme: 'dark', vp: { width: 1440, height: 900 } },
      { path: '/users', theme: 'dark', vp: { width: 1440, height: 900 } },
    ];

    const pagesToCheck = [...guestPages, ...staffPages];

    let cookieInjected = false;
    for (const item of pagesToCheck) {
      if (!cookieInjected && !guestPages.includes(item)) {
        await client.send('Network.setCookie', {
          name: 'auth_token',
          value: tokenMatch[1],
          domain: '127.0.0.1',
          path: '/',
          httpOnly: true,
        });
        cookieInjected = true;
      }
      currentRoute = `${item.path} (${item.theme} ${item.vp.width}x${item.vp.height})`;
      await client.send('Emulation.setDeviceMetricsOverride', {
        width: item.vp.width,
        height: item.vp.height,
        deviceScaleFactor: 1,
        mobile: item.vp.width < 600,
      });

      // Pre-set theme preference before navigation
      await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { localStorage.setItem('nirmana_theme', '${item.theme}'); } catch(e){}`
      });

      await client.send('Page.navigate', { url: `${BASE_URL}${item.path}` });
      await new Promise(r => setTimeout(r, 1500));

      const evalRes = await client.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const imgs = [...document.querySelectorAll('img')];
          const brokenImgs = imgs.filter(i => !i.complete || i.naturalWidth === 0).map(i => i.getAttribute('src'));
          const overflowX = document.documentElement.scrollWidth - window.innerWidth;
          const allIds = [...document.querySelectorAll('[id]')].map(el => el.id).filter(Boolean);
          const dupMap = {};
          for (const id of allIds) dupMap[id] = (dupMap[id] || 0) + 1;
          const duplicateIds = Object.keys(dupMap).filter(k => dupMap[k] > 1);
          const htmlText = document.body ? document.body.innerText : '';
          const hasSyntaxErr = /SyntaxError|ReferenceError|EJS:/i.test(htmlText);

          let loginCheck = null;
          if (${Boolean(item.isLogin)}) {
            const form = document.querySelector('form[action="/login"]');
            const logos = [...document.querySelectorAll('img[src="/images/logo.png"]')];
            const logo = logos.find(el => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 20; }) || logos[0];
            const submit = document.querySelector('button[type="submit"]');
            const u = document.getElementById('usernameInput');
            const p = document.getElementById('passwordInput');
            const togglePass = document.getElementById('togglePasswordBtn');
            const toggleTheme = document.getElementById('theme-toggle-btn');
            const uRect = u ? u.getBoundingClientRect() : null;
            const logoRect = logo ? logo.getBoundingClientRect() : null;
            const submitRect = submit ? submit.getBoundingClientRect() : null;
            const submitBg = submit ? getComputedStyle(submit).backgroundColor : '';
            const submitFg = submit ? getComputedStyle(submit).color : '';
            const bodyBg = getComputedStyle(document.body).backgroundColor;
            const card = form ? form.closest('div.rounded-2xl') : null;
            const cardRect = card ? card.getBoundingClientRect() : null;
            // Test password toggle & theme toggle interactively
            let passToggled = false;
            if (togglePass && p) {
              const before = p.type;
              togglePass.click();
              const mid = p.type;
              togglePass.click();
              passToggled = (before === 'password' && mid === 'text' && p.type === 'password');
            }
            loginCheck = {
              hasForm: !!form,
              logoVisible: !!(logo && logoRect && logoRect.width > 20 && logoRect.height > 20),
              submitVisible: !!(submit && submitRect && submitRect.width > 50 && submitRect.height > 24),
              submitBg,
              submitFg,
              bodyBg,
              cardTop: cardRect ? Math.round(cardRect.top) : -1,
              uTop: uRect ? Math.round(uRect.top) : -1,
              passToggled,
              hasToggleTheme: !!toggleTheme,
              darkApplied: document.documentElement.classList.contains('dark'),
              themeAttr: document.documentElement.getAttribute('data-bs-theme')
            };
          }

          return {
            title: document.title,
            brokenImgs,
            overflowX,
            duplicateIds,
            hasSyntaxErr,
            bodyLen: htmlText.length,
            loginCheck
          };
        })()`
      });

      const report = evalRes && evalRes.result ? evalRes.result.value : null;
      if (!report) {
        errors.push(`[${currentRoute}] Runtime.evaluate returned empty result: ${JSON.stringify(evalRes?.exceptionDetails || evalRes)}`);
        continue;
      }
      if (report.brokenImgs.length > 0) errors.push(`[${currentRoute}] Broken images: ${report.brokenImgs.join(', ')}`);
      if (report.overflowX > 4) warnings.push(`[${currentRoute}] Horizontal overflow of ${report.overflowX}px`);
      if (report.duplicateIds.length > 0) errors.push(`[${currentRoute}] Duplicate DOM IDs: ${report.duplicateIds.join(', ')}`);
      if (report.hasSyntaxErr) errors.push(`[${currentRoute}] Rendered text contains SyntaxError/ReferenceError/EJS`);
      if (report.bodyLen < 30) errors.push(`[${currentRoute}] Suspiciously empty body text (${report.bodyLen} chars)`);

      if (report.loginCheck) {
        const lc = report.loginCheck;
        if (!lc.hasForm || !lc.logoVisible || !lc.submitVisible || !lc.passToggled || !lc.hasToggleTheme) {
          errors.push(`[${currentRoute}] Login UI check failed: ${JSON.stringify(lc)}`);
        }
        if (item.theme === 'dark' && !lc.darkApplied) errors.push(`[${currentRoute}] Dark theme class missing`);
        if (item.theme === 'light' && lc.darkApplied) errors.push(`[${currentRoute}] Light theme leaked dark class`);
        if (item.vp.width < 600 && lc.cardTop > 400) {
          warnings.push(`[${currentRoute}] Mobile login card pushed down to y=${lc.cardTop}px (user must scroll past showcase on phones)`);
        }
        console.log(`  LOGIN UI (${item.theme} ${item.vp.width}x${item.vp.height}):`, JSON.stringify(lc));

        if (saveLoginScreenshotDir) {
          const shot = await client.send('Page.captureScreenshot', { format: 'png' });
          const fname = `login_${item.theme}_${item.vp.width}.png`;
          fs.writeFileSync(path.join(saveLoginScreenshotDir, fname), Buffer.from(shot.data, 'base64'));
        }
      }

      // Interactive smoke check on /dashboard (cmdk + collapse) and /orders (kanban toggle)
      if (item.path === '/dashboard' && item.vp.width >= 1024 && item.theme === 'dark') {
        const dashInter = await client.send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            openCommandPalette();
            const modalEl = document.getElementById('commandPaletteModal');
            const cmdInput = document.getElementById('commandPaletteInput');
            const hasCmdk = !!(modalEl && cmdInput);
            if (modalEl) {
              const bsM = bootstrap.Modal.getInstance(modalEl);
              if (bsM) bsM.hide();
            }
            const beforeCol = document.documentElement.classList.contains('sidebar-collapsed');
            toggleSidebarCollapse();
            const afterCol = document.documentElement.classList.contains('sidebar-collapsed');
            toggleSidebarCollapse();
            return { hasCmdk, collapsedToggled: beforeCol !== afterCol };
          })()`
        });
        console.log('  DASHBOARD INTERACTION:', JSON.stringify(dashInter.result.value));
      }

      if (item.path === '/orders' && item.vp.width >= 1024) {
        const ordInter = await client.send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            setOrdersViewMode('board');
            const board = document.getElementById('ordersBoardView');
            const list = document.getElementById('ordersListView');
            const boardShown = board && !board.classList.contains('hidden');
            setOrdersViewMode('list');
            const listShown = list && !list.classList.contains('hidden');
            return { boardShown, listShown };
          })()`
        });
        console.log('  ORDERS KANBAN/LIST TOGGLE:', JSON.stringify(ordInter.result.value));
      }
    }

    errors.push(...routeErrors, ...sameOriginFailures);
  } finally {
    if (client) client.close();
    try { chrome.kill(); } catch (_) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`Browser Audit finished -> ${errors.length} error(s), ${warnings.length} warning(s).`);
  for (const w of warnings) console.log('  WARN:', w);
  for (const e of errors) console.error('  ERROR:', e);
  return { errors, warnings };
}

(async () => {
  const shotDir = process.env.SCREENSHOT_DIR || '';
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  const statRes = runStaticAudit();
  const browserRes = await runBrowserAudit(shotDir);

  const allErrors = [...statRes.errors, ...browserRes.errors];
  const allWarnings = [...statRes.warnings, ...browserRes.warnings];

  console.log('\n======================================================');
  console.log(`TOTAL ERRORS: ${allErrors.length} | TOTAL WARNINGS: ${allWarnings.length}`);
  if (allErrors.length) {
    console.log('\nErrors Summary:');
    allErrors.forEach(e => console.error(' -', e));
  }
  if (allWarnings.length) {
    console.log('\nWarnings Summary:');
    allWarnings.forEach(w => console.warn(' -', w));
  }
  console.log('======================================================');
  process.exit(allErrors.length > 0 ? 1 : 0);
})();
