/**
 * BotLens Popup Logic (v2)
 * Enhanced analysis with semantic scoring and JS-heavy detection.
 */

document.addEventListener('DOMContentLoaded', async () => {
  const refreshBtn = document.getElementById('refresh');
  refreshBtn.addEventListener('click', analyze);
  setUpFeedbackLink();
  analyze();
});

// "Send feedback" (#45). The extension collects no usage data, so this is how
// users tell us what is wrong. The subject carries the version. A popup cannot
// reliably follow a mailto: link itself, so the click opens it through a tab,
// which hands it to the user's mail app.
function setUpFeedbackLink() {
  const link = document.getElementById('feedback');
  const subject = `BotLens ${chrome.runtime.getManifest().version} feedback`;
  link.href = `mailto:support@iamjarl.com?subject=${encodeURIComponent(subject)}`;
  link.addEventListener('click', event => {
    event.preventDefault();
    chrome.tabs.create({ url: link.href });
  });
}

async function analyze() {
  resetUI();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab.url || tab.url.startsWith('chrome://')) {
      showError("Cannot analyze system pages.");
      return;
    }

    const url = new URL(tab.url);

    // 1. Inject extractor on demand. It runs in the page's own origin and
    //    fetches robots.txt + raw HTML same-origin, so no host permission is
    //    needed. executeScript awaits the async IIFE and returns its result.
    let pageData;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
      pageData = results && results[0] && results[0].result;
      if (!pageData) throw new Error("Empty result from page extractor.");
    } catch (e) {
      console.error("Injection error:", e);
      showError("Cannot analyze this page (restricted by browser).");
      return;
    }

    // 2. Parse robots rules (robotsTxt was fetched by the content script).
    const robotsRules = parseRobotsTxt(pageData.robotsTxt, url.pathname);

    // 3. Analyze Signals & Calculate Score
    const signals = calculateEnhancedSignals(pageData, robotsRules);

    // 4. Update UI
    updateEnhancedUI(signals);
    renderBreakdown(buildBreakdown(pageData, robotsRules, signals));

  } catch (error) {
    console.error("Analysis failed:", error);
    showError(`Analysis failed: ${error.message || "Unknown error"}`);
  }
}

function resetUI() {
  document.getElementById('score-text').textContent = '--';
  document.getElementById('score-path').setAttribute('stroke-dasharray', '0, 100');
  
  updateSignal('robots', 'fetching', 'Analyzing tags...');
  updateSignal('semantic', 'fetching', 'Checking structure...');
  updateSignal('js', 'fetching', 'Checking rendering...');
  const breakdown = document.getElementById('breakdown');
  breakdown.hidden = true;
  document.getElementById('breakdown-body').replaceChildren();
}

// Known AI / LLM crawler user-agents (lowercase). Keep in sync with calculateEnhancedSignals.
// Anthropic's current names are claudebot, claude-searchbot and claude-user (#78);
// claude-web and anthropic-ai are older names that many robots.txt files still use.
// OpenAI's oai-adsbot is left out on purpose: it only visits pages submitted as
// ChatGPT ads and is not used for training or search, so blocking it says nothing
// about whether AI can read a page, and counting it would cost points for that.
// Checked against each company's own crawler documentation on 2026-12-22 (#89).
// facebookbot and omgilibot are no longer documented (Meta lists meta-webindexer,
// Webz.io now uses webzio-extended for AI), but many robots.txt files still name
// them. bytespider, cohere-ai, diffbot, imagesiftbot and youbot have no current
// first-party page; they stay because sites block them by these names.
const AI_BOTS = [
  'gptbot', 'oai-searchbot', 'chatgpt-user',
  'claudebot', 'claude-searchbot', 'claude-user', 'claude-web', 'anthropic-ai',
  'google-extended', 'googleother', 'google-cloudvertexbot',
  'ccbot', 'perplexitybot', 'perplexity-user',
  'applebot-extended', 'bytespider',
  'meta-externalagent', 'meta-externalfetcher', 'meta-webindexer', 'facebookbot',
  'amazonbot', 'amzn-searchbot', 'cohere-ai', 'diffbot',
  'omgilibot', 'webzio-extended', 'imagesiftbot',
  'youbot', 'mistralai-user', 'mistralai-index', 'mistralai-training', 'duckassistbot'
];

// Policy token for the shared AI-training preference (#79). Not a crawler name.
const TRAINING_POLICY_TOKEN = '__usage_ai-training';

function parseRobotsTxt(content, currentPath) {
  if (!content) return { exists: false, blockedBots: [], blockedAll: false, allowedBots: [], trainingPreference: 'none' };

  const lines = content.split('\n');
  // Each group: { agents: [], rules: [{ type: 'allow'|'disallow', path }] }
  const groups = [];
  let current = null;
  let lastWasAgent = false;

  for (let raw of lines) {
    const hashIdx = raw.indexOf('#');
    const line = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
    if (!line) continue;

    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim(); // preserve path case

    if (field === 'user-agent') {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === 'disallow' || field === 'allow') && current) {
      current.rules.push({ type: field, path: value });
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }

  // RFC 9309 §2.2.1: an agent obeys every group that names it, combined. An
  // agent that no group names obeys the `*` groups instead.
  function rulesFor(agent) {
    const own = groups.filter(g => g.agents.includes(agent));
    const applicable = own.length ? own : groups.filter(g => g.agents.includes('*'));
    return applicable.flatMap(g => g.rules);
  }

  // Whether a set of rules disallows currentPath.
  // Robots spec: longest matching path wins; Allow overrides Disallow at equal length.
  function disallows(rules) {
    let best = null; // { type, length }
    for (const rule of rules) {
      if (!rule.path) continue; // Empty disallow = allow all
      if (!pathMatches(currentPath, rule.path)) continue;
      const len = rule.path.length;
      if (!best || len > best.length || (len === best.length && rule.type === 'allow')) {
        best = { type: rule.type, length: len };
      }
    }
    return best ? best.type === 'disallow' : false;
  }

  const isBlockedFor = agent => disallows(rulesFor(agent));

  // The shared AI-training preference (#79, draft-kelley-aipref-training-
  // preference-signal): a group for the policy token __usage_ai-training states
  // a preference about AI training for the path, Disallow against and Allow in
  // favour. Unlike a crawler it never falls back to `*`: with no group for the
  // token, no preference has been expressed. It is not a crawler, so it is
  // reported and never counted among blocked bots.
  const trainingGroups = groups.filter(g => g.agents.includes(TRAINING_POLICY_TOKEN));
  const trainingPreference = !trainingGroups.length ? 'none'
    : disallows(trainingGroups.flatMap(g => g.rules)) ? 'against' : 'in-favour';

  const blockedBots = AI_BOTS.filter(isBlockedFor);
  // `*` blocking is not enough for "all": a bot with its own Allow group is exempt.
  const starBlocked = isBlockedFor('*');
  const allowedBots = starBlocked ? AI_BOTS.filter(b => !blockedBots.includes(b)) : [];
  const blockedAll = starBlocked && allowedBots.length === 0;

  return { exists: true, blockedBots, blockedAll, allowedBots, trainingPreference, groups };
}

function pathMatches(currentPath, pattern) {
  // Supports * wildcard and $ end-of-string anchor per robots.txt extensions.
  if (pattern === '/') return true;
  if (!pattern.includes('*') && !pattern.endsWith('$')) {
    return currentPath.startsWith(pattern);
  }
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const re = new RegExp('^' + escaped + (anchored ? '$' : ''));
  return re.test(currentPath);
}

function calculateEnhancedSignals(pageData, robotsRules) {
  let score = 100;
  const meta = pageData.metaTags || {};
  const semantic = pageData.semantic || {};
  const issues = { robots: [], semantic: [], js: [] };

  const signals = {
    robots: { status: 'ok', value: 'Bots and AI crawlers allowed' },
    semantic: { status: 'ok', value: 'Good semantic structure' },
    js: { status: 'ok', value: 'Content is SEO-friendly' },
    score: 0
  };

  // 1. Robots.txt & Meta (Weight: 50)
  let techPenalty = 0;

  // robots.txt: weight by how many AI bots are blocked
  if (robotsRules.blockedAll) {
    techPenalty += 25;
    issues.robots.push('All crawlers blocked (User-agent: *)');
  } else if (robotsRules.blockedBots && robotsRules.blockedBots.length > 0) {
    const n = robotsRules.blockedBots.length;
    techPenalty += Math.min(25, 5 + n * 3);
    const allowed = robotsRules.allowedBots || [];
    if (allowed.length > 0) {
      // `*` blocks, so the exceptions are the useful part to show.
      const sample = allowed.slice(0, 3).join(', ');
      issues.robots.push(`${n} AI bot${n > 1 ? 's' : ''} blocked, ${allowed.length} allowed (${sample}${allowed.length > 3 ? '…' : ''})`);
    } else {
      const sample = robotsRules.blockedBots.slice(0, 3).join(', ');
      issues.robots.push(`${n} AI bot${n > 1 ? 's' : ''} blocked (${sample}${n > 3 ? '…' : ''})`);
    }
  }

  // Meta robots: noindex is fatal, nofollow & noai are partial penalties
  const metaRobots = meta['robots'] || '';
  if (metaRobots.includes('noindex') || metaRobots.includes('none')) {
    techPenalty += 50;
    issues.robots.push('Meta noindex prevents indexing');
  }
  if (metaRobots.includes('nofollow')) {
    techPenalty += 5;
    issues.robots.push('Meta nofollow set');
  }
  if (meta['noai'] || meta['noimageai'] || metaRobots.includes('noai')) {
    techPenalty += 15;
    issues.robots.push('AI training opt-out signaled');
  }
  // Bot-specific meta (e.g. <meta name="gptbot" content="noindex">)
  for (const key of Object.keys(meta)) {
    if (key === 'robots') continue;
    if (key.endsWith('bot') && (meta[key].includes('noindex') || meta[key].includes('none'))) {
      techPenalty += 10;
      issues.robots.push(`${key} blocked via meta`);
      break;
    }
  }

  if (issues.robots.length > 0) {
    const level = techPenalty >= 40 ? 'error' : 'warn';
    signals.robots = { status: level, value: issues.robots[0] };
  }
  score -= Math.min(50, techPenalty);

  // 2. Semantic Analysis (Weight: 30)
  let semanticPenalty = 0;
  if (semantic.headings && semantic.headings.h1 === 0) {
    semanticPenalty += 10;
    issues.semantic.push('Missing H1 heading');
  } else if (semantic.headings && semantic.headings.h1 > 1) {
    semanticPenalty += 5;
    issues.semantic.push('Multiple H1 headings');
  }
  if ((semantic.semanticTags || 0) < 2) {
    semanticPenalty += 10;
    issues.semantic.push('Few HTML5 semantic tags');
  }
  if (semantic.imageCount > 0 && semantic.imageAltRatio < 0.5) {
    semanticPenalty += 10;
    issues.semantic.push(`Only ${Math.round(semantic.imageAltRatio * 100)}% of images have alt text`);
  }
  if (!semantic.hasLangAttr) {
    semanticPenalty += 3;
    issues.semantic.push('Missing <html lang> attribute');
  }
  // Reward structured data and link metadata. They offset other penalties in
  // this category but never add past 100 (the penalty is floored at 0 below).
  if (semantic.hasStructuredData) {
    semanticPenalty -= 5;
  }
  const og = semantic.openGraph || {};
  if (og.title && og.description && og.image) semanticPenalty -= 2;
  if (semantic.hasTwitterCard) semanticPenalty -= 2;
  if (semantic.hasCanonical) semanticPenalty -= 2;
  if (issues.semantic.length > 0) {
    signals.semantic = { status: 'warn', value: issues.semantic[0] };
  } else if (semantic.hasStructuredData) {
    signals.semantic = { status: 'ok', value: 'Structured data present' };
  }
  score -= Math.max(0, semanticPenalty);

  // 3. JS-Heavy Detection (Weight: 20)
  // The content script re-fetches the page same-origin, so this compares the
  // exact HTML the browser rendered from against the rendered DOM.
  const renderedSize = pageData.domSize || 0;
  const initialSize = (pageData.rawHtml || '').length;

  if (!pageData.rawHtmlOk || !pageData.rawHtmlIsHtml || initialSize === 0) {
    // Could not fetch comparable HTML (non-HTML response, redirect, or error).
    // Don't penalize — we simply can't verify server-side rendering.
    signals.js = { status: 'warn', value: 'Could not verify SSR payload' };
  } else {
    const jsRatio = renderedSize / initialSize;
    const absoluteGap = renderedSize - initialSize;
    // Require BOTH a high ratio AND a large absolute gap, so small pages
    // (where minor DOM normalization inflates the ratio) never trip the check.
    const shellLikely = initialSize < 5000 && renderedSize > 20000;
    const heavyJs = jsRatio > 5 && absoluteGap > 20000;
    const moderateJs = jsRatio > 2 && absoluteGap > 10000;

    if (shellLikely || heavyJs) {
      score -= 20;
      signals.js = { status: 'error', value: 'Heavy JS rendering (bots may miss content)' };
    } else if (moderateJs) {
      score -= 10;
      signals.js = { status: 'warn', value: 'Significant client-side rendering' };
    }
  }

  signals.score = Math.max(0, Math.min(100, Math.round(score)));
  signals.issues = issues;
  return signals;
}

// The detail panel (#17): everything the score was built from, per category.
// Returns plain data so it can be tested without a DOM; renderBreakdown draws it.
function buildBreakdown(pageData, robotsRules, signals) {
  const meta = pageData.metaTags || {};
  const semantic = pageData.semantic || {};
  const issues = signals.issues || { robots: [], semantic: [], js: [] };
  const list = (items, empty = 'None') => (items && items.length ? items.join(', ') : empty);
  const kb = n => `${(n / 1024).toFixed(1)} KB`;

  const robotsRows = [
    { label: 'robots.txt', value: robotsRules.exists ? 'Found' : 'Not found' },
    { label: 'AI bots blocked', value: robotsRules.blockedBots.length
      ? `${robotsRules.blockedBots.length}: ${robotsRules.blockedBots.join(', ')}` : 'None' },
  ];
  if (robotsRules.allowedBots && robotsRules.allowedBots.length) {
    robotsRows.push({ label: 'Allowed despite *', value: robotsRules.allowedBots.join(', ') });
  }
  const directives = Object.keys(meta).sort().map(k => `${k}: ${meta[k]}`);
  const training = {
    against: 'Against, for this page (__usage_ai-training)',
    'in-favour': 'In favour, for this page (__usage_ai-training)',
  }[robotsRules.trainingPreference];
  robotsRows.push({ label: 'AI training preference', value: training || 'Not stated' });
  robotsRows.push({ label: 'Meta directives', value: list(directives) });

  const h = semantic.headings || {};
  const og = semantic.openGraph || {};
  const ogMissing = ['title', 'description', 'image'].filter(k => !og[k]).map(k => `og:${k}`);
  const imageCount = semantic.imageCount || 0;
  const withAlt = Math.round((semantic.imageAltRatio ?? 1) * imageCount);
  const structured = semantic.jsonLdTypes && semantic.jsonLdTypes.length
    ? semantic.jsonLdTypes.join(', ')
    : !semantic.hasStructuredData ? 'None'
      // Types are unknown when blocks do not parse; the next row says so.
      : semantic.jsonLdInvalid ? 'Present' : 'Present, no @type';
  const semanticRows = [
    { label: 'Headings', value: `H1 ${h.h1 || 0} · H2 ${h.h2 || 0} · H3 ${h.h3 || 0}` },
    { label: 'Landmarks', value: list(semantic.landmarks) },
    { label: 'Image alt text', value: imageCount
      ? `${withAlt} of ${imageCount} (${Math.round((semantic.imageAltRatio ?? 1) * 100)}%)`
      : 'No content images' },
    { label: 'Language', value: semantic.lang || 'Not set' },
    { label: 'JSON-LD', value: structured },
  ];
  if (semantic.jsonLdInvalid) {
    const n = semantic.jsonLdInvalid;
    semanticRows.push({ label: 'Invalid JSON-LD', value: `${n} block${n > 1 ? 's' : ''} could not be parsed` });
  }
  semanticRows.push(
    { label: 'Open Graph', value: ogMissing.length ? `Missing ${ogMissing.join(', ')}` : 'Complete' },
    { label: 'Twitter Card', value: semantic.hasTwitterCard ? 'Present' : 'Missing' },
    { label: 'Canonical', value: semantic.hasCanonical ? (semantic.canonicalUrl || 'Present') : 'Missing' },
  );

  const served = (pageData.rawHtml || '').length;
  const rendered = pageData.domSize || 0;
  const jsRows = pageData.rawHtmlOk && pageData.rawHtmlIsHtml && served > 0
    ? [
      { label: 'Served HTML', value: kb(served) },
      { label: 'Rendered DOM', value: kb(rendered) },
      { label: 'Ratio', value: `${(rendered / served).toFixed(2)}×` },
    ]
    : [{ label: 'Served HTML', value: 'Could not fetch comparable HTML' },
       { label: 'Rendered DOM', value: kb(rendered) }];

  const sections = [
    { title: 'robots.txt & Meta', issues: issues.robots, rows: robotsRows },
    { title: 'Content Structure', issues: issues.semantic, rows: semanticRows },
    { title: 'JS Rendering', issues: issues.js, rows: jsRows },
  ];
  if (pageData.siteFiles) sections.push({ title: 'Site files', issues: [], rows: siteFileRows(pageData.siteFiles, kb) });
  if (pageData.provenance) {
    sections.push({ title: 'Content provenance', issues: [],
                    rows: provenanceRows(pageData.provenance, semantic.jsonLdSourceTypes || []) });
  }
  return sections;
}

// IPTC digital source types that mean generative AI made the media, as IPTC
// terms and as their schema.org enumeration names.
const AI_SOURCE_TYPES = new Set([
  'trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia',
  'TrainedAlgorithmicMediaDigitalSource', 'CompositeWithTrainedAlgorithmicMediaDigitalSource',
]);
const describeSourceType = term => (AI_SOURCE_TYPES.has(term) ? `${term} (AI-generated)` : term);

// #21. How the page and its images say they were made. Reported, not scored:
// Google asks for this context but does not reward or penalize it.
function provenanceRows(provenance, jsonLdSourceTypes) {
  const images = provenance.images || {};
  const counted = Object.entries(images.sourceTypes || {})
    .map(([term, n]) => `${describeSourceType(term)}: ${n}`);
  let imageValue;
  if (!images.checked && !images.unreadable && !images.otherSite) {
    imageValue = 'No images on this page';
  } else if (!images.checked) {
    imageValue = 'No image from this site could be read';
  } else {
    const n = images.checked;
    imageValue = counted.length
      ? `${counted.join(', ')} (of ${n} checked)`
      : `None declared in the ${n} image${n === 1 ? '' : 's'} checked`;
  }
  const skipped = [];
  if (images.notChecked) skipped.push(`${images.notChecked} more on this site`);
  if (images.otherSite) skipped.push(`${images.otherSite} on other sites`);
  if (images.checked && images.unreadable) skipped.push(`${images.unreadable} unreadable`);

  const rows = [
    { label: 'Generator', value: (provenance.generators || []).join(', ') || 'Not set' },
    { label: 'Source type (JSON-LD)', value: jsonLdSourceTypes.length
      ? jsonLdSourceTypes.map(describeSourceType).join(', ') : 'None declared' },
    { label: 'Source type (images)', value: imageValue },
  ];
  if (skipped.length) rows.push({ label: 'Images not checked', value: skipped.join(', ') });
  return rows;
}

// Sitemap (#1) and llms.txt (#19). Reported for information, not scored: the
// score is about the current page, and these describe the site.
function siteFileRows(files, kb) {
  const sm = files.sitemap || {};
  const where = sm.declared ? 'from robots.txt' : 'at /sitemap.xml';
  const sitemapValue = {
    valid: sm.kind === 'sitemapindex'
      ? `Valid index of ${sm.entries} sitemap${sm.entries === 1 ? '' : 's'}, ${where}`
      : `Valid, ${sm.entries} URL${sm.entries === 1 ? '' : 's'}, ${where}`,
    missing: sm.declared
      ? `Declared in robots.txt, but it returned ${sm.httpStatus}`
      : 'Not found (no Sitemap line in robots.txt, no /sitemap.xml)',
    html: `Not found (${sm.declared ? 'the declared URL' : '/sitemap.xml'} returns an HTML page)`,
    invalid: 'Found, but not a valid sitemap',
    'other-site': 'Declared on another site, not checked',
    compressed: 'Compressed (.gz), not checked',
    'bad-url': 'The Sitemap line in robots.txt is not a valid URL',
    error: 'Could not be fetched',
  }[sm.status] || 'Not checked';
  const rows = [{ label: 'Sitemap', value: sitemapValue }];
  if (sm.url && (sm.declared || sm.status === 'valid' || sm.status === 'invalid')) {
    rows.push({ label: 'Sitemap URL', value: sm.url });
  }
  if (sm.declared > 1) rows.push({ label: 'Sitemaps declared', value: `${sm.declared} (first one checked)` });
  const textFile = f => (f && f.found ? `Found (${kb(f.bytes)})` : 'Not found');
  rows.push(
    { label: 'llms.txt', value: textFile(files.llmsTxt) },
    { label: 'llms-full.txt', value: textFile(files.llmsFullTxt) },
  );
  return rows;
}

// Built with textContent only: values such as meta content and the canonical
// URL come from the page and must never be parsed as HTML.
function renderBreakdown(sections) {
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const body = document.getElementById('breakdown-body');
  body.replaceChildren();
  for (const section of sections) {
    body.append(make('div', 'breakdown-heading', section.title));
    if (section.issues && section.issues.length) {
      const ul = make('ul', 'breakdown-issues');
      section.issues.forEach(issue => ul.append(make('li', '', issue)));
      body.append(ul);
    }
    const dl = make('dl', 'breakdown-list');
    for (const row of section.rows) dl.append(make('dt', '', row.label), make('dd', '', row.value));
    body.append(dl);
  }
  document.getElementById('breakdown').hidden = false;
}

function updateEnhancedUI(signals) {
  const scoreText = document.getElementById('score-text');
  const scorePath = document.getElementById('score-path');
  const verdictTitle = document.querySelector('.verdict-title');
  const verdictDesc = document.querySelector('.verdict-desc');

  // Update Score Circle
  scoreText.textContent = signals.score;
  scorePath.setAttribute('stroke-dasharray', `${signals.score}, 100`);
  
  let level = 'ok';
  if (signals.score < 50) level = 'error';
  else if (signals.score < 80) level = 'warn';
  
  scorePath.className.baseVal = `circle score-${level}`;

  // Update Verdict
  if (signals.score >= 80) {
    verdictTitle.textContent = "AI Friendly";
    verdictDesc.textContent = "Highly accessible for AI systems.";
  } else if (signals.score >= 50) {
    verdictTitle.textContent = "Partially Restricted";
    verdictDesc.textContent = "Some technical hurdles detected.";
  } else {
    verdictTitle.textContent = "Blocked / Poor";
    verdictDesc.textContent = "Significant barriers for AI bots.";
  }

  updateSignal('robots', signals.robots.status, signals.robots.value);
  updateSignal('semantic', signals.semantic.status, signals.semantic.value);
  updateSignal('js', signals.js.status, signals.js.value);
}

function updateSignal(id, status, value) {
  const statusEl = document.getElementById(`${id}-status`);
  const valueEl = document.getElementById(`${id}-value`);
  if (!statusEl || !valueEl) return;
  
  statusEl.className = 'signal-status-dot';
  if (status === 'ok') statusEl.classList.add('status-ok');
  else if (status === 'warn') statusEl.classList.add('status-warn');
  else if (status === 'error') statusEl.classList.add('status-error');
  
  valueEl.textContent = value;
}

function showError(message) {
  document.getElementById('breakdown').hidden = true;
  document.querySelector('.verdict-title').textContent = "Error";
  document.querySelector('.verdict-desc').textContent = message;
  document.getElementById('score-text').textContent = '!!';
}
