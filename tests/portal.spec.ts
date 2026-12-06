import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const root = process.env.E2E_ROOT ?? process.cwd();
const entryPaths = readdirSync(join(root, 'src/content/portal'))
  .filter(
    (id) =>
      !/^draft: true$/m.test(
        readFileSync(join(root, `src/content/portal/${id}/index.md`), 'utf8'),
      ),
  )
  .map((id) => `/${id}/`);
const routes = [
  '/',
  ...entryPaths,
  '/notes/',
  '/experiments/',
  '/concepts/',
  '/miscellaneous/',
  '/vault/',
  '/topics/',
  '/books/',
  '/papers/',
  '/topics/e2e-astro/',
  '/series/e2e-series/',
  '/recent/',
  '/search/',
  '/missing-entry/',
];

// Keep the provider boundary deterministic; do not rely on X availability in CI.
test.beforeEach(async ({ page }) => {
  await page.route('https://platform.x.com/widgets.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.twttr = { widgets: {
        createTweet: async (id, host, options) => {
          const frame = document.createElement('iframe');
          frame.title = 'X embedded post';
          frame.src = 'https://platform.twitter.com/embed/Tweet.html?' +
            new URLSearchParams({ id, ...options });
          host.append(frame);
          return frame;
        }
      }};`,
    }),
  );
  await page.route('https://platform.twitter.com/embed/Tweet.html?*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en"><title>X post fixture</title><body><article aria-label="Post">The configured post.</article></body></html>',
    }),
  );
});

for (const route of routes) {
  test(`${route} accessibility, privacy, security and budgets`, async ({
    page,
    context,
    request,
  }) => {
    const requests: string[] = [];
    const errors: string[] = [];
    page.on('request', (req) => requests.push(req.url()));
    page.on('pageerror', (err) => errors.push(err.message));
    await page.addInitScript(() => {
      (window as unknown as { cspViolations: string[] }).cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) =>
        (window as unknown as { cspViolations: string[] }).cspViolations.push(
          `${e.violatedDirective}: ${e.blockedURI}`,
        ),
      );
    });
    const response = (await page.goto(route))!;
    await page.waitForLoadState('networkidle');
    expect(response.status()).toBe(route === '/missing-entry/' ? 404 : 200);
    expect(response.headers()['x-content-type-options']).toBe('nosniff');
    expect(response.headers()['strict-transport-security']).toContain(
      'max-age=63072000',
    );
    expect(response.headers()['referrer-policy']).toBe(
      'strict-origin-when-cross-origin',
    );
    expect(response.headers()['permissions-policy']).toContain('camera=()');
    expect(response.headers()['content-security-policy']).toContain(
      "frame-ancestors 'none'",
    );
    await expect(page.locator('h1')).toHaveCount(1);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(results.violations).toEqual([]);
    expect(
      requests.filter(
        (url) =>
          new URL(url).origin !== 'http://localhost:8788' &&
          url !== 'https://platform.x.com/widgets.js' &&
          !url.startsWith('https://platform.twitter.com/embed/Tweet.html?'),
      ),
    ).toEqual([]);
    expect(await context.cookies()).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as unknown as { cspViolations: string[] }).cspViolations,
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
    const scripts = await page
      .locator('script:not([type="application/ld+json"])')
      .evaluateAll((nodes) =>
        nodes.map((n) => ({
          src: n.getAttribute('src'),
          text: n.textContent ?? '',
        })),
      );
    const policy = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    if (route !== '/search/') expect(policy).not.toContain('wasm-unsafe-eval');
    for (const script of scripts.filter((s) => !s.src)) {
      expect(policy).toContain(
        `sha256-${createHash('sha256').update(script.text).digest('base64')}`,
      );
    }
    if (entryPaths.includes(route)) {
      const external = scripts.filter((s) => s.src).map((s) => s.src!);
      expect(external).toHaveLength(2);
      expect(external).toContain('https://platform.x.com/widgets.js');
      expect(
        external.some((src) => /^\/_astro\/x-post\.[\w-]+\.js$/.test(src)),
      ).toBe(true);
      expect(
        scripts.reduce((sum, s) => sum + Buffer.byteLength(s.text), 0),
      ).toBeLessThanOrEqual(1536);
    }
    if (route !== '/search/')
      expect(requests.some((url) => url.includes('/pagefind/'))).toBe(false);
    const styles = await page
      .locator('link[rel="stylesheet"]')
      .evaluateAll((nodes) => nodes.map((n) => (n as HTMLLinkElement).href));
    let cssBytes = 0;
    for (const url of styles) {
      const stylesheet = await request.get(url);
      expect(stylesheet.ok()).toBe(true);
      if (url.includes('/_astro/'))
        expect(stylesheet.headers()['cache-control']).toContain('immutable');
      cssBytes += gzipSync(await stylesheet.body()).byteLength;
    }
    cssBytes += gzipSync(
      (await page.locator('style').allTextContents()).join('\n'),
    ).byteLength;
    expect(cssBytes).toBeLessThanOrEqual(15 * 1024);
    await page.keyboard.press('Tab');
    await expect(
      page.getByRole('link', { name: 'Skip to content' }),
    ).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
  });
}

test('bookshelf navigation, personal ratings and optional dates', async ({
  page,
}) => {
  await page.goto('/');
  const preview = page
    .locator('.site-body__sidebar')
    .getByRole('region', { name: 'From the bookshelf' });
  await expect(preview.locator('.book')).toHaveCount(3);
  await expect(page.locator('main .reading-preview')).toHaveCount(0);
  await expect(
    preview.getByRole('link', { name: 'View all 3 books' }),
  ).toHaveAttribute('href', '/books/');
  await expect(
    preview.getByRole('link', { name: 'A reader’s first book' }),
  ).toHaveAttribute('href', 'https://www.goodreads.com/book/show/1');
  const link = page
    .getByRole('navigation', { name: 'Primary', exact: true })
    .getByRole('link', { name: 'Book Shelf', exact: true });
  await link.click();
  await expect(page).toHaveURL('/books/');
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.book')).toHaveCount(3);
  await expect(
    page.getByRole('link', { name: 'A reader’s first book' }),
  ).toHaveAttribute('href', 'https://www.goodreads.com/book/show/1');
  await expect(page.locator('.book').first()).toContainText('My rating: 5/5');
  await expect(page.locator('.book').last()).toContainText('Not rated');
  await expect(page.locator('.book').last().locator('time')).toHaveCount(0);
  for (const route of ['/', '/books/']) {
    await page.goto(route);
    for (const width of [1440, 851, 768, 561, 320]) {
      await page.setViewportSize({ width, height: 900 });
      if (route === '/') {
        const sidebar = (await page
          .locator('.site-body__sidebar')
          .boundingBox())!;
        const previewBounds = (await preview.boundingBox())!;
        expect(previewBounds.x).toBeGreaterThanOrEqual(sidebar.x);
        expect(previewBounds.x + previewBounds.width).toBeLessThanOrEqual(
          sidebar.x + sidebar.width + 1,
        );
      }
      const cards = await page.locator('.book__cover').evaluateAll((covers) =>
        covers.map((cover) => {
          const bounds = cover.getBoundingClientRect();
          const title = cover.querySelector('h3')!.getBoundingClientRect();
          const author = cover
            .querySelector('.book__cover-author')!
            .getBoundingClientRect();
          return {
            width: Math.round(bounds.width),
            height: Math.round(bounds.height),
            fits:
              title.top >= bounds.top &&
              title.bottom <= author.top &&
              author.bottom <= bounds.bottom,
          };
        }),
      );
      expect(new Set(cards.map((card) => card.width)).size).toBe(1);
      expect(new Set(cards.map((card) => card.height)).size).toBe(1);
      expect(cards.every((card) => card.fits)).toBe(true);
      await expect(
        page.locator('.book > h3, .book > .book__author'),
      ).toHaveCount(0);
    }
  }
});

test('theme toggle supports keyboard and survives navigation', async ({
  page,
}) => {
  await page.goto('/');
  const toggle = page.getByRole('button', { name: 'Mode' });
  const pressed = await toggle.getAttribute('aria-pressed');
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute(
    'aria-pressed',
    String(pressed !== 'true'),
  );
  await page.goto('/topics/');
  await expect(toggle).toHaveAttribute(
    'aria-pressed',
    String(pressed !== 'true'),
  );
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-pressed', pressed!);
});

test('search returns entries and filters by section, stage and topic', async ({
  page,
}) => {
  await page.goto('/search/');
  await page.getByRole('searchbox').fill('static');
  await expect(page.locator('pagefind-results a').first()).toBeVisible();
  for (const [label, value] of [
    ['Section', 'Vault'],
    ['Growth stage', 'abstract'],
    ['Topic', 'E2E Cloudflare'],
  ] as const) {
    await page.getByRole('combobox', { name: label }).click();
    await page.getByRole('option', { name: new RegExp(value, 'i') }).click();
    await page.keyboard.press('Escape');
  }
  await expect(page.locator('pagefind-results')).toContainText(
    'A small reference for static hosting',
  );
  await expect(
    page.locator('pagefind-results a[href="/static-hosting-reference/"]'),
  ).toHaveCount(1);
  await page.getByRole('searchbox').fill('nonexistentzzzzzz');
  await expect(page.locator('pagefind-summary')).toContainText(/no results/i);
});

for (const { label, path, entry, title, query } of [
  {
    label: 'Concepts',
    path: '/concepts/',
    entry: '/revisit-the-assumptions/',
    title: 'Revisit the assumptions, not just the code',
    query: 'assumptions',
  },
  {
    label: 'Miscellaneous',
    path: '/miscellaneous/',
    entry: '/content-can-move-urls-can-stay/',
    title: 'Content can move. Its URL can stay.',
    query: 'stable',
  },
  {
    label: 'Notes',
    path: '/notes/',
    entry: '/a-place-for-unfinished-ideas/',
    title: 'A place for unfinished ideas',
    query: 'unfinished',
  },
] as const) {
  test(`${label} navigation, entry labels and search filters stay connected`, async ({
    page,
  }) => {
    await page.goto('/');
    const navigation = page.getByRole('navigation', {
      name: 'Primary',
      exact: true,
    });
    const sectionLink = navigation.getByRole('link', {
      name: label,
      exact: true,
    });
    await expect(sectionLink).toHaveAttribute('href', path);
    await expect(
      page.locator('.section-card__link').filter({ hasText: label }),
    ).toHaveAttribute('href', path);
    await sectionLink.click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(sectionLink).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(label);
    await page.getByRole('link', { name: title }).click();
    await expect(page).toHaveURL(new RegExp(`${entry}$`));
    await expect(page.locator('[data-pagefind-filter="section"]')).toHaveText(
      label,
    );
    await expect(
      page.locator('[data-pagefind-filter="section"]'),
    ).toHaveAttribute('href', path);
    await page.goto('/search/');
    await page.getByRole('searchbox').fill(query);
    await expect(page.locator('pagefind-results a').first()).toBeVisible();
    await page.getByRole('combobox', { name: 'Section' }).click();
    await page.getByRole('option', { name: new RegExp(`^${label},`) }).click();
    await page.getByRole('heading', { level: 1 }).click();
    await expect(page.locator('pagefind-summary')).toContainText(/^1 result\b/);
    await expect(
      page.locator(`pagefind-results a[href="${entry}"]`),
    ).toHaveCount(1);
  });
}

test('X sidebar embeds the configured post and retains a usable fallback', async ({
  page,
}) => {
  await page.goto('/');
  const sidebar = page.getByRole('complementary', { name: 'Post on X' });
  const post = sidebar.locator('blockquote');
  await expect(sidebar.locator('.twitter-timeline')).toHaveCount(0);
  const config = readFileSync(join(root, 'src/site.ts'), 'utf8');
  const profile = config.match(/twitter: '([^']+)'/)![1]!;
  const postUrl = config.match(/X_POST_URL: string =\s*'([^']+)'/)![1]!;
  await expect(
    sidebar.getByRole('link', { name: 'View profile on X' }),
  ).toHaveAttribute('href', profile);
  await expect(post.locator('a')).toHaveAttribute('href', postUrl);
  await expect(sidebar.locator('iframe')).toHaveAttribute(
    'src',
    /https:\/\/platform\.twitter\.com\/embed\/Tweet\.html\?.*dnt=true.*conversation=none/,
  );
  await expect(
    page
      .getByRole('navigation', { name: 'Footer', exact: true })
      .getByRole('link', { name: /Twitter/ }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  const main = (await page.locator('main').boundingBox())!;
  const aside = (await sidebar.boundingBox())!;
  expect(aside.y).toBeGreaterThanOrEqual(main.y + main.height);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test('X post follows selected mode, navigation and system preference', async ({
  page,
}) => {
  const frame = page.locator('[data-x-frame] iframe');
  await page.goto('/?theme=dark');
  await expect(frame).toHaveAttribute('src', /[?&]theme=dark(?:&|$)/);
  await page.getByRole('button', { name: 'Mode' }).click();
  await expect(frame).toHaveAttribute('src', /[?&]theme=light(?:&|$)/);
  await expect(frame).toHaveCount(1);
  await page.goto('/topics/');
  await expect(frame).toHaveAttribute('src', /[?&]theme=light(?:&|$)/);
  await page.getByRole('button', { name: 'Mode' }).click();
  await expect(frame).toHaveAttribute('src', /[?&]theme=dark(?:&|$)/);
  // An explicit choice remains selected when the system preference changes.
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(frame).toHaveAttribute('src', /[?&]theme=dark(?:&|$)/);
  await page.evaluate(() => localStorage.removeItem('theme'));
  await page.goto('/');
  await expect(frame).toHaveAttribute('src', /[?&]theme=light(?:&|$)/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(frame).toHaveAttribute('src', /[?&]theme=dark(?:&|$)/);
  await expect(frame).toHaveCount(1);
});

test('X sidebar keeps profile links when the provider is blocked', async ({
  page,
}) => {
  await page.route('https://platform.x.com/widgets.js', (route) =>
    route.abort(),
  );
  await page.goto('/');
  const sidebar = page.getByRole('complementary', { name: 'Post on X' });
  await expect(
    sidebar.getByRole('link', { name: 'Read this post on X' }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole('link', { name: 'View profile on X' }),
  ).toBeVisible();
  await expect(sidebar.locator('iframe')).toHaveCount(0);
});

test('copy code and activate video only on request', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value: string) => {
          (window as unknown as { copied: string }).copied = value;
        },
      },
    }),
  );
  await page.goto('/static-hosting-reference/');
  await page.getByRole('button', { name: 'Copy code' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as { copied: string }).copied),
  ).toContain("output: 'static'");
  await expect(
    page.locator('iframe[src^="https://www.youtube-nocookie.com/"]'),
  ).toHaveCount(0);
  // Block the remote player after observing its activation URL; third-party playback is outside the privacy guarantee.
  let activated = false;
  await page.route('https://www.youtube-nocookie.com/**', (route) => {
    activated = true;
    return route.fulfill({
      status: 200,
      body: '<html><body>Player test</body></html>',
    });
  });
  await page.getByRole('button', { name: /Play video/ }).click();
  await expect(
    page.locator('iframe[src^="https://www.youtube-nocookie.com/"]'),
  ).toHaveAttribute('src', /^https:\/\/www.youtube-nocookie.com\/embed\//);
  await expect.poll(() => activated).toBe(true);
});

test('content metadata, backlinks and series are rendered', async ({
  page,
}) => {
  await page.goto('/testing-the-smallest-script/');
  await expect(page.getByText('Epistemic note.')).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'On this page' }),
  ).toBeVisible();
  await expect(
    page.getByRole('complementary', { name: 'Connections' }),
  ).toContainText('A place for unfinished ideas');
  await expect(
    page.getByRole('link', { name: 'See how this grew' }),
  ).toHaveAttribute('href', /\/commits\/main\/src\/content\/portal\//);
  await page.goto('/series/e2e-series/');
  await expect(
    page.getByRole('link', { name: 'A small reference for static hosting' }),
  ).toBeVisible();
});

test('production excludes drafts, preserves redirects and serves permanent URLs', async ({
  request,
}) => {
  const redirects = readFileSync(join(root, 'public/_redirects'), 'utf8')
    .split('\n')
    .filter((line) => /^\//.test(line))
    .map((line) => line.trim().split(/\s+/));
  expect(redirects.length).toBeGreaterThan(0);
  for (const [path, target, status] of redirects) {
    expect(status).toBe('301');
    const r = await request.get(path!, { maxRedirects: 0 });
    expect(r.status()).toBe(301);
    expect(r.headers()['location']).toBe(target);
  }
  expect((await request.get('/draft-workbench/')).status()).toBe(404);
  const feed = await (await request.get('/rss.xml')).text();
  expect(feed).not.toContain('Draft workbench');
  expect((feed.match(/<item>/g) ?? []).length).toBe(entryPaths.length);
  for (const path of entryPaths)
    expect((await request.get(path)).status()).toBe(200);
  const sitemap = readFileSync(join(root, 'dist/sitemap-0.xml'), 'utf8');
  expect(sitemap).toContain('/concepts/');
  expect(sitemap).toContain('/miscellaneous/');
  expect(sitemap).not.toContain('/modals/');
  expect(sitemap).not.toContain('/catch-all/');
  expect(sitemap).toContain('/notes/');
  expect(sitemap).not.toContain('/signals/');
  expect(sitemap).not.toContain('/search/');
  expect(sitemap).not.toContain('/draft-workbench/');
});

test('native navigation and video fallback work without JavaScript', async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    colorScheme: 'dark',
  });
  const page = await context.newPage();
  await page.goto('http://localhost:8788/static-hosting-reference/');
  await expect(page.getByRole('button', { name: 'Mode' })).toBeHidden();
  await expect(
    page.getByRole('link', { name: /Watch .* on YouTube/ }),
  ).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Primary', exact: true })
    .getByRole('link', { name: 'Topics' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Topic map', exact: true }),
  ).toBeVisible();
  await context.close();
});

test('Paper Shelf is reachable from the primary navigation', async ({
  page,
}) => {
  await page.goto('/');
  const link = page
    .getByRole('navigation', { name: 'Primary', exact: true })
    .getByRole('link', { name: 'Paper Shelf', exact: true });
  await link.click();
  await expect(page).toHaveURL('/papers/');
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('heading', { name: 'Paper Shelf', level: 1 }),
  ).toBeVisible();
});

test('narrow viewport and reduced motion remain usable', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const route of [
    '/',
    '/books/',
    '/papers/',
    '/static-hosting-reference/',
    '/search/',
  ]) {
    await page.goto(route);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      await page
        .locator('body')
        .evaluate((el) => getComputedStyle(el).animationDuration),
    ).toBe('1e-05s');
  }
});

test('shared typography and homepage grids survive component CSS ordering', async ({
  page,
}) => {
  // These routes load different combinations of unlayered vendor styles.
  for (const route of ['/', '/topics/', '/search/']) {
    await page.goto(route);
    const toggle = page.getByRole('button', { name: 'Mode' });
    const font = await page
      .getByRole('navigation', { name: 'Primary', exact: true })
      .evaluate((el) => getComputedStyle(el).fontFamily);
    await expect(toggle).toHaveCSS('font-family', font);
    await expect(toggle).toHaveCSS('font-size', '12px');
  }
  for (const [width, columns] of [
    [1440, 3],
    [768, 2],
    [390, 1],
  ] as const) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/');
    const grids = await page
      .locator('.section-grid, .l-entry-grid')
      .evaluateAll((els) =>
        els.map(
          (el) => getComputedStyle(el).gridTemplateColumns.split(' ').length,
        ),
      );
    expect(grids.every((count) => count === columns)).toBe(true);
  }
});
