import { expect, test } from './fixtures';
import { readFileSync } from 'node:fs';
import { expectNoHorizontalOverflow, isolateAnalytics, layer, preventExternalNavigation } from './helpers';

// Guides written for one municipality (「上田市の葬祭費」 and the pages that follow it): `regions` holds
// exactly one slug. They use the ordinary guide template, and their only consultation element is the
// end block, which leads to the same destination as that municipality's region page (README).
type Guide = { slug: string; title: string; category: string; regions: string[]; faq: unknown[]; referral: { href: string; label: string } };
type Region = { slug: string; name: string; related: string[]; referral: { href: string; label: string } };
const content = JSON.parse(readFileSync(new URL('../src/data/content.json', import.meta.url), 'utf8')) as { articles: Guide[]; regions: Region[] };
const cityGuides = content.articles.filter(article => article.regions.length === 1).map(article => ({ article, region: content.regions.find(region => region.slug === article.regions[0])! }));

test('a guide for one municipality ends with the consultation block of its region page and carries no other consultation or phone element', async ({ page }) => {
  await isolateAnalytics(page);
  expect(cityGuides.map(({ article }) => article.slug)).toContain('ueda-funeral-benefit');
  for (const { article, region } of cityGuides) {
    const path = `/guides/${article.slug}/`;
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    // The municipality's name leads the title and the heading.
    expect(article.title.startsWith(region.name), path).toBe(true);
    await expect(page.getByRole('heading', { level: 1 }), path).toContainText(region.name);
    // One consultation link: the end block, after the body (or the FAQ) and before related navigation.
    expect(article.referral, path).toMatchObject({ href: region.referral.href, label: region.referral.label });
    const links = page.locator('[data-provider-link]');
    await expect(links, path).toHaveCount(1);
    await expect(page.locator('.referral-top, .referral-inline'), path).toHaveCount(0);
    const block = page.locator(`.article-body > ${article.faq.length ? '.faq' : '.prose-section'} + section.referral-card`);
    await expect(block, path).toHaveCount(1);
    await expect(block.getByRole('heading', { level: 2 }), path).toHaveText(region.referral.label);
    await expect(block.locator('a'), path).toHaveText(`${region.name}の式場と費用を見る`);
    const destination = new URL(await block.locator('a').getAttribute('href') || '');
    expect(destination.origin + destination.pathname, path).toBe(region.referral.href);
    expect(destination.searchParams.get('utm_content'), path).toBe(`${article.slug}-article-end`);
    // No phone link or button anywhere, and the company is not named in the article itself.
    await expect(page.locator('a[href^="tel:"], a[href^="sms:"], a[href^="callto:"], main button'), path).toHaveCount(0);
    expect(await page.locator('.article-head, .key-points, .toc, .prose-section, .faq').allTextContents(), path).not.toEqual(expect.arrayContaining([expect.stringMatching(/つばさ|公益社/)]));
    // Related navigation: only this municipality under 地域の案内.
    expect(await page.locator('.related-articles .region-directory a').evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))), path).toEqual([`/regions/${region.slug}/`]);
    // The click is measured for this guide and this region.
    await preventExternalNavigation(page, '.referral-card [data-provider-link]');
    await block.locator('a').click();
    const events = (await layer(page)).filter(entry => entry[0] === 'event' && entry[1] === 'provider_referral_click');
    expect(events, path).toHaveLength(1);
    expect(events[0][2], path).toMatchObject({ provider: 'tsubasa', content_slug: article.slug, region: region.slug, intent: article.category, placement: 'article-end', destination_url: region.referral.href });
  }
});

test('a one-municipality guide reads without sideways scrolling on a phone and is linked from its region page and the guide index', async ({ page }) => {
  for (const { article, region } of cityGuides) {
    const path = `/guides/${article.slug}/`;
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(path);
      await expectNoHorizontalOverflow(page);
      await expect(page.locator('.key-points li').first(), `${path} ${width}`).toBeVisible();
    }
    await page.goto('/guides/');
    await expect(page.locator(`.article-list a[href="${path}"]`), path).toHaveCount(1);
    if (!region.related.includes(article.slug)) continue;
    // From the region page's related guides (below the body), never from the body itself.
    await page.goto(`/regions/${region.slug}/`);
    await expect(page.locator(`.article-body > .related-articles .article-list a[href="${path}"]`), path).toHaveCount(1);
    await expect(page.locator(`.prose-section a[href="${path}"]`), path).toHaveCount(0);
  }
});
