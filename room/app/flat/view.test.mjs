import assert from 'node:assert/strict';
import { accessSync, constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const viewPath = resolve(here, 'view.mjs');
const require = createRequire(import.meta.url);
const { chromium } = require(resolve(here, '../../../wizbar/node_modules/playwright-core'));

function findChromium() {
  const candidates = process.env.CHROMIUM_PATH
    ? [process.env.CHROMIUM_PATH]
    : [
        chromium.executablePath(),
        ...(process.env.PATH ?? '')
          .split(delimiter)
          .flatMap((dir) =>
            ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'].map((name) =>
              join(dir, name),
            ),
          ),
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ];
  return candidates.find((p) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const OWNER_SCENE = {
  schema: 'openwiz.room.v1',
  read_at: '2031-01-02T03:04:05Z',
  mode: 'owner',
  stations: [
    { family: 'alpha', label: 'Alpha family', text: 'Alpha family station: 2 agents.' },
    { family: 'beta', label: 'Beta family', text: 'Beta family station: 2 agents.' },
  ],
  figures: [
    {
      name: 'builder-4101',
      role: 'builder',
      state: 'building',
      ticket: 4101,
      pull_request: { repository: 'synthetic-owner/synthetic-repo', number: 4203 },
      record: { kind: 'comment', repository: 'synthetic-owner/synthetic-repo', number: 4101, id: 9101 },
      status_note: 'Opened pull request 4203; checks are running.',
      station: 'alpha',
      text: 'builder-4101 at the Alpha station is building ticket 4101.',
      taps: [{ label: 'Prioritize', line: 'prioritize #4101' }],
    },
    {
      name: 'fleet-4100',
      role: 'fleet',
      state: 'queued',
      ticket: null,
      pull_request: null,
      record: { kind: 'issue', repository: 'synthetic-owner/synthetic-repo', number: 4100 },
      status_note: null,
      station: 'beta',
      text: 'fleet-4100 at the Beta station is queued for spec 4100.',
      taps: [{ label: 'Pause spec', line: 'pause spec #4100' }],
    },
  ],
  pipeline: {
    build: [
      {
        repository: 'synthetic-owner/synthetic-repo',
        number: 4203,
        ticket: 4101,
        text: 'Pull request 4203 for ticket 4101 is building.',
      },
    ],
    review: [
      {
        repository: 'synthetic-owner/synthetic-repo',
        number: 4201,
        ticket: 4102,
        text: 'Pull request 4201 for ticket 4102 is in review.',
      },
    ],
    merge: [],
  },
  meters: [
    {
      lane: 'local:alpha:main',
      window: 'five-hour',
      used_percent: 0,
      resets_at: '2031-01-02T06:00:00Z',
      budget: { spent: 0, target: 80, unit: 'percent', by: '2031-01-02T06:00:00Z', pace: 'behind' },
      text: 'Alpha main five-hour window: 0 percent used of an 80 percent target, behind pace.',
    },
  ],
  requests: [
    {
      repository: 'synthetic-owner/synthetic-repo',
      number: 4150,
      stage: 'building',
      eta: '2031-01-03T12:00:00Z',
      text: 'Request 4150 is building, estimated 2031-01-03 12:00 UTC.',
    },
  ],
  beacons: [
    {
      id: 'spec:synthetic-owner/synthetic-repo#4100@0123456789ab',
      kind: 'spec-to-approve',
      text: 'Spec 4100 waits for plan approval.',
      taps: [{ label: 'Approve', line: 'approve plan #4100 fingerprint 0123456789ab' }],
    },
  ],
  unavailable: [],
};

const OWNER_UNAVAILABLE = {
  schema: 'openwiz.room.v1',
  read_at: '2031-01-02T03:04:05Z',
  mode: 'owner',
  stations: null,
  figures: null,
  pipeline: null,
  meters: null,
  requests: [],
  beacons: null,
  unavailable: [
    { source: 'states', reason: 'The states file is missing.' },
    { source: 'usage', reason: 'The usage command exited with an error.' },
    { source: 'feed', reason: 'The feed file failed its schema.' },
  ],
};

const PUBLIC_SCENE = {
  schema: 'openwiz.room.v1',
  mode: 'public',
  read_at: '2031-01-02T03:00:00Z',
  prs_merged_total: 1234,
  prs_merged_7d: 0,
  drivers_verified: 7,
  agents_running: 12,
};

const PUBLIC_UNAVAILABLE = {
  schema: 'openwiz.room.v1',
  mode: 'public',
  read_at: '2031-01-02T03:00:00Z',
  prs_merged_total: null,
  prs_merged_7d: 0,
  drivers_verified: null,
  agents_running: null,
};

let server;
let browser;
let baseUrl;

before(async () => {
  const browserPath = findChromium();
  assert.ok(browserPath, 'Chromium executable is required for headless 2D room tests');

  server = http.createServer(async (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<title>OpenWiz Room 2D</title>' +
          '<style>body{margin:0;padding:12px;font-family:sans-serif;overflow-wrap:anywhere}</style>' +
          '</head><body><main><h1>OpenWiz</h1><div id="root"><p id="stale">Stale content</p></div></main></body></html>',
      );
      return;
    }
    if (req.url === '/view.mjs') {
      try {
        const source = await readFile(viewPath, 'utf8');
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(source);
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('missing view.mjs');
      }
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  browser = await chromium.launch({ executablePath: browserPath });
});

after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
});

async function renderInPage(scene, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const externalRequests = [];
  page.on('request', (req) => {
    if (!req.url().startsWith(baseUrl)) externalRequests.push(req.url());
  });
  await page.goto(baseUrl, { waitUntil: 'load' });
  await page.evaluate(async (inputScene) => {
    const mod = await import('/view.mjs');
    if (typeof mod.renderRoom2d !== 'function') {
      throw new Error('renderRoom2d export is missing');
    }
    mod.renderRoom2d(document.getElementById('root'), inputScene);
  }, scene);
  return { context, page, externalRequests };
}

async function checkA11y(page, expectedMaxWidth) {
  const report = await page.evaluate((maxWidth) => {
    const root = document.getElementById('root');
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')];
    const levels = headings.map((h) => Number(h.tagName.slice(1)));
    const emptyHeadings = headings.filter((h) => !h.textContent?.trim()).length;
    let skippedHeading = false;
    for (let i = 1; i < levels.length; i++) {
      if (levels[i] > levels[i - 1] + 1) skippedHeading = true;
    }
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
    const duplicateIds = ids.length - new Set(ids).size;
    const regions = [...root.querySelectorAll('section')];
    const unnamedRegions = regions.filter((sec) => {
      const ariaLabel = sec.getAttribute('aria-label')?.trim();
      const labelledBy = sec.getAttribute('aria-labelledby');
      const labelEl = labelledBy ? document.getElementById(labelledBy) : null;
      return !ariaLabel && !labelEl?.textContent?.trim();
    }).length;
    const interactive = root.querySelectorAll('button, a[href], input, select, textarea, form').length;
    const hasReactOrThree = Boolean(window.React || window.THREE);
    const overflowX = document.documentElement.scrollWidth > maxWidth;
    return {
      headingCount: headings.length,
      levels,
      emptyHeadings,
      skippedHeading,
      duplicateIds,
      regionCount: regions.length,
      unnamedRegions,
      interactive,
      hasReactOrThree,
      overflowX,
      scrollWidth: document.documentElement.scrollWidth,
    };
  }, expectedMaxWidth);

  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const axHeadings = nodes.filter((n) => n.role?.value === 'heading' && n.name?.value?.trim());
  const axLists = nodes.filter((n) => n.role?.value === 'list' || n.role?.value === 'DescriptionList');
  const axStatuses = nodes.filter((n) => n.role?.value === 'status');
  return { ...report, axHeadings: axHeadings.length, axLists: axLists.length, axStatuses: axStatuses.length };
}

test('owner fixture renders all sections, valid zero counts, semantic headings/lists, and no controls at 390px and 1440px', async () => {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    const { context, page, externalRequests } = await renderInPage(OWNER_SCENE, viewport);
    try {
      assert.deepEqual(externalRequests, []);
      assert.equal(await page.locator('#stale').count(), 0, 'container contents must be replaced');

      const text = await page.locator('#root').innerText();
      for (const expected of [
        '2031-01-02T03:04:05Z',
        'Alpha family',
        'Beta family',
        'builder-4101',
        'building',
        'fleet-4100',
        'queued',
        'Pull request 4203',
        'Pull request 4201',
        'Merge (0)',
        '0 pull requests',
        'local:alpha:main',
        '0%',
        'Request 4150',
        'Spec 4100 waits for plan approval.',
      ]) {
        assert.ok(text.includes(expected), `owner view at ${viewport.width}px missing: ${expected}`);
      }

      const a11y = await checkA11y(page, viewport.width);
      assert.equal(a11y.emptyHeadings, 0);
      assert.equal(a11y.skippedHeading, false);
      assert.equal(a11y.duplicateIds, 0);
      assert.equal(a11y.unnamedRegions, 0);
      assert.ok(a11y.regionCount >= 7, 'root + 6 owner sections should be named regions');
      assert.equal(a11y.interactive, 0, 'standalone 2D view must not render owner action controls');
      assert.equal(a11y.hasReactOrThree, false);
      assert.equal(a11y.overflowX, false, `horizontal overflow at ${viewport.width}px: ${a11y.scrollWidth}`);
      assert.ok(a11y.axHeadings >= 10, `expected >=10 accessible headings, got ${a11y.axHeadings}`);
      assert.ok(a11y.axLists >= 5, `expected >=5 accessible lists, got ${a11y.axLists}`);
      assert.ok(a11y.axStatuses >= 1, 'expected status landmark');
    } finally {
      await context.close();
    }
  }
});

test('owner unavailable fixture shows unavailable reasons and keeps readable empty sources visible as zero', async () => {
  const { context, page, externalRequests } = await renderInPage(OWNER_UNAVAILABLE, { width: 390, height: 844 });
  try {
    assert.deepEqual(externalRequests, []);
    const text = await page.locator('#root').innerText();
    assert.ok(text.includes('The states file is missing.'));
    assert.ok(text.includes('The usage command exited with an error.'));
    assert.ok(text.includes('The feed file failed its schema.'));
    assert.ok(text.includes('0 requests'));

    const a11y = await checkA11y(page, 390);
    assert.equal(a11y.emptyHeadings, 0);
    assert.equal(a11y.skippedHeading, false);
    assert.equal(a11y.duplicateIds, 0);
    assert.equal(a11y.unnamedRegions, 0);
    assert.equal(a11y.overflowX, false);
    assert.ok(a11y.axStatuses >= 4, 'unavailable sections must expose status text');
  } finally {
    await context.close();
  }
});

test('public fixture renders only the four safe numbers and read time, ignoring any extra fields, with zero controls', async () => {
  const polluted = {
    ...PUBLIC_SCENE,
    stations: OWNER_SCENE.stations,
    figures: OWNER_SCENE.figures,
    beacons: OWNER_SCENE.beacons,
  };
  const { context, page, externalRequests } = await renderInPage(polluted, { width: 390, height: 844 });
  try {
    assert.deepEqual(externalRequests, []);
    const text = await page.locator('#root').innerText();
    for (const expected of ['2031-01-02T03:00:00Z', '1234', '0', '7', '12']) {
      assert.ok(text.includes(expected), `public view missing: ${expected}`);
    }
    for (const forbidden of ['Alpha family', 'builder-4101', 'Spec 4100', 'Approve', 'Prioritize']) {
      assert.ok(!text.includes(forbidden), `public view leaked owner text: ${forbidden}`);
    }

    const a11y = await checkA11y(page, 390);
    assert.equal(a11y.emptyHeadings, 0);
    assert.equal(a11y.skippedHeading, false);
    assert.equal(a11y.duplicateIds, 0);
    assert.equal(a11y.unnamedRegions, 0);
    assert.equal(a11y.interactive, 0);
    assert.equal(a11y.overflowX, false);
  } finally {
    await context.close();
  }
});

test('public unavailable fixture distinguishes null (Unavailable) from valid zero (0)', async () => {
  const { context, page } = await renderInPage(PUBLIC_UNAVAILABLE, { width: 390, height: 844 });
  try {
    const items = await page.locator('#root dd').allInnerTexts();
    assert.deepEqual(items, ['Unavailable', '0', 'Unavailable', 'Unavailable']);
  } finally {
    await context.close();
  }
});

test('invalid or missing scene fails closed and repeated renders replace DOM cleanly without duplicate IDs', async () => {
  const { context, page } = await renderInPage(null, { width: 390, height: 844 });
  try {
    const text = await page.locator('#root').innerText();
    assert.match(text, /unavailable|invalid/i);
    await page.evaluate(async (scene) => {
      const { renderRoom2d } = await import('/view.mjs');
      const root = document.getElementById('root');
      renderRoom2d(root, scene);
      renderRoom2d(root, scene);
    }, OWNER_SCENE);
    const a11y = await checkA11y(page, 390);
    assert.equal(a11y.duplicateIds, 0);
    assert.equal(await page.locator('#root > section').count(), 1);
  } finally {
    await context.close();
  }
});
