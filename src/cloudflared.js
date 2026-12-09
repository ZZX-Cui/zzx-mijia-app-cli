import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, chmod, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const version = '2026.12.0';
const releases = `https://github.com/cloudflare/cloudflared/releases/download/${version}/`;
const assets = {
  'linux-x64': ['linux-amd64', '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef'],
  'linux-arm64': ['linux-arm64', '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373'],
  'linux-arm': ['linux-arm', 'df03c66aee487f6b4e51329ae170eb1179ccfd967bf0bca9e992966bc36a04a0'],
  'darwin-x64': ['darwin-amd64.tgz', '09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7'],
  'darwin-arm64': ['darwin-arm64.tgz', '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60'],
  'win32-x64': ['windows-amd64.exe', 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba'],
};

export async function cloudflared(directory) {
  try {
    await run('cloudflared', ['--version'], { timeout: 4000, windowsHide: true });
    return 'cloudflared';
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('当前 cloudflared 无法运行，请检查 PATH 中的安装。');
  }

  const asset = assets[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error('此平台需要先安装 Cloudflare 官方 cloudflared 并将它加入 PATH。');
  const [suffix, checksum] = asset;
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const destination = join(directory, `${version}-${exe}`);
  try {
    await access(destination);
    return destination;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const staging = await mkdtemp(join(directory, 'download-'));
  try {
    const download = join(staging, `cloudflared-${suffix}`);
    const response = await fetch(releases + `cloudflared-${suffix}`, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GitHub 返回 HTTP ${response.status}`);
    }
    await pipeline(response.body, createWriteStream(download, { mode: 0o600 }));
    const digest = createHash('sha256').update(await readFile(download)).digest('hex');
    if (digest !== checksum) throw new Error('SHA-256 校验不匹配');

    const archive = suffix.endsWith('.tgz');
    if (archive) await run('tar', ['-xzf', download], { cwd: staging, timeout: 10000 });
    const binary = archive ? join(staging, exe) : download;
    await chmod(binary, 0o700);
    try { await rename(binary, destination); }
    catch (error) {
      // Another invocation can finish installing the same verified release first.
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      await access(destination);
    }
    return destination;
  } catch (error) {
    throw new Error(`无法准备 cloudflared（${error.message}）。请检查网络，或安装官方版并将它加入 PATH。`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
