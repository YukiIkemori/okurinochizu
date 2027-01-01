import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'cheerio';
import { listFiles, fingerprintDist } from './lib/build-fingerprint.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
process.chdir(ROOT);
const origin = 'https://okurinochizu.jp';
const problems = [];
const warnings = [];
const fail = (page, message) => problems.push({ page, message });
const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const validDate = date => datePattern.test(date || '') && !Number.isNaN(Date.parse(date)) && date <= today;
const hasCredentialParameter = url => [...url.searchParams.keys()].some(key => /(?:token|secret|password|api[_-]?key|credential)/i.test(key));
const content = JSON.parse(await readFile('src/data/content.json', 'utf8'));
const operator = JSON.parse(await readFile('src/data/operator.json', 'utf8'));
const sources = JSON.parse(await readFile('src/data/sources.json', 'utf8'));
const registry = Array.isArray(sources) ? sources : sources.sources;
if (!Array.isArray(registry)) throw new Error('src/data/sources.json must contain a source array.');
const bySource = new Map(registry.map(s => [s.id, s]));
const articleBySlug = new Map(content.articles.map(a => [a.slug, a]));
const regionBySlug = new Map(content.regions.map(r => [r.slug, r]));
// Facility pages (/facilities/<slug>/) are checked like region pages. They record no referral of their
// own: the end block uses the referral of the region where the facility stands (README).
if (!Array.isArray(content.facilities)) throw new Error('src/data/content.json must contain a facilities array.');
const facilityBySlug = new Map(content.facilities.map(f => [f.slug, f]));
const isFacility = item => content.facilities.includes(item);
const referralOf = item => isFacility(item) ? regionBySlug.get(item.region)?.referral : item.referral;
const facilitiesOfRegion = slug => content.facilities.filter(f => f.regions.includes(slug));
const categorySlugs = ['urgent', 'funeral', 'cost', 'cemetery', 'planning', 'procedures'];
const expectedIndexable = new Set([
  '/', '/guides/', '/regions/', '/facilities/', '/about/', '/operator/', '/privacy/',
  ...content.articles.map(a => `/guides/${a.slug}/`),
  ...content.regions.map(r => `/regions/${r.slug}/`),
  ...content.facilities.map(f => `/facilities/${f.slug}/`),
]);
const expectedPages = new Set([...expectedIndexable, '/search/', '/404.html']);
const sourceURLs = new Set(registry.map(s => new URL(s.url).origin + new URL(s.url).pathname));
const privacyURLs = new Set([
  'https://policies.google.com/technologies/partner-sites',
  'https://tools.google.com/dlpage/gaoptout',
]);
// The operator page (/operator/) is the one page that names the company, its representative's
// researcher profile and the relationship with the referred funeral company.
const operatorRoute = '/operator/';
const operatorPageURLs = new Set([operator.url, operator.representative.profileUrl]);
const providerHosts = new Set(['so-gi.com', 'www.so-gi.com']);
const prohibitedHosts = ['mitsuwa-sougi.co.jp', 'soogi.jp', 'ansinsougi.jp', 'e-ohaka.com', 'lifedot.jp', 'e-sogi.com', 'osohshiki.jp'];
// Article and region pages may show exactly one collapsed <details class="source-note"> after the
// end-of-page note: the item's recorded sources and their recorded check dates, leaving out the
// referred company's own pages (reached only through the measured referral) and competing
// introduction sites, which are never linked. Mirrors publicSources() in src/data/site.ts.
const isCompetingHost = hostname => prohibitedHosts.some(host => hostname === host || hostname.endsWith('.' + host));
const publicSourcesOf = item => (item.sources || []).map(id => bySource.get(id)).filter(source => {
  const hostname = source && new URL(source.url).hostname;
  return source && !providerHosts.has(hostname) && !isCompetingHost(hostname);
});
const providerName = /つばさ|公益社/;
// The consultation elements (README「相談先の表示」). No phone element exists for the provider.
// What each destination shows, recorded once: the end block's link text and its one line of description,
// and (with the company name in brackets) the top row of urgent guides.
const shownAt = JSON.parse(await readFile('src/data/referral-destinations.json', 'utf8'));
for (const [href, shown] of Object.entries(shownAt)) if (!/^[^。、]{5,20}を見る$/.test(shown.action) || !/^[^。]{5,39}。$/.test(shown.note) || providerName.test(shown.action + shown.note) || /無料|最安|割引|\d円|今すぐ/.test(shown.action + shown.note)) fail(href, 'A destination needs a plain link text ending in 「を見る」 and one plain sentence, without the provider name, prices or sales copy.');
const destinationOf = referral => shownAt[referral.href] ?? { action: '', note: '' };
// A region page may name its destination in the top row instead (referral.topLabel). The wording is
// fixed, and a label that names the municipality needs a destination under that municipality's own
// path on so-gi.com; a label that names a hall needs a hall page. Whether the halls are inside the
// municipality (「◯◯の式場」) or only nearby (「◯◯周辺の式場」) is checked by hand against the page
// and recorded in the README.
const prefectureDirectories = { 長野県: 'nagano', 群馬県: 'gunma' };
const topLabelProblem = region => {
  const label = region.referral.topLabel;
  if (label === undefined) return null;
  const destination = new URL(region.referral.href).pathname.replace(/\/$/, '');
  const ownPath = `/${prefectureDirectories[region.prefecture]}/${region.slug}`;
  if ([`${region.name}の式場と費用を見る（つばさ公益社）`, `${region.name}周辺の式場と費用を見る（つばさ公益社）`].includes(label)) return destination === ownPath || destination.startsWith(ownPath + '/') ? null : `「${label}」 names the municipality, but the destination is not its own page: ${destination}`;
  if (/^つばさホール[^\s（）]{1,10}の案内を見る（つばさ公益社）$/.test(label)) return /\/hall-[a-z0-9-]+$/.test(destination) ? null : `「${label}」 names a hall, but the destination is not a hall page: ${destination}`;
  return `Top-row label is not one of the allowed wordings: 「${label}」`;
};
// The one-sentence in-article note. Guides: after the section named by inlineReferralAfter. Regions:
// only these four, after the section on the venue for a family funeral (owner decision 2026-11-20:
// the municipality has both that section and one of the provider's halls).
const regionInlineNotes = { saku: 'family-funeral', ueda: 'family-funeral', tomi: 'family-funeral', tomioka: 'family-funeral' };
// Every facility page carries the same note after its section on booking.
const facilityNoteAfter = 'booking';
const homeReferral = { href: 'https://so-gi.com/hall', label: '葬儀の相談は、つばさ公益社へ' };
const japaneseDate = date => { const [year, month, day] = date.split('-').map(Number); return `${year}年${month}月${day}日`; };
let contextualLinks = 0;
let sourceNotePages = 0;
let publicServiceLinks = 0;
let providerLinkCount = 0;
let officePhoneLinks = 0;
let keyPointPages = 0;
let quickFactPages = 0;
let facilityPages = 0;

for (const [kind, rows] of [['articles', content.articles], ['regions', content.regions], ['facilities', content.facilities], ['sources', registry]]) {
  const keys = rows.map(row => kind === 'sources' ? row.id : row.slug);
  if (new Set(keys).size !== keys.length) fail(kind, 'Duplicate IDs or slugs.');
}
for (const source of registry) {
  if (!source.id || !source.title || !validDate(source.checkedAt)) fail(source.id, 'Source needs a title and a real, non-future check date.');
  const url = new URL(source.url);
  if (url.protocol !== 'https:') fail(source.id, 'Source URL must use HTTPS.');
  if (url.username || url.password || hasCredentialParameter(url)) fail(source.id, 'A source URL contains credential-like information.');
}
for (const item of [...content.articles, ...content.regions, ...content.facilities]) {
  if (!item.sections?.length || !item.sources?.length) fail(item.slug, 'Editorial content must have sections and primary sources.');
  if (isFacility(item)) {
    // A facility stands in one region (whose referral its end block uses) and is used by the listed regions.
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.slug || '') || !regionBySlug.has(item.region) || !Array.isArray(item.regions) || !item.regions.length || new Set(item.regions).size !== item.regions.length) { fail(item.slug, 'A facility needs a slug, the region where it stands and the regions that use it.'); continue; }
    if (item.referral !== undefined || item.inlineReferralAfter !== undefined || item.faq !== undefined || item.category !== undefined) fail(item.slug, 'A facility page records no referral, in-article note, FAQ or category: its end block is the referral of the region where it stands.');
    for (const key of ['name', 'postalCode', 'prefecture', 'locality', 'street', 'phone', 'pageTitle', 'heading', 'description', 'summary', 'lead']) if (typeof item[key] !== 'string' || !item[key].trim()) fail(item.slug, `Facility field is missing: ${key}`);
    if (!validDate(item.publishedAt)) fail(item.slug, 'A facility needs a publication date.');
    if (!item.keyPoints?.length || !item.quickFacts?.length) fail(item.slug, 'A facility page needs keyPoints and quickFacts.');
    if (!String(item.pageTitle).startsWith(item.name) || !String(item.heading).includes(item.name)) fail(item.slug, "The facility's title and heading must name the facility, with the name leading the title.");
    if (providerName.test([item.name, item.pageTitle, item.heading, item.description, item.summary, item.lead].join(' '))) fail(item.slug, 'Provider name is woven into the facility metadata.');
  }
  if (!validDate(item.updatedAt) || (item.publishedAt && (!validDate(item.publishedAt) || item.publishedAt > item.updatedAt))) fail(item.slug, 'Publication/update dates are invalid.');
  if (item.category && !categorySlugs.includes(item.category)) fail(item.slug, 'Unknown category.');
  for (const source of item.sources || []) if (!bySource.has(source)) fail(item.slug, `Unknown source ID: ${source}`);
  for (const slug of item.related || []) if (!articleBySlug.has(slug)) fail(item.slug, `Unknown related article: ${slug}`);
  for (const slug of item.regions || []) if (!regionBySlug.has(slug)) fail(item.slug, `Unknown region: ${slug}`);
  const sectionIds = item.sections.flatMap(s => [s.id, ...(s.aliases || [])]);
  if (new Set(sectionIds).size !== sectionIds.length) fail(item.slug, 'Duplicate section IDs.');
  const destinations = [];
  for (const section of item.sections) {
    if (section.ordered && !section.bullets?.length) fail(item.slug, `Ordered list has no steps: ${section.id}`);
    if (section.table?.rows.some(row => row.length !== section.table.headers.length)) fail(item.slug, `Table cells do not match headers: ${section.id}`);
    const links = [
      ...(section.paragraphLinks || []).map(link => ({ ...link, textContent: section.paragraphs[link.paragraph], positionValid: Number.isInteger(link.paragraph) && link.paragraph >= 0 })),
      ...(section.table?.links || []).map(link => ({ ...link, textContent: section.table.rows[link.row]?.[link.column], positionValid: Number.isInteger(link.row) && link.row >= 0 && Number.isInteger(link.column) && link.column >= 0 })),
    ];
    for (const link of links) {
      if (!link.positionValid || !link.text || typeof link.textContent !== 'string' || link.textContent.split(link.text).length !== 2) fail(item.slug, `Inline link must match one phrase in its target: ${section.id}`);
      let url;
      try { url = new URL(link.href, origin); } catch { fail(item.slug, `Invalid inline URL: ${section.id}`); continue; }
      if (url.origin === origin) {
        const target = url.pathname.match(/^\/guides\/([^/]+)\/$/)?.[1];
        // A facility page may also link, from its body, to the region pages of the municipalities that use it.
        const usingRegion = isFacility(item) && item.regions.includes(url.pathname.match(/^\/regions\/([^/]+)\/$/)?.[1]);
        // A guide may link, from its body, to a recorded facility page (README「斎場・火葬場のページ」). Region pages may not.
        const guideToFacility = content.articles.includes(item) && facilityBySlug.has(url.pathname.match(/^\/facilities\/([^/]+)\/$/)?.[1]);
        if (usingRegion || guideToFacility ? url.search || url.hash : !target || !articleBySlug.has(target) || target === item.slug || url.search) fail(item.slug, `Contextual link must lead directly to another guide${isFacility(item) ? ' or to a region that uses the facility' : content.articles.includes(item) ? ' or to a facility page' : ''}: ${link.href}`);
        destinations.push(url.pathname);
        contextualLinks++;
      } else {
        if (url.protocol !== 'https:' || !item.sources.some(id => bySource.get(id)?.url === link.href) || providerHosts.has(url.hostname)) fail(item.slug, `Inline public-service link must be one of the item's primary sources: ${link.href}`);
        publicServiceLinks++;
      }
    }
  }
  if (new Set(destinations).size !== destinations.length) fail(item.slug, 'Do not repeat the same contextual guide destination in the body.');
  if (item.referral && item.referral.label !== (item.category === 'cemetery' ? 'お墓・供養の相談は、つばさ公益社へ' : homeReferral.label)) fail(item.slug, 'The consultation heading is fixed: cemetery guides name graves and memorials, every other page names funerals.');
  if (!providerHosts.has(new URL(referralOf(item).href).hostname)) fail(item.slug, 'Referral destination is not Tsubasa.');
  const isRegion = content.regions.includes(item);
  if (!shownAt[referralOf(item).href]) fail(item.slug, `Record what the destination shows in src/data/referral-destinations.json: ${referralOf(item).href}`);
  if (isRegion && item.referral.topLabel !== `${destinationOf(item.referral).action}（つばさ公益社）`) fail(item.slug, 'The top row and the end block of a region page must name the destination in the same words.');
  if (isFacility(item) && !item.sections.some(section => section.id === facilityNoteAfter)) fail(item.slug, 'A facility page needs a booking section, which the in-article note follows.');
  if (item.inlineReferralAfter !== undefined && !item.sections.some(section => section.id === item.inlineReferralAfter)) fail(item.slug, `inlineReferralAfter must name one of the page's sections: ${item.inlineReferralAfter}`);
  if (isRegion) {
    if ((item.inlineReferralAfter ?? null) !== (regionInlineNotes[item.slug] ?? null)) fail(item.slug, 'On region pages the in-article note is limited to saku, ueda, tomi and tomioka, after their family-funeral venue section.');
    const problem = topLabelProblem(item);
    if (problem) fail(item.slug, problem);
  } else if (!isFacility(item) && item.referral.topLabel !== undefined) fail(item.slug, 'referral.topLabel belongs to region pages only; urgent guides keep the generic top row.');
  // A guide written for one municipality (`regions` holds exactly one slug, e.g. 「上田市の葬祭費」) ends with
  // that region page's consultation block: the same destination and heading. It has no top row (so it is
  // never an urgent guide) and no in-article note (README「市町村ごとの手続きの記事」).
  const cityGuideRegion = !isRegion && !isFacility(item) && item.regions?.length === 1 ? regionBySlug.get(item.regions[0]) : null;
  if (cityGuideRegion && (new URL(item.referral.href).href !== new URL(cityGuideRegion.referral.href).href || item.referral.label !== cityGuideRegion.referral.label || item.inlineReferralAfter !== undefined || item.category === 'urgent')) fail(item.slug, `A guide for one municipality ends with the consultation block of its region page (${cityGuideRegion.slug}: ${cityGuideRegion.referral.href}), without a top row or an in-article note.`);
  // 「まず知っておきたいこと」 and 「早見表」 only restate the page: no provider name, and every figure
  // they show (amounts, times, phone numbers) must already appear in the page's own text.
  const ownText = normalize([item.lead, item.answer, ...item.sections.flatMap(s => [s.heading, ...s.paragraphs, ...(s.bullets || []), ...(s.table?.headers || []), ...(s.table?.rows.flat() || []), s.note || '']), ...(item.faq || []).flatMap(faq => [faq.q, faq.a])].join(' '));
  const restated = text => (text.match(/\d[\d,]*(?:-\d+)*/g) || []).every(figure => ownText.includes(figure));
  if (item.keyPoints !== undefined) {
    if (!Array.isArray(item.keyPoints) || item.keyPoints.length < 3 || item.keyPoints.length > 5 || item.keyPoints.some(point => typeof point !== 'string' || !point.trim() || point.length > 110)) fail(item.slug, 'keyPoints must be 3–5 short points.');
    else if (item.keyPoints.some(point => providerName.test(point) || !restated(point))) fail(item.slug, 'keyPoints must restate facts from the page itself, without the provider name.');
  }
  if (item.quickFacts !== undefined) {
    if (!(isRegion || isFacility(item)) || item.category) fail(item.slug, 'quickFacts belongs to region and facility pages only.');
    if (!Array.isArray(item.quickFacts) || item.quickFacts.length < 3 || item.quickFacts.some(fact => typeof fact?.label !== 'string' || !fact.label.trim() || typeof fact.value !== 'string' || !fact.value.trim())) { fail(item.slug, 'quickFacts needs at least three {label, value} rows.'); continue; }
    for (const fact of item.quickFacts) {
      if (providerName.test(fact.label + fact.value) || !restated(fact.value)) fail(item.slug, `Quick fact must restate a fact from the page itself, without the provider name: ${fact.label}`);
      if (fact.href === undefined) continue;
      if (/^tel:/.test(fact.href)) {
        // Phone links are for public offices only, and the number must be the one printed in the body.
        if (!/^tel:0\d{9,10}$/.test(fact.href) || fact.value.replace(/\D/g, '') !== fact.href.slice(4) || !/^0\d+(?:-\d+)+$/.test(fact.value)) fail(item.slug, `Quick-fact phone link must be the public office's number shown as its value: ${fact.label}`);
        // On a facility page the only phone link is the facility's own published number.
        if (isFacility(item) && fact.value !== item.phone) fail(item.slug, `A facility's phone link must be the facility's own recorded number: ${fact.label}`);
      } else if (!item.sources.some(id => bySource.get(id)?.url === fact.href) || providerHosts.has(new URL(fact.href).hostname)) fail(item.slug, `Quick-fact link must be one of the region's recorded sources: ${fact.label}`);
    }
  }
  // The address and phone number used in a facility's structured data are printed in its own text.
  if (isFacility(item) && [item.postalCode, item.street, item.phone].some(value => !ownText.includes(value))) fail(item.slug, "A facility's recorded postal code, street address and phone number must appear in its body.");
}
// Detect exactly duplicated region bodies even if only the eight place names differ.
const regionBodyKeys = new Map();
const placeNames = content.regions.map(r => r.name).sort((a, b) => b.length - a.length);
for (const region of content.regions) {
  let body = normalize(region.sections.map(s => [s.heading, ...s.paragraphs, ...(s.bullets || [])].join(' ')).join(' '));
  for (const name of placeNames) body = body.replaceAll(name, '[地域]');
  if (regionBodyKeys.has(body)) fail(region.slug, `Region body repeats ${regionBodyKeys.get(body)} with only place names changed.`);
  regionBodyKeys.set(body, region.slug);
}

const files = await listFiles('dist');
const htmlFiles = files.filter(file => file.endsWith('.html'));
const fileByRoute = new Map(files.map(file => {
  const relative = path.relative('dist', file).split(path.sep).join('/');
  return ['/' + relative, file];
}));
const routeOf = file => {
  const relative = path.relative('dist', file).split(path.sep).join('/');
  return relative === 'index.html' ? '/' : relative.endsWith('/index.html') ? '/' + relative.slice(0, -10) : '/' + relative;
};
const pages = new Map(htmlFiles.map(file => [routeOf(file), { file }]));
const resolveFile = pathname => {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return undefined; }
  if (decoded.includes('..') || decoded.includes('\\')) return undefined;
  return fileByRoute.get(decoded) || fileByRoute.get(decoded.replace(/\/$/, '') + '/index.html') || fileByRoute.get(decoded + '.html');
};
for (const page of pages.values()) {
  page.$ = load(await readFile(page.file, 'utf8'));
  page.ids = new Set(page.$('[id]').toArray().map(node => page.$(node).attr('id')));
}
for (const route of expectedPages) if (!pages.has(route)) fail(route, 'Expected page missing from dist.');
const titles = new Map();
const descriptions = new Map();
const outbound = new Set();
const photographHashes = new Map();
let picturedPages = 0;
let photographPlacements = 0;
const schemas = (value) => Array.isArray(value) ? value.flatMap(schemas) : value && value['@graph'] ? schemas(value['@graph']) : [value];
for (const [route, { $, ids }] of pages) {
  if ($('html').attr('lang') !== 'ja') fail(route, 'HTML language must be ja.');
  if ($('h1').length !== 1) fail(route, 'Each page must have exactly one H1.');
  if ($('head > title').length !== 1 || !normalize($('head > title').text())) fail(route, 'Exactly one nonempty document title is required.');
  if ($('meta[name="description"]').length !== 1) fail(route, 'Exactly one description is required.');
  const title = normalize($('head > title').text());
  const description = normalize($('meta[name="description"]').attr('content'));
  if (description.length < 25 || description.length > 250) warnings.push({ page: route, message: `Review meta description length (${description.length} characters).` });
  if (expectedIndexable.has(route)) {
    if (titles.has(title)) fail(route, `Title repeats ${titles.get(title)}.`);
    if (descriptions.has(description)) fail(route, `Description repeats ${descriptions.get(description)}.`);
    titles.set(title, route); descriptions.set(description, route);
  }
  const canonical = route === '/404.html' ? origin + '/404/' : origin + route;
  if ($('link[rel="canonical"]').length !== 1 || $('link[rel="canonical"]').attr('href') !== canonical) fail(route, `Canonical must equal ${canonical}.`);
  for (const property of ['og:title', 'og:description', 'og:url', 'og:type', 'og:image']) if ($(`meta[property="${property}"]`).length !== 1) fail(route, `Missing or duplicate ${property}.`);
  if ($('meta[property="og:url"]').attr('content') !== canonical) fail(route, 'Open Graph URL differs from canonical.');
  if ($('meta[property="og:title"]').attr('content') !== title || $('meta[property="og:description"]').attr('content') !== description) fail(route, 'Open Graph title/description differ from document metadata.');
  const robots = $('meta[name="robots"]').attr('content') || '';
  if (['/search/', '/404.html'].includes(route) ? !robots.includes('noindex') : expectedIndexable.has(route) && /noindex|nofollow/.test(robots)) fail(route, 'Incorrect indexing policy.');
  const idList = $('[id]').toArray().map(node => $(node).attr('id'));
  if (new Set(idList).size !== idList.length) fail(route, 'Duplicate HTML IDs.');
  if (!ids.has('main')) fail(route, 'Skip link target #main is missing.');
  const bodyText = normalize($('main').text());
  const photoArticle = articleBySlug.get(route.match(/^\/guides\/([^/]+)\/$/)?.[1]);
  const photoRegion = regionBySlug.get(route.match(/^\/regions\/([^/]+)\/$/)?.[1]);
  const photoFacility = facilityBySlug.get(route.match(/^\/facilities\/([^/]+)\/$/)?.[1]);
  const editorialContent = photoArticle ?? photoRegion ?? photoFacility;
  const expectedPhotographs = editorialContent || ['/', '/guides/', '/regions/', '/about/'].includes(route) ? 1 : 0;
  const photographs = $('picture.editorial-image img');
  if (photographs.length !== expectedPhotographs) fail(route, `Expected ${expectedPhotographs} dedicated photograph (one header image per page), got ${photographs.length}.`);
  if ($('.editorial-image--interlude').length) fail(route, 'Interlude photographs are no longer rendered.');
  if (photographs.length) picturedPages++;
  for (const node of photographs.toArray()) {
    const image = $(node);
    photographPlacements++;
    if (image.attr('alt') !== '') fail(route, 'Decorative photograph must have empty alt text.');
    if (!(Number(image.attr('width')) > 0 && Number(image.attr('height')) > 0) || !image.attr('srcset') || !image.attr('sizes')) fail(route, 'Photograph needs dimensions and responsive variants.');
    if (editorialContent && (!image.parent().is('.article-body > picture.editorial-image--header') || image.attr('loading') !== 'lazy')) fail(route, 'The article/region header photograph sits in the body column and loads lazily.');
    const file = resolveFile(image.attr('src') || '');
    if (file) {
      const bytes = await readFile(file);
      if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') fail(route, 'Photograph must be a valid WebP.');
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (photographHashes.has(hash)) fail(route, `Photograph is reused from ${photographHashes.get(hash)}. Each placement must have a different image.`);
      photographHashes.set(hash, route);
    }
  }
  if ($('figcaption').length) fail(route, 'Visible image captions must not be added.');
  const sourceNotes = $('.source-note');
  if (!editorialContent && sourceNotes.length) fail(route, 'The source note belongs on article, region and facility pages only.');
  const textOutsideSourceNote = $('body').clone();
  if (editorialContent) textOutsideSourceNote.find('.source-note').remove();
  if ($('.sources, #sources-heading, .disclosure').length || route !== operatorRoute && /出典|確認日|公式情報確認|無償(?:の)?送客|広告収入|紹介報酬|つばさ公益社との関係/.test(normalize(textOutsideSourceNote.text()))) fail(route, 'Removed source/disclosure copy remains in the public page.');
  if (/公式情報確認|無償(?:の)?送客|広告収入|紹介報酬|つばさ/.test(normalize(sourceNotes.text()))) fail(route, 'The source note must list public sources only, without disclosure or provider copy.');
  // Footer: the brand, the operator block (heading link, name, address, official site) and one ruled row
  // of two plain text links, このメディアについて and プライバシー. No other link, icon or control.
  const footerLinks = $('.site-footer a').toArray().map(node => `${$(node).attr('href')} ${normalize($(node).text())}`);
  const expectedFooterLinks = ['/ おくりの地図', '/operator/ 運営者情報', `${operator.url} ${operator.url}`, '/about/ このメディアについて', '/privacy/ プライバシー'];
  if ($('.site-footer .footer-operator h2 a[href="/operator/"]').length !== 1 || $('.site-footer nav.footer-nav li > a').length !== 2 || footerLinks.join('|') !== expectedFooterLinks.join('|') || $('.site-footer').find('img, svg, picture, button, form, [data-provider-link]').length) fail(route, 'Footer must carry exactly the operator link, the operator details and the plain text links to the about and privacy pages.');
  if (editorialContent) {
    for (const section of editorialContent.sections) {
      for (const alias of section.aliases || []) if (!ids.has(alias)) fail(route, `Legacy section anchor missing: ${alias}`);
      const rendered = $('.prose-section').filter((_, node) => $(node).attr('id') === section.id);
      const paragraphs = rendered.children('p').toArray();
      for (const [index, text] of section.paragraphs.entries()) if (normalize($(paragraphs[index]).text()) !== normalize(text)) fail(route, `Inline links altered or dropped body text: ${section.id}`);
      const expectedLinks = [...(section.paragraphLinks || []), ...(section.table?.links || [])];
      const renderedLinks = rendered.find('a[href]').toArray().map(node => ({ href: $(node).attr('href'), text: $(node).text() }));
      if (renderedLinks.length !== expectedLinks.length || expectedLinks.some(link => !renderedLinks.some(renderedLink => renderedLink.href === link.href && renderedLink.text === link.text))) fail(route, `Missing or unexpected inline links: ${section.id}`);
    }
    // Page order: summary (or the lead), [consultation row], [早見表], 目次, header photograph, body.
    const body = $('.article-body');
    const children = body.children().toArray();
    const indexOf = selector => children.findIndex(node => $(node).is(selector));
    const firstSection = indexOf('.prose-section');
    const keyPoints = editorialContent.keyPoints?.length ? editorialContent.keyPoints : null;
    const summary = $('.key-points');
    const lead = $('p.article-lead');
    if (keyPoints) {
      keyPointPages++;
      const shown = summary.find('li').toArray().map(node => normalize($(node).text()));
      if (summary.length !== 1 || indexOf('.key-points') !== 0 || lead.length || normalize(summary.children('h2').text()) !== 'まず知っておきたいこと' || shown.length !== keyPoints.length || keyPoints.some((point, index) => normalize(point) !== shown[index])) fail(route, 'The summary box must open the page with exactly the recorded keyPoints.');
    } else if (summary.length || lead.length !== 1 || indexOf('p.article-lead') !== 0 || normalize(lead.text()) !== normalize(editorialContent.lead)) fail(route, 'A page without keyPoints opens with its lead paragraph.');
    const quickFacts = (photoRegion ?? photoFacility)?.quickFacts?.length ? (photoRegion ?? photoFacility).quickFacts : null;
    const factsBlock = $('.quick-facts');
    if (quickFacts) {
      quickFactPages++;
      const rows = factsBlock.find('dl > div').toArray();
      if (factsBlock.length !== 1 || !factsBlock.is('.article-body > section') || indexOf('.quick-facts') > firstSection || normalize(factsBlock.children('h2').text()) !== '早見表' || rows.length !== quickFacts.length || quickFacts.some((fact, index) => {
        const row = $(rows[index]);
        const links = row.find('a').toArray();
        return normalize(row.children('dt').text()) !== normalize(fact.label) || normalize(row.children('dd').text()) !== normalize(fact.value)
          || (fact.href ? links.length !== 1 || $(links[0]).attr('href') !== fact.href || normalize($(links[0]).text()) !== normalize(fact.value) : links.length !== 0);
      })) fail(route, 'The quick-facts panel must show exactly the recorded rows and links before the body.');
    } else if (factsBlock.length) fail(route, 'A quick-facts panel needs recorded quickFacts on a region or facility page.');
    const tocItems = [...editorialContent.sections.map(section => ({ href: '#' + section.id, text: normalize(section.heading) })), ...(photoArticle?.faq?.length ? [{ href: '#questions', text: 'よくある疑問' }] : [])];
    const tocLinks = block => block.find('a').toArray().map(node => ({ href: $(node).attr('href'), text: normalize($(node).text()) }));
    const sameToc = links => links.length === tocItems.length && tocItems.every((item, index) => links[index].href === item.href && links[index].text === item.text);
    const inlineToc = $('.article-body > details.toc--inline');
    if (inlineToc.length !== 1 || inlineToc.attr('open') !== undefined || normalize(inlineToc.children('summary').text()) !== '目次' || indexOf('.toc--inline') > firstSection || !sameToc(tocLinks(inlineToc))) fail(route, 'The collapsed table of contents must list every h2 section before the body, closed by default.');
    if ($('.article-side nav.toc--side').length !== 1 || !sameToc(tocLinks($('.article-side nav.toc--side'))) || $('.toc').length !== 2) fail(route, 'The side table of contents must list the same sections once.');
    const photographIndex = indexOf('picture.editorial-image--header');
    if (photographIndex < indexOf('.toc--inline') || photographIndex > firstSection) fail(route, 'The header photograph comes after the summary, quick facts and table of contents, before the body.');

    // Consultation elements. Allowed, and nothing else:
    //   1. one block at the end (.referral-card, placement article-end): heading, at most one plain line, one link;
    //   2. on region pages and urgent guides, one row near the top (.referral-top, placement article-top),
    //      directly after the summary box / lead. Its link text is the generic one, or on a region page
    //      the region's referral.topLabel;
    //   3. the one-sentence note after the section named by inlineReferralAfter (placement in-article):
    //      optional on guides, and on region pages only where regionInlineNotes allows it.
    // So a region page has 2 links (3 with the note), an urgent guide 2–3, any other guide 1–2.
    // A facility page has 2 links: the note after the booking section and the end block.
    const referral = referralOf(editorialContent);
    const inlineNotes = $('.article-body > .referral-inline');
    const noteAfter = photoFacility ? facilityNoteAfter : editorialContent.inlineReferralAfter;
    const expectedInline = noteAfter ? 1 : 0;
    const expectedTop = photoRegion || photoArticle?.category === 'urgent' ? 1 : 0;
    const topLinkText = photoRegion?.referral.topLabel || `${destinationOf(referral).action}（つばさ公益社）`;
    const topRows = $('.article-body > p.referral-top');
    const card = $('.article-body > section.referral-card');
    if (card.length !== 1 || $('.referral').length !== 1 || $('[data-provider-link]').length !== 1 + expectedTop + expectedInline || inlineNotes.length !== expectedInline || $('.referral-inline').length !== expectedInline || topRows.length !== expectedTop || $('.referral-top').length !== expectedTop) fail(route, 'Guide/region must have one end block, the top row only on region pages and urgent guides, and at most the one configured in-article note.');
    if (expectedInline && (!inlineNotes.prev().is(`#${noteAfter}`) || inlineNotes.find('a').length !== 1 || inlineNotes.find('[data-provider-link]').attr('data-placement') !== 'in-article' || normalize(inlineNotes.find('a').text()) !== 'つばさ公益社' || !/^[^。]{1,20}相談は、つばさ公益社へ。$/.test(normalize(inlineNotes.text())) || inlineNotes.find('img, svg, button, strong').length)) fail(route, 'In-article provider note must be the one plain sentence after its configured section, with the in-article placement.');
    if (expectedTop && (!topRows.prev().is(keyPoints ? '.key-points' : 'p.article-lead') || topRows.find('a').length !== 1 || topRows.find('[data-provider-link]').attr('data-placement') !== 'article-top' || normalize(topRows.find('a').text()) !== topLinkText || normalize(topRows.text()) !== '葬儀の相談先' + topLinkText || topRows.find('img, svg, button, h2').length)) fail(route, 'The top consultation row must directly follow the summary/lead as one plain link with the article-top placement and the recorded link text.');
    const placements = $('[data-provider-link]').toArray().map(node => $(node).attr('data-placement'));
    if (placements.join() !== [...(expectedTop ? ['article-top'] : []), ...(expectedInline ? ['in-article'] : []), 'article-end'].join()) fail(route, 'Consultation links must appear in the order top row, in-article note, end block.');
    const cardLines = card.children('p').not('.referral-action');
    if (normalize(card.children('h2').text()) !== referral.label || card.find('a').length !== 1 || normalize(card.find('a').text()) !== destinationOf(referral).action || cardLines.length !== 1 || normalize(cardLines.text()) !== destinationOf(referral).note || card.find('img, svg, picture, button, form').length) fail(route, 'The end consultation block is a heading, at most one short line and one link.');
    for (const node of $('[data-provider-link]').toArray()) {
      const link = $(node);
      const destination = new URL(link.attr('href'));
      const expected = new URL(referral.href);
      const slug = editorialContent.slug;
      if (destination.origin + destination.pathname !== expected.origin + expected.pathname || link.attr('data-content-slug') !== slug || destination.searchParams.get('utm_content') !== `${slug}-${link.attr('data-placement')}`) fail(route, "A consultation link must lead to the page's recorded referral destination with its own placement.");
      if (photoFacility && link.attr('data-region') !== photoFacility.region) fail(route, "A facility page's consultation link belongs to the region where the facility stands.");
      if (photoArticle?.regions.length === 1 && link.attr('data-region') !== photoArticle.regions[0]) fail(route, "A one-municipality guide's consultation link belongs to that region.");
    }
    const note = card;
    const lastContentSelector = photoArticle?.faq?.length ? '.faq' : '.prose-section';
    const noteSources = note.next('.source-note');
    const afterNote = noteSources.length ? noteSources.next() : note.next();
    if (note.length !== 1 || !note.prev().is(lastContentSelector) || !afterNote.hasClass('related-articles') || note.prevAll('.related-articles').length || note.nextAll().toArray().some(node => node !== noteSources[0] && !$(node).hasClass('related-articles'))) fail(route, 'The end consultation block must follow the article body/FAQ directly and precede related navigation (only the source note may sit between).');
    const expectedSources = publicSourcesOf(editorialContent);
    if (expectedSources.length) {
      sourceNotePages++;
      const block = $('.article-body > .referral-card + details.source-note');
      const latest = expectedSources.map(source => source.checkedAt).sort().at(-1);
      const summary = block.children('summary');
      const items = block.children('ul').children('li').toArray();
      if (sourceNotes.length !== 1 || block.length !== 1) fail(route, 'Article/region pages with sources need exactly one source note, directly after the end-of-page note.');
      else if (block.attr('open') !== undefined) fail(route, 'The source note must be closed by default.');
      if (summary.length !== 1 || normalize(summary.text()) !== `出典と確認日（${expectedSources.length}件・最終確認 ${japaneseDate(latest)}）`) fail(route, 'Source note summary must state the source count and the latest recorded check date.');
      if (block.find('img, svg, picture, [data-provider-link]').length || block.find('a').length !== expectedSources.length) fail(route, 'Source note must be a plain list of source links.');
      if (items.length !== expectedSources.length || expectedSources.some((source, index) => {
        const item = $(items[index]);
        const link = item.children('a');
        return link.length !== 1 || link.attr('href') !== source.url || normalize(link.text()) !== normalize(source.title) || normalize(item.children('.source-note-date').text()) !== `確認日 ${japaneseDate(source.checkedAt)}`;
      })) fail(route, "Source note must list exactly the page's recorded sources with their recorded check dates.");
    } else if (sourceNotes.length) fail(route, 'A page without recorded public sources must not show a source note.');
    if ($('.referral [data-provider-link]').attr('data-placement') !== 'article-end') fail(route, 'Article referral must preserve its article-end analytics placement.');
    if (providerName.test(normalize($('.article-head, .article-lead, .key-points, .quick-facts, .toc, .prose-section, .faq, .related-articles, .answer, .region-focus').text()))) fail(route, 'Provider name is woven into the editorial body.');
    // Related navigation between facility pages and region pages comes from the facility data alone.
    const hrefsOf = selector => $(selector).toArray().map(node => $(node).attr('href'));
    const sameList = (found, expected) => found.length === expected.length && expected.every((href, index) => found[index] === href);
    if (photoFacility) {
      facilityPages++;
      if ($('.faq, .referral-top').length) fail(route, 'A facility page has no FAQ or top consultation row.');
      if (!sameList(hrefsOf('.article-body > .related-articles.facility-regions .region-directory a'), photoFacility.regions.map(slug => `/regions/${slug}/`))) fail(route, 'A facility page lists the region pages that use it, in the recorded order.');
      if (!sameList(hrefsOf('.article-body > .related-articles:not(.facility-regions) .article-list a'), photoFacility.related.map(slug => `/guides/${slug}/`))) fail(route, 'A facility page lists its recorded related guides.');
    }
    const regionFacilities = photoRegion ? facilitiesOfRegion(photoRegion.slug) : [];
    if (!sameList(hrefsOf('.article-body > .related-articles.related-facilities .facility-list a'), regionFacilities.map(f => `/facilities/${f.slug}/`)) || $('.related-facilities').length !== (regionFacilities.length ? 1 : 0) || $('.related-facilities').prevAll('.prose-section, .referral-card').length === 0 && regionFacilities.length) fail(route, 'A region page links the facility pages its residents use, in the related navigation only.');
  } else {
    if ($('.key-points, .quick-facts, .toc, .referral-top, .referral-inline').length) fail(route, 'Summary, quick facts, table of contents and in-page consultation rows belong to article and region pages only.');
    // The home page ends with the same block (placement home-end); no other page links to the provider.
    const expectedLinks = route === '/' ? 1 : 0;
    const card = $('main .referral-card');
    if ($('[data-provider-link]').length !== expectedLinks || card.length !== expectedLinks) fail(route, 'Only the home page, articles, regions and facility pages carry a consultation block.');
    // The facility index and the region index list every facility page; no other collection page does.
    const facilityLinks = $('main .facility-list a').toArray().map(node => `${$(node).attr('href')} ${normalize($(node).text())}`);
    const expectedFacilityLinks = ['/facilities/', '/regions/'].includes(route) ? content.facilities.map(f => `/facilities/${f.slug}/ ${f.name}`) : [];
    if (facilityLinks.join('|') !== expectedFacilityLinks.join('|')) fail(route, 'The facility index and the region index list every facility page by name; other pages list none.');
    if (route === '/regions/' && content.facilities.length && $('main a[href="/facilities/"]').length !== 1) fail(route, 'The region index links to the facility index once.');
    if (expectedLinks) {
      const link = card.find('[data-provider-link]');
      const destination = new URL(link.attr('href') || origin);
      const lines = card.children('p').not('.referral-action');
      if (normalize(card.children('h2').text()) !== homeReferral.label || card.find('a').length !== 1 || normalize(link.text()) !== destinationOf(homeReferral).action || lines.length !== 1 || normalize(lines.text()) !== destinationOf(homeReferral).note || link.attr('data-placement') !== 'home-end' || destination.origin + destination.pathname !== homeReferral.href || destination.searchParams.get('utm_content') !== 'home-home-end') fail(route, 'The home consultation block is a heading, at most one short line and one home-end link.');
    }
  }
  if (route === '/') {
    const urgent = $('.urgent-list a').toArray().map(node => $(node).attr('href'));
    const regionLinks = $('.home-regions .region-directory a').toArray().map(node => $(node).attr('href'));
    if (normalize($('.urgent > h2').text()) !== 'いま、家族が亡くなった方へ' || urgent.join() !== ['hospital-transport', 'home-death', 'first-day', 'funeral-flow'].map(slug => `/guides/${slug}/`).join()) fail(route, 'The home page opens with the four guides for a family that has just lost someone.');
    if (normalize($('.home-regions > h2').text()) !== '地域から探す' || regionLinks.length !== content.regions.length || content.regions.some(region => !regionLinks.includes(`/regions/${region.slug}/`))) fail(route, 'The home page lists every municipality under 地域から探す.');
    if ($('.home-top').nextAll('.home-guides').length !== 1 || $('.home-guides .article-list a').toArray().some(node => !articleBySlug.has($(node).attr('href').split('/')[2]))) fail(route, 'Guides grouped by need follow the urgent entries and the municipality index.');
  }
  // Consultation links are plain measured links: never a phone link, never rel=sponsored, never outside the three elements.
  for (const node of $('[data-provider-link]').toArray()) {
    const link = $(node);
    const destination = new URL(link.attr('href') || origin, canonical);
    providerLinkCount++;
    if (!link.closest('.referral-card, .referral-top, .referral-inline').length || /sponsored/.test(link.attr('rel') || '') || destination.protocol !== 'https:') fail(route, 'A consultation link must be a plain https link inside a consultation element, without rel=sponsored.');
    if (destination.searchParams.get('utm_source') !== 'okurinochizu' || destination.searchParams.get('utm_medium') !== 'referral' || destination.searchParams.get('utm_campaign') !== 'reader-guide') fail(route, 'A consultation link must carry the referral UTM parameters.');
  }
  // Phone links: only a public office's number in a region's 早見表. The provider has no phone element at all.
  for (const node of $('a[href^="tel:"], a[href^="sms:"], a[href^="callto:"]').toArray()) {
    const link = $(node);
    const fact = (photoRegion ?? photoFacility)?.quickFacts?.find(row => row.href === link.attr('href'));
    officePhoneLinks++;
    if (!fact || !link.closest('.quick-facts dd').length || link.attr('data-provider-link') !== undefined || providerName.test(normalize(link.closest('div').text()))) fail(route, `Phone link is not a recorded public-office number in a region or facility quick-facts panel: ${link.attr('href')}`);
  }
  if (/\b(?:TODO|TBD|Lorem ipsum)\b|ここに(?:本文|文章|記事)を(?:入力|挿入)/i.test(bodyText)) fail(route, 'Unfinished placeholder text is visible.');
  for (const node of $('a[href],area[href],svg a[href],link[href],script[src],img[src],source[src],form[action]').toArray()) {
    const element = $(node);
    const raw = element.attr('href') ?? element.attr('src') ?? element.attr('action');
    if (!raw || /^(mailto:|tel:|data:)/i.test(raw)) continue;
    // Astro's error document is emitted as 404.html but owns the virtual /404/ URL.
    if (route === '/404.html' && element.attr('rel') === 'canonical') continue;
    let url;
    try { url = new URL(raw, canonical); } catch { fail(route, `Invalid URL: ${raw}`); continue; }
    if (url.username || url.password || hasCredentialParameter(url)) { fail(route, 'Credential-like information appears in a public URL.'); continue; }
    if (['javascript:', 'http:'].includes(url.protocol)) fail(route, `Unsafe/non-HTTPS URL: ${raw}`);
    if (!['http:', 'https:'].includes(url.protocol)) continue;
    if (url.origin === origin) {
      const file = raw.startsWith('#') ? pages.get(route).file : resolveFile(url.pathname);
      if (!file) fail(route, `Broken internal URL: ${raw}`);
      if (url.hash && file?.endsWith('.html')) {
        const destination = pages.get(routeOf(file));
        let id; try { id = decodeURIComponent(url.hash.slice(1)); } catch { id = ''; }
        if (id && !destination?.ids.has(id)) fail(route, `Broken fragment: ${raw}`);
      }
    } else if (node.name === 'a' || node.name === 'area') {
      outbound.add(url.origin + url.pathname + url.search);
      if (isCompetingHost(url.hostname)) fail(route, `Competing funeral/cemetery introduction is linked: ${url.hostname}`);
      if (providerHosts.has(url.hostname)) {
        if (element.attr('data-provider-link') === undefined) fail(route, `Unmeasured Tsubasa link: ${raw}`);
        if (!element.attr('data-placement') || !element.attr('data-intent')) fail(route, `Tsubasa link lacks placement/intent metadata: ${raw}`);
      } else if (element.attr('data-provider-link') !== undefined) fail(route, `Provider tracking is attached to a non-Tsubasa URL: ${raw}`);
      else if (!sourceURLs.has(url.origin + url.pathname) && !privacyURLs.has(url.origin + url.pathname) && !(url.href === operator.url && element.closest('.site-footer .footer-operator').length === 1) && !(route === operatorRoute && operatorPageURLs.has(url.href) && element.closest('main').length === 1)) fail(route, `External link is not a verified source, privacy resource or operator URL: ${raw}`);
    }
  }
  const ogImage = $('meta[property="og:image"]').attr('content');
  if (ogImage && !resolveFile(new URL(ogImage).pathname)) fail(route, 'Open Graph image does not exist.');
  let data = [];
  for (const node of $('script[type="application/ld+json"]').toArray()) {
    try { data.push(...schemas(JSON.parse($(node).text()))); } catch { fail(route, 'Invalid JSON-LD.'); }
  }
  if (!data.some(s => s?.['@type'] === 'WebSite' && s.url === origin && s.inLanguage === 'ja')) fail(route, 'WebSite JSON-LD is missing or inconsistent.');
  const organizations = data.filter(s => s?.['@type'] === 'Organization');
  if (route === operatorRoute ? organizations.length !== 1 || organizations[0].name !== operator.name || organizations[0].url !== operator.url || organizations[0].founder?.name !== operator.representative.name || organizations[0].founder?.sameAs !== operator.representative.profileUrl || !ids.has('relationship') : organizations.length) fail(route, 'Operator Organization JSON-LD and the relationship note belong on the operator page only.');
  const breadcrumbs = data.filter(s => s?.['@type'] === 'BreadcrumbList');
  const visibleCrumbs = $('.breadcrumbs li').toArray().map(node => normalize($(node).text()));
  if (visibleCrumbs.length) {
    const crumbs = breadcrumbs[0]?.itemListElement || [];
    if (breadcrumbs.length !== 1 || crumbs.length !== visibleCrumbs.length) fail(route, 'Breadcrumb JSON-LD count differs from visible breadcrumbs.');
    crumbs.forEach((crumb, index) => {
      if (crumb.position !== index + 1 || normalize(crumb.name) !== visibleCrumbs[index]) fail(route, 'Breadcrumb name/position differs from visible navigation.');
      if (!crumb.item?.startsWith(origin) || !resolveFile(new URL(crumb.item, origin).pathname)) fail(route, 'Breadcrumb URL does not resolve.');
    });
  }
  const slug = route.match(/^\/guides\/([^/]+)\/$/)?.[1];
  const article = articleBySlug.get(slug);
  if (article) {
    const articleSchema = data.filter(s => s?.['@type'] === 'Article');
    if (articleSchema.length !== 1) fail(route, 'One Article schema is required for each guide.');
    const schema = articleSchema[0] || {};
    if (normalize(schema.headline) !== normalize($('h1').text()) || schema.description !== description || schema.mainEntityOfPage !== canonical) fail(route, 'Article JSON-LD headline/description/URL differs from visible metadata.');
    if (schema.datePublished !== article.publishedAt || schema.dateModified !== article.updatedAt) fail(route, 'Article JSON-LD dates differ from content.');
    for (const section of article.sections) if (!ids.has(section.id)) fail(route, `Article section not rendered: ${section.id}`);
    const questions = $('.faq details').toArray().map(node => ({ q: normalize($(node).find('summary').text()), a: normalize($(node).find('p').text()) }));
    const faqs = data.filter(s => s?.['@type'] === 'FAQPage');
    if (article.faq.length ? faqs.length !== 1 : faqs.length !== 0) fail(route, 'FAQ schema presence differs from visible FAQs.');
    const structuredFAQs = faqs[0]?.mainEntity || [];
    if (structuredFAQs.length !== questions.length) fail(route, 'FAQ JSON-LD count differs from visible FAQs.');
    structuredFAQs.forEach((faq, index) => { if (normalize(faq.name) !== questions[index]?.q || normalize(faq.acceptedAnswer?.text) !== questions[index]?.a) fail(route, 'FAQ JSON-LD differs from the visible answer.'); });
    if (schema.citation !== undefined) fail(route, 'Removed source citations remain in public structured data.');
  }
  if (photoRegion) {
    const regionalSchema = data.filter(s => s?.['@type'] === 'WebPage');
    const schema = regionalSchema[0] || {};
    if (regionalSchema.length !== 1 || schema.name !== photoRegion.pageTitle || schema.description !== description || schema.url !== canonical || schema.dateModified !== photoRegion.updatedAt || normalize($('h1').text()) !== normalize(photoRegion.heading)) fail(route, 'Regional title/description/URL/schema differs from its editorial content.');
  }
  if (photoFacility) {
    // WebPage about the facility itself: only the name, address and phone number recorded from the operator's page.
    const pageSchema = data.filter(s => s?.['@type'] === 'WebPage');
    const schema = pageSchema[0] || {};
    const about = schema.about || {};
    const address = about.address || {};
    if (pageSchema.length !== 1 || schema.name !== photoFacility.pageTitle || schema.description !== description || schema.url !== canonical || schema.datePublished !== photoFacility.publishedAt || schema.dateModified !== photoFacility.updatedAt || normalize($('h1').text()) !== normalize(photoFacility.heading)) fail(route, 'Facility title/description/URL/schema differs from its editorial content.');
    if (about['@type'] !== 'Crematorium' || about.name !== photoFacility.name || about.telephone !== photoFacility.phone || address.postalCode !== photoFacility.postalCode || address.addressRegion !== photoFacility.prefecture || address.addressLocality !== photoFacility.locality || address.streetAddress !== photoFacility.street || Object.keys(about).some(key => !['@type', 'name', 'telephone', 'address'].includes(key))) fail(route, "Facility structured data must carry exactly the facility's recorded name, address and phone number.");
    if (data.some(s => ['Review', 'AggregateRating', 'LocalBusiness', 'FuneralHome'].includes(s?.['@type'])) || about.aggregateRating || about.review) fail(route, 'A facility page carries no reviews or ratings.');
  }
  for (const schema of data.filter(s => s?.['@type'] === 'CollectionPage')) {
    const items = schema.mainEntity?.itemListElement || [];
    items.forEach((item, index) => {
      if (item.position !== index + 1 || !resolveFile(new URL(item.url, origin).pathname)) fail(route, 'Collection list position/URL is invalid.');
      if (!$(`a[href="${new URL(item.url, origin).pathname}"]`).toArray().some(node => normalize($(node).text()).startsWith(normalize(item.name)))) fail(route, 'Collection JSON-LD item is not visible.');
    });
  }
}

const sitemap = load(await readFile('dist/sitemap.xml', 'utf8'), { xmlMode: true });
const locations = sitemap('url > loc').toArray().map(node => sitemap(node).text());
if (new Set(locations).size !== locations.length) fail('/sitemap.xml', 'Sitemap has duplicate URLs.');
const sitemapPaths = new Set();
for (const node of sitemap('url').toArray()) {
  const location = sitemap(node).find('loc').text();
  let url; try { url = new URL(location); } catch { fail('/sitemap.xml', `Invalid sitemap URL: ${location}`); continue; }
  sitemapPaths.add(url.pathname);
  if (url.origin !== origin || !expectedIndexable.has(url.pathname) || !pages.has(url.pathname)) fail('/sitemap.xml', `Sitemap URL is not an indexable, real page: ${location}`);
  const lastmod = sitemap(node).find('lastmod').text();
  if (lastmod && !validDate(lastmod)) fail('/sitemap.xml', `Invalid/future lastmod: ${location}`);
}
for (const route of expectedIndexable) if (!sitemapPaths.has(route)) fail('/sitemap.xml', `Indexable page is missing: ${route}`);
const robots = await readFile('dist/robots.txt', 'utf8');
if (!/^User-agent: \*$/m.test(robots) || !/^Allow: \/$/m.test(robots) || !robots.includes(`Sitemap: ${origin}/sitemap.xml`) || /^Disallow: \/$/m.test(robots)) fail('/robots.txt', 'Production robots policy is incorrect.');
const llms = await readFile('dist/llms.txt', 'utf8');
for (const item of [...content.articles.map(a => `/guides/${a.slug}/`), ...content.regions.map(r => `/regions/${r.slug}/`), ...content.facilities.map(f => `/facilities/${f.slug}/`)]) if (!llms.includes(origin + item)) fail('/llms.txt', `Discovery index is missing ${item}`);
const firebase = JSON.parse(await readFile('firebase.json', 'utf8'));
if (firebase.hosting?.public !== 'dist' || firebase.hosting?.rewrites?.some(rule => rule.destination === '/index.html')) fail('firebase.json', 'Hosting must serve static pages with a real 404, without an SPA catch-all.');
for (const slug of categorySlugs) {
  for (const suffix of ['', '/']) {
    if (!firebase.hosting.redirects?.some(rule => rule.source === `/topics/${slug}${suffix}` && rule.destination === '/guides/' && rule.type === 301)) fail('firebase.json', `Retired category URL must redirect to the article collection: ${slug}${suffix}`);
  }
}
if (JSON.parse(await readFile('.firebaserc', 'utf8')).projects?.default !== 'okurinochizu') fail('.firebaserc', 'Unexpected Firebase project.');
for (const [name, width, height] of [['og-image.png', 1200, 630], ['apple-touch-icon.png', 180, 180]]) {
  try {
    const png = await readFile('dist/' + name);
    if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) fail(name, `PNG must be ${width}×${height}.`);
  } catch { fail(name, 'Required public image is missing or invalid.'); }
}
for (const file of files.filter(file => /\.(?:html|js|css|json|xml|txt|svg)$/.test(file))) {
  const text = await readFile(file, 'utf8');
  if (/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|"private_key"\s*:|(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}/.test(text)) fail('/' + path.relative('dist', file), 'Credential-like material appears in the public build.');
}
const report = { checkedAt: new Date().toISOString(), fingerprint: await fingerprintDist(), status: problems.length ? 'failed' : 'passed', htmlPages: pages.size, indexablePages: expectedIndexable.size, articles: content.articles.length, regions: content.regions.length, facilities: content.facilities.length, facilityPages, externalURLs: outbound.size, contextualLinks, publicServiceLinks, sourceNotePages, providerLinks: providerLinkCount, officePhoneLinks, keyPointPages, quickFactPages, photography: { picturedPages, placements: photographPlacements, uniqueImages: photographHashes.size }, problems, warnings };
await mkdir('.local', { recursive: true });
await writeFile('.local/build-validation.json', JSON.stringify(report, null, 2) + '\n');
for (const problem of problems) console.error(`FAIL ${problem.page}: ${problem.message}`);
for (const warning of warnings) console.warn(`NOTE ${warning.page}: ${warning.message}`);
console.log(`Build validation ${report.status}: ${report.htmlPages} HTML pages, ${report.indexablePages} indexable pages, ${report.articles} guides, ${report.regions} regions, ${report.facilities} facilities, ${report.externalURLs} external URLs.`);
if (problems.length) process.exitCode = 1;
