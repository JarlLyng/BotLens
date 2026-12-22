// Tests for the robots.txt parser and the JS-rendering heuristic in popup.js.
// Run with `npm test`. They load the shipped popup.js; see test/load-popup.js.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPopup, plain } = require('./load-popup');

const P = loadPopup();
const parse = (txt, path = '/') => plain(P.parseRobotsTxt(txt, path));
// Every AI bot popup.js knows, read from the parser so the tests need no copy of the list.
const ALL_BOTS = parse('User-agent: *\nDisallow: /').blockedBots;

describe('parseRobotsTxt', () => {
  test('User-agent: * with Disallow: / blocks all 20+ known AI bots', () => {
    assert.ok(ALL_BOTS.length >= 20, `only ${ALL_BOTS.length} bots`);
    assert.ok(ALL_BOTS.includes('gptbot') && ALL_BOTS.includes('claudebot'));
  });

  test('a missing or empty file blocks nothing', () => {
    for (const txt of [null, undefined, '']) {
      const r = parse(txt);
      assert.equal(r.exists, false);
      assert.equal(r.blockedAll, false);
      assert.deepEqual(r.blockedBots, []);
    }
  });

  test('a file of only comments and blank lines blocks nothing', () => {
    const r = parse('# nothing here\n\n   \n# still nothing');
    assert.equal(r.exists, true);
    assert.equal(r.blockedAll, false);
    assert.deepEqual(r.blockedBots, []);
  });

  test('User-agent: * with Disallow: / blocks everything', () => {
    assert.equal(parse('User-agent: *\nDisallow: /').blockedAll, true);
  });

  test('a GPTBot group blocks GPTBot and nothing else', () => {
    const r = parse('User-agent: GPTBot\nDisallow: /');
    assert.deepEqual(r.blockedBots, ['gptbot']);
    assert.equal(r.blockedAll, false);
  });

  test('user-agent matching is case-insensitive', () => {
    assert.deepEqual(parse('User-agent: gPtBoT\nDisallow: /').blockedBots, ['gptbot']);
  });

  test('consecutive User-agent lines share one group', () => {
    const r = parse('User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /');
    assert.deepEqual(r.blockedBots.sort(), ['claudebot', 'gptbot']);
  });

  test('Allow overrides Disallow at equal length', () => {
    const r = parse('User-agent: GPTBot\nDisallow: /docs\nAllow: /docs', '/docs');
    assert.deepEqual(r.blockedBots, []);
  });

  test('a longer Disallow beats a shorter Allow', () => {
    const r = parse('User-agent: GPTBot\nAllow: /docs\nDisallow: /docs/private', '/docs/private/page');
    assert.deepEqual(r.blockedBots, ['gptbot']);
  });

  test('a longer Allow beats a shorter Disallow', () => {
    const r = parse('User-agent: GPTBot\nDisallow: /docs\nAllow: /docs/public', '/docs/public/page');
    assert.deepEqual(r.blockedBots, []);
  });

  test('an empty Disallow allows everything', () => {
    assert.deepEqual(parse('User-agent: GPTBot\nDisallow:').blockedBots, []);
  });

  test('a Disallow for another path does not block this one', () => {
    assert.deepEqual(parse('User-agent: GPTBot\nDisallow: /admin', '/').blockedBots, []);
  });

  test('comments, inline comments and blank lines are ignored', () => {
    const r = parse('# header\nUser-agent: GPTBot # inline\n\nDisallow: / # everything');
    assert.deepEqual(r.blockedBots, ['gptbot']);
  });

  test('path matching is case-sensitive', () => {
    const txt = 'User-agent: GPTBot\nDisallow: /Private';
    assert.deepEqual(parse(txt, '/private').blockedBots, []);
    assert.deepEqual(parse(txt, '/Private').blockedBots, ['gptbot']);
  });

  // #78: Anthropic's search and user-fetch crawlers, by their current names.
  test('Claude-SearchBot and Claude-User are recognized', () => {
    assert.deepEqual(parse('User-agent: Claude-SearchBot\nDisallow: /').blockedBots, ['claude-searchbot']);
    assert.deepEqual(parse('User-agent: Claude-User\nDisallow: /').blockedBots, ['claude-user']);
  });

  // #89: names documented by each company since the list was made.
  test('newly documented AI crawlers are recognized', () => {
    for (const [ua, name] of [
      ['Google-CloudVertexBot', 'google-cloudvertexbot'],
      ['Meta-WebIndexer', 'meta-webindexer'],
      ['Amzn-SearchBot', 'amzn-searchbot'],
      ['MistralAI-Index', 'mistralai-index'],
      ['MistralAI-Training', 'mistralai-training'],
      ['webzio-extended', 'webzio-extended'],
    ]) {
      assert.deepEqual(parse(`User-agent: ${ua}\nDisallow: /`).blockedBots, [name], ua);
    }
  });

  test('older names that sites still block stay recognized', () => {
    assert.deepEqual(parse('User-agent: FacebookBot\nDisallow: /').blockedBots, ['facebookbot']);
    assert.deepEqual(parse('User-agent: omgilibot\nDisallow: /').blockedBots, ['omgilibot']);
  });

  test('OAI-AdsBot is not counted as an AI crawler', () => {
    const r = parse('User-agent: OAI-AdsBot\nDisallow: /');
    assert.deepEqual(r.blockedBots, []);
    assert.equal(r.blockedAll, false);
  });

  test('the older Anthropic names are still recognized', () => {
    assert.deepEqual(parse('User-agent: anthropic-ai\nDisallow: /').blockedBots, ['anthropic-ai']);
    assert.deepEqual(parse('User-agent: Claude-Web\nDisallow: /').blockedBots, ['claude-web']);
  });

  // RFC 9309 §2.2.1: a crawler with no group of its own uses the `*` group (#41).
  test('a bot with no group of its own falls back to the * group', () => {
    const r = parse('User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /');
    assert.equal(r.blockedBots.includes('gptbot'), false, 'GPTBot has its own Allow group');
    assert.ok(r.blockedBots.includes('claudebot'), 'ClaudeBot has no group, so * applies');
    assert.equal(r.blockedBots.length, ALL_BOTS.length - 1);
    assert.deepEqual(r.allowedBots, ['gptbot']);
  });

  test('* blocking is not "all blocked" when a bot is exempt', () => {
    assert.equal(parse('User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /').blockedAll, false);
  });

  test('an empty Disallow in its own group exempts a bot from *', () => {
    const r = parse('User-agent: *\nDisallow: /\n\nUser-agent: ClaudeBot\nDisallow:');
    assert.deepEqual(r.allowedBots, ['claudebot']);
  });

  test('a bot uses only its own group, even when * is stricter elsewhere', () => {
    const txt = 'User-agent: *\nDisallow: /private\n\nUser-agent: GPTBot\nDisallow: /tmp';
    assert.equal(parse(txt, '/private').blockedBots.includes('gptbot'), false);
    assert.ok(parse(txt, '/private').blockedBots.includes('claudebot'));
  });

  test('the * fallback respects the path', () => {
    const txt = 'User-agent: *\nDisallow: /admin';
    assert.deepEqual(parse(txt, '/').blockedBots, []);
    assert.equal(parse(txt, '/admin/users').blockedBots.length, ALL_BOTS.length);
    assert.equal(parse(txt, '/admin/users').blockedAll, true);
  });

  test('groups that name the same bot are combined', () => {
    const txt = 'User-agent: GPTBot\nDisallow: /a\n\nUser-agent: GPTBot\nDisallow: /b';
    assert.deepEqual(parse(txt, '/a').blockedBots, ['gptbot']);
    assert.deepEqual(parse(txt, '/b').blockedBots, ['gptbot']);
  });

  test('* groups are combined too', () => {
    const txt = 'User-agent: *\nDisallow: /a\n\nUser-agent: *\nDisallow: /b';
    assert.equal(parse(txt, '/b').blockedAll, true);
  });
});

describe('robots.txt signal', () => {
  const clean = { metaTags: {}, semantic: { headings: { h1: 1 }, semanticTags: 4, imageAltRatio: 1,
    imageCount: 1, textLength: 4000, hasStructuredData: true, hasLangAttr: true },
  domSize: 20000, rawHtml: 'x'.repeat(20000), rawHtmlOk: true, rawHtmlIsHtml: true };
  const robots = txt => plain(P.calculateEnhancedSignals(clean, P.parseRobotsTxt(txt, '/'))).robots;

  test('Disallow all reports every crawler blocked', () => {
    assert.equal(robots('User-agent: *\nDisallow: /').value, 'All crawlers blocked (User-agent: *)');
  });

  // #41: this said "All crawlers blocked" although the owner allowed GPTBot.
  test('Disallow all with one exception names the exception', () => {
    const n = ALL_BOTS.length - 1;
    assert.equal(robots('User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /').value,
      `${n} AI bots blocked, 1 allowed (gptbot)`);
  });

  test('a single blocked bot is listed by name', () => {
    assert.equal(robots('User-agent: GPTBot\nDisallow: /').value, '1 AI bot blocked (gptbot)');
  });
});

describe('pathMatches', () => {
  test('/ matches every path', () => {
    assert.equal(P.pathMatches('/anything/at/all', '/'), true);
  });

  test('a plain pattern is a prefix match', () => {
    assert.equal(P.pathMatches('/docs/intro', '/docs'), true);
    assert.equal(P.pathMatches('/doc', '/docs'), false);
  });

  test('* matches any run of characters', () => {
    assert.equal(P.pathMatches('/files/report.pdf', '/*.pdf'), true);
    assert.equal(P.pathMatches('/private-2024/secret', '/private*/secret'), true);
  });

  test('$ anchors the end of the path', () => {
    assert.equal(P.pathMatches('/files/report.pdf', '/*.pdf$'), true);
    assert.equal(P.pathMatches('/files/report.pdf.html', '/*.pdf$'), false);
  });

  test('regex metacharacters in a pattern are literal', () => {
    assert.equal(P.pathMatches('/a.b', '/a.b$'), true);
    assert.equal(P.pathMatches('/axb', '/a.b$'), false);
  });
});

describe('JS rendering signal', () => {
  // Everything but the JS inputs is a clean page, so only the heuristic moves.
  const allowAll = P.parseRobotsTxt('User-agent: *\nAllow: /', '/');
  const page = (initial, rendered, overrides = {}) => ({
    metaTags: {},
    semantic: { headings: { h1: 1, h2: 3, h3: 3 }, semanticTags: 4, imageAltRatio: 1,
                imageCount: 1, textLength: 4000, hasStructuredData: true, hasLangAttr: true },
    domSize: rendered,
    rawHtml: 'x'.repeat(initial),
    rawHtmlOk: true,
    rawHtmlIsHtml: true,
    ...overrides,
  });
  const signals = pageData => plain(P.calculateEnhancedSignals(pageData, allowAll));
  const js = pageData => signals(pageData).js.status;

  // #24: a fully static page was flagged "Significant client-side rendering".
  // These are the numbers measured on botlens.iamjarl.com at the time.
  test('a static page is not flagged (#24 regression)', () => {
    assert.equal(js(page(19109, 19190)), 'ok');
  });

  test('a small page with minor JS is not flagged, despite a ratio over 2', () => {
    assert.equal(js(page(3000, 8000)), 'ok');   // ratio 2.7, but only 5000 characters larger
  });

  test('a large server-rendered page is not flagged', () => {
    assert.equal(js(page(80000, 82000)), 'ok');
  });

  test('significant client-side rendering warns', () => {
    assert.equal(js(page(12000, 38000)), 'warn');
  });

  test('an SPA shell is an error', () => {
    assert.equal(js(page(1800, 55000)), 'error');
  });

  // "Could not verify" and "significant client-side rendering" are both 'warn',
  // so these check the message and the score, not only the status.
  test('a failed fetch cannot be verified, and costs no points', () => {
    const s = signals(page(0, 30000, { rawHtmlOk: false }));
    assert.equal(s.js.value, 'Could not verify SSR payload');
    assert.equal(s.score, 100);
  });

  test('a non-HTML response cannot be verified, and costs no points', () => {
    const s = signals(page(50000, 60000, { rawHtmlIsHtml: false }));
    assert.equal(s.js.value, 'Could not verify SSR payload');
    assert.equal(s.score, 100);
  });
});

// #18: Open Graph, Twitter Card and canonical offset other Content Structure
// penalties, 2 points each, and never lift the score past 100.
describe('link metadata', () => {
  const allowAll = P.parseRobotsTxt('User-agent: *\nAllow: /', '/');
  const fullOg = { title: true, description: true, image: true };
  // No H1 (-10) and no JSON-LD, so there is a penalty to offset. The JS check
  // cannot verify, which costs nothing, so only this category moves.
  const score = semantic => plain(P.calculateEnhancedSignals({
    metaTags: {}, domSize: 1, rawHtml: '', rawHtmlOk: false, rawHtmlIsHtml: true,
    semantic: { headings: { h1: 0 }, semanticTags: 4, imageAltRatio: 1, imageCount: 0,
                hasStructuredData: false, hasLangAttr: true, ...semantic },
  }, allowAll)).score;

  test('none present costs nothing extra', () => {
    assert.equal(score({}), 90);
  });

  test('each of complete Open Graph, Twitter Card and canonical is worth 2', () => {
    assert.equal(score({ openGraph: fullOg }), 92);
    assert.equal(score({ hasTwitterCard: true }), 92);
    assert.equal(score({ hasCanonical: true }), 92);
    assert.equal(score({ openGraph: fullOg, hasTwitterCard: true, hasCanonical: true }), 96);
  });

  test('Open Graph counts only with title, description and image', () => {
    assert.equal(score({ openGraph: { title: true, description: true, image: false } }), 90);
  });

  test('the bonus never lifts a page past 100', () => {
    assert.equal(score({ headings: { h1: 1 }, hasStructuredData: true, openGraph: fullOg,
                         hasTwitterCard: true, hasCanonical: true }), 100);
  });

  test('the issue is still reported when the bonus covers its cost', () => {
    const s = plain(P.calculateEnhancedSignals({
      metaTags: {}, domSize: 1, rawHtml: '', rawHtmlOk: false, rawHtmlIsHtml: true,
      semantic: { headings: { h1: 1 }, semanticTags: 4, imageAltRatio: 1, imageCount: 0,
                  hasLangAttr: false, openGraph: fullOg, hasCanonical: true },
    }, allowAll));
    assert.equal(s.score, 100);
    assert.equal(s.semantic.value, 'Missing <html lang> attribute');
  });
});

// #17: the detail panel's data. Rows are looked up by label.
describe('breakdown panel', () => {
  const base = {
    metaTags: { robots: 'index, follow', gptbot: 'noindex' },
    semantic: { headings: { h1: 1, h2: 4, h3: 2 }, semanticTags: 3, landmarks: ['main', 'nav', 'footer'],
                imageAltRatio: 0.75, imageCount: 4, hasStructuredData: true, hasLangAttr: true, lang: 'en',
                jsonLdTypes: ['WebSite', 'SoftwareApplication'], jsonLdInvalid: 0,
                openGraph: { title: true, description: true, image: false }, hasTwitterCard: false,
                hasCanonical: true, canonicalUrl: 'https://example.com/' },
    domSize: 30720, rawHtml: 'x'.repeat(20480), rawHtmlOk: true, rawHtmlIsHtml: true,
  };
  const build = (txt, overrides = {}) => {
    const pageData = { ...base, ...overrides, semantic: { ...base.semantic, ...(overrides.semantic || {}) } };
    const rules = P.parseRobotsTxt(txt, '/');
    return plain(P.buildBreakdown(pageData, rules, P.calculateEnhancedSignals(pageData, rules)));
  };
  const row = (sections, title, label) =>
    sections.find(s => s.title === title).rows.find(r => r.label === label)?.value;

  test('lists every blocked bot, and the exceptions to *', () => {
    const b = build('User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /');
    assert.match(row(b, 'robots.txt & Meta', 'AI bots blocked'), new RegExp(`^${ALL_BOTS.length - 1}: .*claudebot`));
    assert.equal(row(b, 'robots.txt & Meta', 'Allowed despite *'), 'gptbot');
  });

  test('a missing robots.txt says so, and has no exception row', () => {
    const b = build(null);
    assert.equal(row(b, 'robots.txt & Meta', 'robots.txt'), 'Not found');
    assert.equal(row(b, 'robots.txt & Meta', 'AI bots blocked'), 'None');
    assert.equal(row(b, 'robots.txt & Meta', 'Allowed despite *'), undefined);
  });

  test('shows every meta directive, not only the first', () => {
    assert.equal(row(build(''), 'robots.txt & Meta', 'Meta directives'), 'gptbot: noindex, robots: index, follow');
  });

  test('every issue is listed, including those the row does not show', () => {
    const b = build('', { semantic: { headings: { h1: 0 }, hasLangAttr: false, lang: '' } });
    assert.deepEqual(b.find(s => s.title === 'Content Structure').issues,
      ['Missing H1 heading', 'Missing <html lang> attribute']);
  });

  test('content structure rows', () => {
    const b = build('');
    const r = label => row(b, 'Content Structure', label);
    assert.equal(r('Headings'), 'H1 1 · H2 4 · H3 2');
    assert.equal(r('Landmarks'), 'main, nav, footer');
    assert.equal(r('Image alt text'), '3 of 4 (75%)');
    assert.equal(r('Language'), 'en');
    assert.equal(r('JSON-LD'), 'WebSite, SoftwareApplication');
    assert.equal(r('Invalid JSON-LD'), undefined);
    assert.equal(r('Open Graph'), 'Missing og:image');
    assert.equal(r('Twitter Card'), 'Missing');
    assert.equal(r('Canonical'), 'https://example.com/');
  });

  test('invalid JSON-LD and no images are reported plainly', () => {
    const b = build('', { semantic: { imageCount: 0, jsonLdTypes: [], jsonLdInvalid: 2 } });
    assert.equal(row(b, 'Content Structure', 'Image alt text'), 'No content images');
    assert.equal(row(b, 'Content Structure', 'JSON-LD'), 'Present');
    assert.equal(row(b, 'Content Structure', 'Invalid JSON-LD'), '2 blocks could not be parsed');
    const untyped = build('', { semantic: { jsonLdTypes: [], jsonLdInvalid: 0 } });
    assert.equal(row(untyped, 'Content Structure', 'JSON-LD'), 'Present, no @type');
    const none = build('', { semantic: { hasStructuredData: false, jsonLdTypes: [] } });
    assert.equal(row(none, 'Content Structure', 'JSON-LD'), 'None');
  });

  test('JS rendering shows sizes and the ratio, or why it cannot', () => {
    const b = build('');
    assert.equal(row(b, 'JS Rendering', 'Served HTML'), '20.0 KB');
    assert.equal(row(b, 'JS Rendering', 'Rendered DOM'), '30.0 KB');
    assert.equal(row(b, 'JS Rendering', 'Ratio'), '1.50×');
    const failed = build('', { rawHtmlOk: false });
    assert.equal(row(failed, 'JS Rendering', 'Served HTML'), 'Could not fetch comparable HTML');
    assert.equal(row(failed, 'JS Rendering', 'Ratio'), undefined);
  });
});

// #1 and #19: sitemap and llms.txt, reported in the panel and never scored.
describe('site files', () => {
  const page = siteFiles => ({
    metaTags: {}, domSize: 1, rawHtml: '', rawHtmlOk: false, rawHtmlIsHtml: true, siteFiles,
    semantic: { headings: { h1: 1 }, semanticTags: 4, imageAltRatio: 1, imageCount: 0,
                hasStructuredData: true, hasLangAttr: true },
  });
  const rules = P.parseRobotsTxt('User-agent: *\nAllow: /', '/');
  const rows = siteFiles => {
    const signals = P.calculateEnhancedSignals(page(siteFiles), rules);
    const section = plain(P.buildBreakdown(page(siteFiles), rules, signals)).find(s => s.title === 'Site files');
    return section && Object.fromEntries(section.rows.map(r => [r.label, r.value]));
  };
  const none = { found: false };

  test('a valid sitemap from robots.txt, and both llms files', () => {
    const r = rows({ sitemap: { status: 'valid', kind: 'urlset', entries: 3, declared: 1, url: 'https://a.test/s.xml' },
                     llmsTxt: { found: true, bytes: 2048 }, llmsFullTxt: { found: true, bytes: 10240 } });
    assert.equal(r['Sitemap'], 'Valid, 3 URLs, from robots.txt');
    assert.equal(r['Sitemap URL'], 'https://a.test/s.xml');
    assert.equal(r['llms.txt'], 'Found (2.0 KB)');
    assert.equal(r['llms-full.txt'], 'Found (10.0 KB)');
  });

  test('a sitemap index at the default path', () => {
    const r = rows({ sitemap: { status: 'valid', kind: 'sitemapindex', entries: 1, declared: 0, url: 'https://a.test/sitemap.xml' },
                     llmsTxt: none, llmsFullTxt: none });
    assert.equal(r['Sitemap'], 'Valid index of 1 sitemap, at /sitemap.xml');
    assert.equal(r['llms.txt'], 'Not found');
  });

  test('missing, HTML and declared-but-broken sitemaps say which', () => {
    assert.equal(rows({ sitemap: { status: 'missing', declared: 0, httpStatus: 404, url: 'https://a.test/sitemap.xml' } })['Sitemap'],
      'Not found (no Sitemap line in robots.txt, no /sitemap.xml)');
    assert.equal(rows({ sitemap: { status: 'missing', declared: 1, httpStatus: 410, url: 'https://a.test/s.xml' } })['Sitemap'],
      'Declared in robots.txt, but it returned 410');
    assert.equal(rows({ sitemap: { status: 'html', declared: 0, url: 'https://a.test/sitemap.xml' } })['Sitemap'],
      'Not found (/sitemap.xml returns an HTML page)');
    assert.equal(rows({ sitemap: { status: 'other-site', declared: 2, url: 'https://cdn.test/s.xml' } })['Sitemaps declared'],
      '2 (first one checked)');
  });

  test('neither file changes the score', () => {
    const score = siteFiles => P.calculateEnhancedSignals(page(siteFiles), rules).score;
    assert.equal(score({ sitemap: { status: 'missing', declared: 0 }, llmsTxt: none, llmsFullTxt: none }), 100);
    const withMissingH1 = siteFiles => P.calculateEnhancedSignals(
      { ...page(siteFiles), semantic: { ...page(siteFiles).semantic, headings: { h1: 0 }, hasStructuredData: false } }, rules).score;
    assert.equal(withMissingH1({ sitemap: { status: 'valid', kind: 'urlset', entries: 9, declared: 1 },
                                 llmsTxt: { found: true, bytes: 1 }, llmsFullTxt: { found: true, bytes: 1 } }), 90);
  });

  test('no section when the extractor sent no site files', () => {
    assert.equal(rows(undefined), undefined);
  });
});

// #21: content provenance, reported in the panel and never scored.
describe('content provenance', () => {
  const rules = P.parseRobotsTxt('User-agent: *\nAllow: /', '/');
  const page = (provenance, jsonLdSourceTypes = []) => ({
    metaTags: {}, domSize: 1, rawHtml: '', rawHtmlOk: false, rawHtmlIsHtml: true, provenance,
    semantic: { headings: { h1: 1 }, semanticTags: 4, imageAltRatio: 1, imageCount: 0,
                hasStructuredData: true, hasLangAttr: true, jsonLdSourceTypes },
  });
  const rows = (provenance, types) => {
    const p = page(provenance, types);
    const section = plain(P.buildBreakdown(p, rules, P.calculateEnhancedSignals(p, rules)))
      .find(s => s.title === 'Content provenance');
    return section && Object.fromEntries(section.rows.map(r => [r.label, r.value]));
  };
  const images = over => ({ checked: 0, unreadable: 0, notChecked: 0, otherSite: 0, sourceTypes: {}, ...over });

  test('nothing declared', () => {
    const r = rows({ generators: [], images: images({ checked: 3 }) });
    assert.equal(r['Generator'], 'Not set');
    assert.equal(r['Source type (JSON-LD)'], 'None declared');
    assert.equal(r['Source type (images)'], 'None declared in the 3 images checked');
    assert.equal(r['Images not checked'], undefined);
  });

  test('AI-generated source types are marked, others shown as they are', () => {
    const r = rows({ generators: ['WordPress 6.6'],
                     images: images({ checked: 4, sourceTypes: { trainedAlgorithmicMedia: 2, digitalCapture: 1 } }) },
                   ['TrainedAlgorithmicMediaDigitalSource']);
    assert.equal(r['Generator'], 'WordPress 6.6');
    assert.equal(r['Source type (JSON-LD)'], 'TrainedAlgorithmicMediaDigitalSource (AI-generated)');
    assert.equal(r['Source type (images)'], 'trainedAlgorithmicMedia (AI-generated): 2, digitalCapture: 1 (of 4 checked)');
  });

  test('says which images were not checked, and why', () => {
    const r = rows({ generators: [], images: images({ checked: 10, notChecked: 5, otherSite: 7, unreadable: 1 }) });
    assert.equal(r['Images not checked'], '5 more on this site, 7 on other sites, 1 unreadable');
    assert.equal(rows({ generators: [], images: images({ otherSite: 4 }) })['Source type (images)'],
      'No image from this site could be read');
    assert.equal(rows({ generators: [], images: images({}) })['Source type (images)'], 'No images on this page');
  });

  test('declaring AI-generated content does not change the score', () => {
    const score = prov => P.calculateEnhancedSignals(page(prov, ['TrainedAlgorithmicMediaDigitalSource']), rules).score;
    assert.equal(score({ generators: ['x'], images: images({ checked: 1, sourceTypes: { trainedAlgorithmicMedia: 1 } }) }), 100);
  });
});

// #79: the shared AI-training preference, draft-kelley-aipref-training-preference-signal-01.
describe('AI training preference (__usage_ai-training)', () => {
  const pref = (txt, path = '/') => parse(txt, path).trainingPreference;

  test("the draft's own example: against for the site, in favour for /press-kit/", () => {
    const txt = 'User-Agent: __usage_ai-training\nDisallow: /\nAllow: /press-kit/';
    assert.equal(pref(txt, '/'), 'against');
    assert.equal(pref(txt, '/blog/post'), 'against');
    assert.equal(pref(txt, '/press-kit/logo.png'), 'in-favour');
  });

  test('with no group for the token, no preference is stated, whatever * says', () => {
    assert.equal(pref('User-agent: *\nDisallow: /'), 'none');
    assert.equal(pref('User-agent: GPTBot\nDisallow: /'), 'none');
    assert.equal(pref(null), 'none');
  });

  test('the token is matched without regard to case, and only exactly', () => {
    assert.equal(pref('User-agent: __USAGE_AI-TRAINING\nDisallow: /'), 'against');
    assert.equal(pref('User-agent: usage_ai-training\nDisallow: /'), 'none');
  });

  test('it is not a crawler: never counted as a blocked bot', () => {
    const r = parse('User-agent: __usage_ai-training\nDisallow: /');
    assert.deepEqual(r.blockedBots, []);
    assert.equal(r.blockedAll, false);
  });

  test('it is independent of the crawler rules', () => {
    const r = parse('User-agent: *\nDisallow: /\n\nUser-agent: __usage_ai-training\nAllow: /');
    assert.equal(r.blockedAll, true, 'crawlers are still blocked by *');
    assert.equal(r.trainingPreference, 'in-favour');
  });

  test('it can share a group with a crawler name', () => {
    const r = parse('User-agent: GPTBot\nUser-agent: __usage_ai-training\nDisallow: /');
    assert.deepEqual(r.blockedBots, ['gptbot']);
    assert.equal(r.trainingPreference, 'against');
  });

  test('it changes neither the score nor the robots row, and the Details panel shows it', () => {
    const page = { metaTags: {}, domSize: 1, rawHtml: '', rawHtmlOk: false, rawHtmlIsHtml: true,
      semantic: { headings: { h1: 1 }, semanticTags: 4, imageAltRatio: 1, imageCount: 0,
                  hasStructuredData: true, hasLangAttr: true } };
    const rules = P.parseRobotsTxt('User-agent: __usage_ai-training\nDisallow: /', '/');
    const signals = plain(P.calculateEnhancedSignals(page, rules));
    assert.equal(signals.score, 100);
    assert.equal(signals.robots.value, 'Bots and AI crawlers allowed');
    const row = plain(P.buildBreakdown(page, rules, signals))[0].rows.find(r => r.label === 'AI training preference');
    assert.equal(row.value, 'Against, for this page (__usage_ai-training)');
    const none = P.parseRobotsTxt('User-agent: *\nAllow: /', '/');
    assert.equal(plain(P.buildBreakdown(page, none, P.calculateEnhancedSignals(page, none)))[0]
      .rows.find(r => r.label === 'AI training preference').value, 'Not stated');
  });
});
