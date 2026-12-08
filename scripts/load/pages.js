import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { testEnv } from './database.js';

const origin = 'http://127.0.0.1:3115';
Object.assign(process.env, await testEnv(), {
  APP_ORIGIN: origin,
  DATA_SOURCE: 'postgres',
  LOG_LEVEL: 'warn',
});
const { createApp } = await import('../../dist/create-app.js');
const { readConfig } = await import('../../dist/config.js');
const { registerFrontend } = await import('../../dist/plugins/frontend.js');
const sha = (await readFile('dist/version.txt', 'utf8')).trim();
const app = await createApp(sha, readConfig());
registerFrontend(app);

function trackFirstCard() {
  const visible = new IntersectionObserver(([entry]) => {
    if (entry.intersectionRatio > 0) {
      performance.mark('card-visible', { startTime: entry.time });
      visible.disconnect();
    }
  });
  const observer = new MutationObserver(() => {
    const card = document.querySelector('article');
    if (card?.querySelector('h2')?.textContent.trim()) {
      visible.observe(card);
      observer.disconnect();
    }
  });
  observer.observe(document, { childList: true, subtree: true });
}

async function measure(page, route, api) {
  const url = origin + '/app/' + route;
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.url() === origin + api),
    page.goto(url),
  ]);
  assert.equal(response.status(), 200);
  const items = await response.json();
  assert.equal(items.length, 100);
  await page.waitForFunction(
    () => performance.getEntriesByName('card-visible').length > 0,
  );
  assert.equal(page.url(), url);
  const name = route === 'catalog' ? items[0].name : items[0].product.name;
  assert.equal(await page.locator('article h2').first().innerText(), name);
  const { end, visible } = await page.evaluate(
    (path) => ({
      end: performance
        .getEntriesByName(location.origin + path, 'resource')
        .at(-1)?.responseEnd,
      visible: performance.getEntriesByName('card-visible')[0].startTime,
    }),
    api,
  );
  assert.ok(end > 0 && visible >= end, 'Missing or inconsistent page timings');
  return {
    route,
    apiReadyMs: +end.toFixed(1),
    cardMs: +visible.toFixed(1),
    gapMs: +(visible - end).toFixed(1),
  };
}

let browser;
try {
  await app.listen({ host: '127.0.0.1', port: 3115 });
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 412, height: 823 },
    deviceScaleFactor: 1.75,
    isMobile: true,
  });
  const login = await page.request.post(origin + '/api/auth/login', {
    headers: { origin },
    data: { email: 'user1@load.example', password: 'Load-test-123!' },
  });
  assert.equal(login.status(), 200);
  try {
    await page.addInitScript(trackFirstCard);
    console.log(
      'Build SHA:',
      (await (await page.request.get(origin + '/version')).json()).sha,
    );
    const rows = [];
    for (let run = 0; run <= 3; run++) {
      for (const [route, api] of [
        ['catalog', '/api/products'],
        ['reservations', '/api/reservations'],
      ]) {
        const times = await measure(page, route, api);
        if (run > 0) rows.push({ run, ...times });
      }
    }
    console.table(rows);
    await mkdir('reports/lighthouse', { recursive: true });
    await writeFile(
      'reports/lighthouse/first-card.json',
      JSON.stringify(
        {
          sha,
          browser: browser.version(),
          viewport: page.viewportSize(),
          rows,
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    await page.request.post(origin + '/api/auth/logout', {
      headers: { origin },
    });
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await app.close();
  }
}
