import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const modelName = 'kokoro-int8-multi-lang-v1_0';
const url = `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${modelName}.tar.bz2`;
const sha256 = '72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653';
const build = fileURLToPath(new URL('../build/', import.meta.url));

export async function setupVoices() {
  const modelDir = join(build, modelName);
  const required = ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data/phontab', 'LICENSE'];
  const ready = () => Promise.all(required.map(file => access(join(modelDir, file)))).then(() => true, () => false);
  if (await ready()) return modelDir;

  await mkdir(build, { recursive: true });
  const work = await mkdtemp(join(build, 'kokoro-download-'));
  try {
    console.log('[voices] Downloading Kokoro George and Bella (126 MiB)');
    const archive = join(work, 'model.tar.bz2');
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`Kokoro download failed (HTTP ${response.status})`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest('hex') !== sha256) throw new Error('Kokoro archive checksum mismatch');
    execFileSync('tar', ['-xf', archive, '-C', work], { stdio: 'inherit' });
    try {
      await rename(join(work, modelName), modelDir);
    } catch (error) {
      if (!await ready()) throw error;
    }
    return modelDir;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(`[voices] Ready at ${await setupVoices()}`);
