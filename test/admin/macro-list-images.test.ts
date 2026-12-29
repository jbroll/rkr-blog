import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readMacroFields } from '../../src/admin/macro-dialog-tree.ts';
import { openListField } from '../../src/admin/macro-list-field.ts';
import type { MediaPicker } from '../../src/admin/media-source.ts';
import { FakeDocument, type FakeElement } from './fake-dom.ts';

const ITEM = {
  note: { label: 'Note', type: 'text' },
  image: { label: 'Photo', type: 'image' }
};

function open(picked: string[], pickImages: boolean) {
  const [field] = readMacroFields(
    { type: 'macro', macro: 'm', slots: { photos: [{ image: 'a', note: 'First' }] } },
    { photos: [] },
    { photos: { label: 'Photos', type: 'list', item: ITEM, pickImages } }
  );
  assert.ok(field);
  const asked: unknown[][] = [];
  const media: MediaPicker = {
    pick: async (...args) => {
      asked.push(args);
      return picked;
    },
    thumbUrl: () => null
  };
  const calls: unknown[] = [];
  const doc = new FakeDocument() as unknown as Document;
  const root = openListField(doc, field, media, (v) => calls.push(v)) as unknown as FakeElement;
  const find = (selector: string) => root.querySelector(selector) as FakeElement | null;
  return { asked, calls, find };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('list field pickImages', () => {
  it('Add images adds one row per picked image after the saved rows', async () => {
    const { asked, calls, find } = open(['b', 'c', 'd'], true);
    (find('[aria-label="Add images"]') as unknown as HTMLElement).click();
    await settled();
    assert.deepEqual(asked, [['image', true]]);
    assert.deepEqual(calls, [
      [{ image: 'a', note: 'First' }, { image: 'b' }, { image: 'c' }, { image: 'd' }]
    ]);
  });

  it('a cancelled picker changes nothing and can be opened again', async () => {
    const { asked, calls, find } = open([], true);
    const add = find('[aria-label="Add images"]') as unknown as HTMLElement;
    add.click();
    await settled();
    assert.deepEqual(calls, []);
    assert.equal(add.getAttribute('disabled'), null);
    add.click();
    assert.equal(asked.length, 2);
  });

  it('replaces Add row and Fill from only where it is set', () => {
    const on = open([], true);
    assert.equal(on.find('[aria-label="Add row"]'), null);
    assert.equal(on.find('[name="source"]'), null);
    const off = open([], false);
    assert.equal(off.find('[aria-label="Add images"]'), null);
    assert.ok(off.find('[aria-label="Add row"]'));
    assert.ok(off.find('[name="source"]'));
  });
});
