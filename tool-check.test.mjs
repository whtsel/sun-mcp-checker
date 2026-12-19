import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tools, verifyDigest } from './tool-check.mjs';

test('approved catalog has unique ids, release pins and portable targets', () => {
  assert.equal(new Set(tools.map(x => x.id)).size, 10);
  assert.equal(tools.filter(x => x.url).length, 3);
  for (const tool of tools.filter(x => x.url)) {
    assert.match(tool.sha256, /^[0-9a-f]{64}$/);
    assert.ok(tool.bytes > 0 && tool.bytes <= 150_000_000);
    assert.match(tool.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//);
    assert.match(tool.entry, /^(?:[\w.-]+\/)*[\w.-]+\.exe$/);
    assert.ok(!tool.entry.split('/').includes('..'));
  }
});

test('size check rejects short downloads and digest rejects same-size substitutions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sun-pin-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'download');
  await writeFile(file, 'valid');
  const pin = { bytes: 5, sha256: createHash('sha256').update('valid').digest('hex') };
  await verifyDigest(file, pin);
  await writeFile(file, 'bad!!');
  await assert.rejects(verifyDigest(file, pin), /SHA-256 mismatch/);
  await writeFile(file, 'bad');
  await assert.rejects(verifyDigest(file, pin), /size mismatch/);
});
