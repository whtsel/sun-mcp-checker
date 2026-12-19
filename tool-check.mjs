import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const tools = JSON.parse(await readFile(new URL('./tools.json', import.meta.url), 'utf8'));
const exec = promisify(execFile);
const unzip = fileURLToPath(new URL('./unpack.py', import.meta.url));

// Do not pass provider keys, GitHub tokens, or an inherited Git config to checked binaries.
function environment(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|comspec|path|pathext|programfiles(\(x86\))?|systemdrive)$/i.test(key)));
  return { ...env, TMP: cwd, TEMP: cwd, HOME: cwd, USERPROFILE: cwd, XDG_CACHE_HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'unused.gitconfig'), GIT_TERMINAL_PROMPT: '0', UV_CACHE_DIR: join(cwd, 'uv-cache') };
}

function run(file, args, cwd, signal) {
  return exec(file, args, { cwd, signal, env: environment(cwd), timeout: 30_000, maxBuffer: 256 * 1024, windowsHide: true });
}

export async function verifyDigest(file, entry) {
  assert.equal((await stat(file)).size, entry.bytes, 'download size mismatch');
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  assert.equal(hash.digest('hex'), entry.sha256, 'download SHA-256 mismatch');
}

async function download(entry, path, signal) {
  let url = new URL(entry.url);
  for (let hop = 0; hop < 4; hop++) {
    assert.ok(url.protocol === 'https:' && !url.username && !url.password && ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname), 'unexpected release host');
    const response = await fetch(url, { redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      url = new URL(response.headers.get('location'), url);
      await response.body?.cancel();
      continue;
    }
    assert.equal(response.status, 200, 'release download failed');
    let size = 0;
    await pipeline(response.body, new Transform({ transform(part, _encoding, next) {
      size += part.length;
      next(size > entry.bytes ? new Error('download too large') : null, part);
    } }), createWriteStream(path, { flags: 'wx' }), { signal });
    await verifyDigest(path, entry);
    return;
  }
  throw new Error('too many redirects');
}

export async function install(entry, destination, signal) {
  assert.ok(tools.includes(entry) && entry.format === 'zip' && process.platform === 'win32' && process.arch === 'x64', 'unsupported install');
  const staging = await mkdtemp(join(tmpdir(), 'sun-download-'));
  try {
    const zip = join(staging, 'release.zip');
    await download(entry, zip, signal);
    await mkdir(destination);
    await run('python.exe', ['-I', unzip, zip, destination], staging, signal);
    assert.ok((await stat(join(destination, entry.entry))).isFile(), 'expected executable not found');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function check(entry, directory, signal) {
  const scratch = await mkdtemp(join(tmpdir(), 'sun-recipe-'));
  const path = join(directory, entry.entry);
  let level = 'Listed';
  try {
    const version = await run(path, [entry.id === 'ffmpeg' ? '-version' : '--version'], scratch, signal);
    const expected = entry.id === 'git' ? '2.56.1.windows.2' : entry.version;
    assert.ok(version.stdout.includes(expected), 'unexpected executable version');
    level = 'Runs';
    if (entry.id === 'ffmpeg') {
      await run(path, ['-nostdin','-v','error','-f','lavfi','-i','color=blue:size=64x64:rate=25','-t','4','-c:v','mpeg4','input.mp4'], scratch, signal);
      await run(path, ['-nostdin','-v','error','-ss','1','-i','input.mp4','-t','2','-c:v','mpeg4','output.mp4'], scratch, signal);
      const probe = await run(join(directory, entry.entry.replace(/ffmpeg\.exe$/, 'ffprobe.exe')), ['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1','output.mp4'], scratch, signal);
      assert.ok(Math.abs(Number(probe.stdout.trim()) - 2) < 0.05, 'trim did not produce two seconds');
    } else if (entry.id === 'git') {
      await run(path, ['init','--quiet'], scratch, signal);
      await writeFile(join(scratch, 'fixture.txt'), 'SUN fixture\n');
      await run(path, ['add','fixture.txt'], scratch, signal);
      const staged = await run(path, ['show',':fixture.txt'], scratch, signal);
      assert.equal(staged.stdout, 'SUN fixture\n');
    } else if (entry.id === 'uv') {
      await writeFile(join(scratch, 'pyproject.toml'), '[project]\nname="sun-fixture"\nversion="0.0.1"\nrequires-python=">=3.11"\n');
      await run(path, ['lock','--offline','--no-python-downloads'], scratch, signal);
      assert.match(await readFile(join(scratch, 'uv.lock'), 'utf8'), /name = "sun-fixture"/);
    } else {
      return { level, detail: 'Version command passed; no recipe.' };
    }
    return { level: 'Verified', detail: 'Fixture task and output assertion passed.' };
  } catch (error) {
    signal?.throwIfAborted();
    return { level, detail: level === 'Runs' ? 'Version command passed, but the fixture task failed.' : 'Expected version did not run.' };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const output = process.argv[2];
  assert.ok(output, 'usage: node tool-check.mjs <report.json>');
  const rows = [];
  for (const entry of tools) {
    const row = { id: entry.id, version: entry.version ?? null, sha256: entry.sha256 ?? null, level: 'Listed', detail: entry.note ?? 'Download/setup failed.' };
    if (entry.format === 'zip') {
      const scratch = await mkdtemp(join(tmpdir(), 'sun-check-'));
      try {
        const signal = AbortSignal.timeout(180_000);
        const directory = join(scratch, 'tool');
        await install(entry, directory, signal);
        Object.assign(row, await check(entry, directory, signal));
      } catch {
        // Keep the precise evidence level; a failed setup is not a verified tool.
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
    rows.push(row);
    console.log(`${row.id}: ${row.level} — ${row.detail}`);
  }
  await writeFile(output, JSON.stringify({ checkedAt: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, rows }, null, 2) + '\n');
}
