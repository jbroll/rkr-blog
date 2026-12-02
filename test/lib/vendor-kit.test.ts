import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const vendored = path.resolve(import.meta.dirname, '../../src/vendor/simple-oauth-kit');
const source = path.resolve(import.meta.dirname, '../../../simple-oauth/kit');

test('vendored simple-oauth kit matches its source', {
  skip: !fs.existsSync(source) && `${source} not present`
}, () => {
  for (const file of fs.readdirSync(vendored)) {
    assert.ok(
      fs.readFileSync(path.join(vendored, file)).equals(fs.readFileSync(path.join(source, file))),
      `${file} differs from ${source}`
    );
  }
});
