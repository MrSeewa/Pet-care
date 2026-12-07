/**
 * Auditoría automatizada con Google Lighthouse (CP-09 y CP-10):
 * - Rendimiento (Performance >= 80, FCP / LCP)
 * - Accesibilidad WCAG (Accessibility >= 90)
 * - Calidad y Seguridad (Best Practices >= 80, SEO, cabeceras y consola)
 *
 * Uso:
 *   Con backend (puerto 3000) y frontend (puerto 5173) activos:
 *     npm run test:lighthouse
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer-core');

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://127.0.0.1:5173';
const API_URL = process.env.API_URL || 'http://127.0.0.1:3000';
const REPORTS_DIR = path.join(__dirname, '..', 'reports', 'lighthouse');

async function isUp(url) {
    try {
        const res = await fetch(url);
        return res.ok;
    } catch {
        return false;
    }
}

async function waitForUrl(url, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (await isUp(url)) return;
        await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`Tiempo de espera agotado esperando ${url}`);
}

async function ensureServersRunning() {
    const spawned = [];
    const rootDir = path.join(__dirname, '..');

    if (!(await isUp(`${API_URL}/api/health`))) {
        const apiProc = spawn(process.execPath, ['index.js'], { cwd: rootDir, stdio: 'ignore' });
        spawned.push(apiProc);
        await waitForUrl(`${API_URL}/api/health`);
    }

    if (!(await isUp(FRONTEND_URL))) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const webProc = spawn(
            npmCmd,
            ['--prefix', 'client', 'run', 'preview', '--', '--port', '5173', '--host', '127.0.0.1'],
            { cwd: rootDir, stdio: 'ignore', shell: process.platform === 'win32' }
        );
        spawned.push(webProc);
        await waitForUrl(FRONTEND_URL);
    }

    return () => {
        for (const proc of spawned) {
            try {
                if (process.platform === 'win32' && proc.pid) {
                    spawn('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
                } else {
                    proc.kill('SIGTERM');
                }
            } catch {
                // ignore cleanup errors
            }
        }
    };
}

function findBrowserExecutable() {
    if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
        return process.env.CHROME_PATH;
    }
    const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser'
    ];
    const found = candidates.find((p) => p && fs.existsSync(p));
    if (!found) {
        throw new Error('No se encontró Chrome ni Edge instalado. Define CHROME_PATH con la ruta al ejecutable.');
    }
    return found;
}

async function getQaSession() {
    const res = await fetch(`${API_URL}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            email: 'veterinario.prueba@petcare.cl',
            password: 'SecurePassword2026!'
        })
    });
    if (!res.ok) {
        throw new Error(`No se pudo autenticar contra ${API_URL}/api/login (HTTP ${res.status})`);
    }
    return res.json();
}

function scorePct(category) {
    return category && typeof category.score === 'number' ? Math.round(category.score * 100) : 0;
}

async function run() {
    const { default: lighthouse } = await import('lighthouse');
    fs.mkdirSync(REPORTS_DIR, { recursive: true });

    const cleanupServers = await ensureServersRunning();
    const executablePath = findBrowserExecutable();
    const session = await getQaSession();

    const browser = await puppeteer.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });

    const summary = [];

    try {
        const page = await browser.newPage();
        // Inyectar sesión JWT en localStorage para auditar rutas protegidas
        await page.goto(`${FRONTEND_URL}/login`, { waitUntil: 'networkidle0' });
        await page.evaluate(({ token, user }) => {
            localStorage.setItem('petcare_token', token);
            localStorage.setItem('petcare_user', JSON.stringify(user));
        }, session);

        const targets = [
            { name: 'dashboard', path: '/dashboard', minPerf: 80, minA11y: 90, minBp: 80 },
            { name: 'mascotas', path: '/mascotas', minPerf: 80, minA11y: 90, minBp: 80 },
            { name: 'citas-nueva', path: '/citas/nueva', minPerf: 80, minA11y: 90, minBp: 80 },
            { name: 'login', path: '/login', minPerf: 80, minA11y: 90, minBp: 80 }
        ];

        for (const target of targets) {
            if (target.name === 'login') {
                await page.evaluate(() => {
                    localStorage.removeItem('petcare_token');
                    localStorage.removeItem('petcare_user');
                });
            }

            const url = `${FRONTEND_URL}${target.path}`;
            const runnerResult = await lighthouse(
                url,
                {
                    output: ['html', 'json'],
                    onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
                    disableStorageReset: true,
                    formFactor: 'desktop',
                    screenEmulation: { disabled: true },
                    logLevel: 'error'
                },
                undefined,
                page
            );

            const [htmlReport, jsonReport] = runnerResult.report;
            fs.writeFileSync(path.join(REPORTS_DIR, `${target.name}.html`), htmlReport, 'utf8');
            fs.writeFileSync(path.join(REPORTS_DIR, `${target.name}.json`), jsonReport, 'utf8');

            const { categories, audits } = runnerResult.lhr;
            const row = {
                vista: target.path,
                performance: scorePct(categories.performance),
                accessibility: scorePct(categories.accessibility),
                bestPractices: scorePct(categories['best-practices']),
                seo: scorePct(categories.seo),
                fcp: audits['first-contentful-paint']?.displayValue || 'N/A',
                lcp: audits['largest-contentful-paint']?.displayValue || 'N/A',
                consoleErrors: audits['errors-in-console']?.score === 1 ? 'OK' : 'WARN'
            };
            summary.push(row);

            assert.ok(row.performance >= target.minPerf, `${target.path}: Performance ${row.performance} < ${target.minPerf}`);
            assert.ok(row.accessibility >= target.minA11y, `${target.path}: Accessibility ${row.accessibility} < ${target.minA11y}`);
            assert.ok(row.bestPractices >= target.minBp, `${target.path}: Best Practices ${row.bestPractices} < ${target.minBp}`);
        }
    } finally {
        await browser.close();
        cleanupServers();
    }

    console.table(summary);
    console.log(`Reportes HTML y JSON guardados en: ${REPORTS_DIR}`);
    console.log('LIGHTHOUSE PASSED: Rendimiento, Accesibilidad WCAG y Calidad/Seguridad cumplen los umbrales.');
}

run().catch((err) => {
    console.error('LIGHTHOUSE FAILED:', err);
    process.exit(1);
});
