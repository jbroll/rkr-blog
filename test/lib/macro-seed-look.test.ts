import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type RenderMacroLib, renderBlockTree } from '../../src/lib/blocks-render.ts';
import type { ImageMap, ImageSource } from '../../src/lib/image-map.ts';
import { loadMacroLibrary, seedMacrosDir } from '../../src/lib/macro-library.ts';
import type { VideoMapView } from '../../src/lib/widgets.ts';
import { WidgetRegistry } from '../../src/lib/widgets.ts';
import figureWidget from '../../src/widgets/figure.ts';

const IMG = 'aaaaaa';
const src = {
  sidecar: {},
  width: 320,
  height: 240,
  urlFor: (w: number, f: string) => `/img/${IMG}.${w}.${f}`
} as unknown as ImageSource;

const widgets = new WidgetRegistry();
widgets.register(figureWidget);
const ctx = {
  images: new Map([[IMG, src]]) as ImageMap,
  videos: new Map() as VideoMapView,
  widgets
};

const lib = loadMacroLibrary(seedMacrosDir());
const renderLib: RenderMacroLib = { get: (n) => lib.get(n) };
const render = (macro: string, slots: Record<string, unknown> = {}) =>
  renderBlockTree(
    { version: 1, body: [{ type: 'macro', macro, slots: slots as never }] },
    ctx,
    renderLib
  );

const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

describe('seed macro look selects', () => {
  it('a card with no title does not render the band heading', async () => {
    const html = await render('cards', {
      heading: 'Band heading probe',
      cards: [{ text: 'Body only' }, {}]
    });
    assert.equal(count(html, /Band heading probe/g), 1);
    assert.match(html, /Body only/);
  });

  it('cards with no title render no heading', async () => {
    const html = await render('cards', {
      cols: '4',
      box: '',
      button: '',
      cards: [{ image: '', href: '/x' }]
    });
    assert.doesNotMatch(html, /<h3/);
  });

  it('a text block drops an empty heading and keeps a real one', async () => {
    const run = (markdown: string) =>
      renderBlockTree({ version: 1, body: [{ type: 'text', markdown }] }, ctx, renderLib);
    assert.doesNotMatch(await run('### '), /<h3/);
    assert.match(await run('### Hi'), /<h3>Hi<\/h3>/);
  });

  it('defaults keep the shipped look', async () => {
    const hero = await render('hero', { image: IMG });
    assert.match(hero, /rkr-section rkr-theme-dark/);
    assert.match(hero, /rkr-section-wave/);
    assert.match(hero, /rkr-mask-rounded/);
    assert.match(hero, /rkr-align-center/);
    const cards = await render('cards', { cards: [{ image: IMG, title: 'Ann' }] });
    assert.match(cards, /rkr-theme-light/);
    assert.doesNotMatch(cards, /rkr-section-wave|rkr-mask|rkr-align-center/);
    assert.match(cards, /--rkr-grid-cols:3;/);
    assert.equal(count(cards, /rkr-box/g), 1);
    assert.equal(count(await render('cards', {}), /class="rkr-btn/g), 3);
    assert.match(await render('marquee-band'), /rkr-theme-dark-bold/);
  });

  it('cards settings reproduce the people and logo looks', async () => {
    const people = await render('cards', {
      cols: '4',
      box: '',
      mask: 'circle',
      button: '',
      contentAlign: 'center',
      cards: [{ image: IMG, title: 'Ann' }]
    });
    assert.match(people, /--rkr-grid-cols:4;/);
    assert.match(people, /rkr-mask-circle/);
    assert.doesNotMatch(people, /rkr-box|rkr-btn/);
    assert.equal(count(people, /rkr-align-center/g), 1);
    const logos = await render('cards', { cols: '4', box: '', button: '' });
    assert.equal(count(logos, /--rkr-grid-cols:4;/g), 1);
    assert.doesNotMatch(logos, /rkr-box|rkr-btn/);
  });

  it('non-default theme, edge, mask and alignment reach the output', async () => {
    const html = await render('cards', {
      theme: 'dark-bold',
      edge: 'wave',
      mask: 'rounded',
      contentAlign: 'center',
      cards: [{ image: IMG, title: 'Ann' }]
    });
    assert.match(html, /rkr-section rkr-theme-dark-bold/);
    assert.match(html, /rkr-section-wave/);
    assert.match(html, /rkr-mask-rounded/);
    assert.match(html, /rkr-align-center/);
    const callout = await render('photo-callout', { contentAlign: 'start' });
    assert.doesNotMatch(callout, /rkr-align-center/);
  });

  it('every band seed offers theme and edge, every figure seed a mask', () => {
    const bands = ['hero', 'photo-callout', 'marquee-band', 'cards', 'split'];
    for (const name of bands) {
      const schema = lib.get(name)?.fieldSchema ?? {};
      assert.equal(schema.theme?.type, 'select', `${name} theme`);
      assert.equal(schema.edge?.type, 'select', `${name} edge`);
    }
    for (const name of ['cards', 'split', 'hero']) {
      assert.equal(lib.get(name)?.fieldSchema?.mask?.type, 'select', `${name} mask`);
    }
    for (const name of ['hero', 'photo-callout', 'cards', 'split']) {
      assert.equal(lib.get(name)?.fieldSchema?.contentAlign?.type, 'select', `${name} align`);
    }
  });

  it('question shows the answer, each photo with its note, and every link', async () => {
    const html = await render('question', {
      question: 'Which radio worked?',
      answer: 'The second one.\n\nIt worked at once.',
      photos: [
        { image: IMG, note: 'On the breadboard' },
        { image: IMG, note: 'In the case' }
      ],
      link: 'https://example.com/radio\nhttps://example.com/case'
    });
    assert.match(html, /Which radio worked\?/);
    assert.match(html, /<p>The second one\.<\/p>\s*<p>It worked at once\.<\/p>/);
    assert.equal(count(html, /<img /g), 2);
    assert.match(html, /On the breadboard/);
    assert.match(html, /In the case/);
    assert.match(html, /https:\/\/example\.com\/radio/);
    assert.match(html, /https:\/\/example\.com\/case/);
  });

  it('an unanswered question shows only the question', async () => {
    const html = await render('question', { question: 'Which radio worked?' });
    assert.match(html, /Which radio worked\?/);
    assert.doesNotMatch(html, /<img |<figure|<a |\{\{/);
  });

  it('hero shows a second button only with a label', async () => {
    assert.equal(count(await render('hero'), /class="rkr-btn/g), 1);
    const two = await render('hero', { cta2Label: 'More', cta2Href: '/more' });
    assert.equal(count(two, /class="rkr-btn/g), 2);
    assert.match(two, /href="\/more"/);
  });

  it('marquee-band image becomes the band background; empty renders none', async () => {
    const plain = await render('marquee-band');
    assert.doesNotMatch(plain, /has-bg|rkr-section-bg/);
    assert.match(await render('marquee-band', { image: IMG }), /has-bg/);
  });

  it('cards intro renders under the heading', async () => {
    const html = await render('cards', { heading: 'H', intro: 'Intro *probe*' });
    assert.match(html, /<h2[^>]*>H<\/h2>\s*<p>Intro <em>probe<\/em><\/p>/);
  });
});
