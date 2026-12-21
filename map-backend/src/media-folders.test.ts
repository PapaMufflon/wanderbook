import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { localMediaFolder } from './media-folders.js';

const SHARE = '\\\\Servlomuff2\\Photo';
const ROOT = path.join('mnt', 'Photo');

test('uses folders as they are without a configured share', () => {
  assert.equal(localMediaFolder('C:\\Bilder', undefined, undefined), 'C:\\Bilder');
});

test('maps folders on the share to the mount, ignoring case', () => {
  assert.equal(localMediaFolder('\\\\servlomuff2\\photo\\2026\\Tour', SHARE, ROOT), path.join(ROOT, '2026', 'Tour'));
  assert.equal(localMediaFolder('//Servlomuff2/Photo/2026', SHARE, ROOT), path.join(ROOT, '2026'));
});

test('refuses folders outside the share', () => {
  for (const folder of ['/etc', 'C:\\Bilder', '\\\\Servlomuff2\\Photos', '\\\\Servlomuff2\\Photo\\..\\..\\x']) {
    assert.equal(localMediaFolder(folder, SHARE, ROOT), null);
  }
});
