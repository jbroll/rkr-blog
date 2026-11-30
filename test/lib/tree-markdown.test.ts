import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { migratePostToTree } from '../../src/lib/markdown-migrate.ts';
import { treeToMarkdown } from '../../src/lib/tree-markdown.ts';

const fields = { title: 't', slug: 't' };

describe('treeToMarkdown', () => {
  it('flat tree round-trips through migratePostToTree', () => {
    const md =
      '---\ntitle: Hello\nslug: hello\nstatus: draft\ntags:\n  - a\n---\n\n::figure{ids="abc123"}\n\nFirst para.\n\n## Head\n\n::video{id="v1"}\n';
    const tree = migratePostToTree(md);
    assert.deepEqual(migratePostToTree(treeToMarkdown(tree) as string), tree);
  });

  it('returns null for a grid', () => {
    const body = [{ type: 'grid' as const, slots: {}, children: [] }];
    assert.equal(treeToMarkdown({ version: 1, body, fields }), null);
  });

  it('returns null for a macro instance', () => {
    const body = [{ type: 'macro' as const, macro: 'cards' }];
    assert.equal(treeToMarkdown({ version: 1, body, fields }), null);
  });

  it('returns null for a button leaf', () => {
    const body = [{ type: 'button' as const, slots: {} }];
    assert.equal(treeToMarkdown({ version: 1, body, fields }), null);
  });

  it('subtitle and extra frontmatter keys survive the round trip', () => {
    const md = '---\ntitle: T\nslug: t\nsubtitle: Sub\nsource: import\n---\n\nBody.\n';
    const tree = migratePostToTree(md);
    assert.deepEqual(migratePostToTree(treeToMarkdown(tree) as string), tree);
  });

  it('skips non-string slots and tolerates missing slots and markdown', () => {
    const out = treeToMarkdown({
      version: 1,
      body: [{ type: 'figure', slots: { ids: 'a', n: 3 } }, { type: 'video' }, { type: 'text' }],
      fields
    });
    assert.ok(out?.includes('::figure{ids="a"}\n\n::video\n\n'));
  });

  it('slot values with quotes, ampersands, newlines and percent signs round-trip', () => {
    const slots = { caption: 'a"b & c\nd 100% %26 &amp; \\ } \r' };
    const tree = { version: 1 as const, body: [{ type: 'figure' as const, slots }], fields };
    assert.deepEqual(migratePostToTree(treeToMarkdown(tree) as string), tree);
  });

  it('emits frontmatter only for an empty body', () => {
    assert.equal(treeToMarkdown({ version: 1, body: [], fields }), '---\ntitle: t\nslug: t\n---\n');
  });
});
