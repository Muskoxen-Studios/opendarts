import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// Speaker IDs in Sherpa-ONNX's Kokoro v1.0 export.
const speakers = { george: { sid: 26, lang: 'en' }, bella: { sid: 2, lang: 'en-us' } } as const;
const speeds = { normal: 1, excited: 1.06, subdued: 0.94 } as const;
type Request = { voice: keyof typeof speakers; delivery: keyof typeof speeds; text: string };
type Samples = { samples: Float32Array; sampleRate: number };
type Synthesizer = {
  generateAsync(request: {
    text: string;
    generationConfig: { sid: number; speed: number; extra: { lang: string } };
  }): Promise<Samples>;
};

const modelName = 'kokoro-int8-multi-lang-v1_0';
const require = createRequire(import.meta.url);
let synthesizer: Promise<Synthesizer> | undefined;
let queue: Promise<unknown> = Promise.resolve();
const pending = new Map<string, Promise<Buffer>>();
const cache = new Map<string, Buffer>();
const maxPending = 8;
const maxCached = 48;

export function parseSpeechRequest(body: unknown): Request | null {
  if (!body || typeof body !== 'object') return null;
  const { voice, delivery, text } = body as Partial<Request>;
  if ((voice !== 'george' && voice !== 'bella') ||
      (delivery !== 'normal' && delivery !== 'excited' && delivery !== 'subdued') ||
      typeof text !== 'string' || !text.trim() || text.length > 240 || /[\x00-\x1f]/.test(text)) return null;
  return { voice, delivery, text: text.trim() };
}

async function loadSynthesizer(): Promise<Synthesizer> {
  const root = join(import.meta.dirname, '..', '..', '..');
  const packaged = join(root, 'runtime', modelName);
  const modelDir = await access(packaged).then(() => packaged, () => join(root, 'build', modelName));
  const kokoro = {
    model: join(modelDir, 'model.int8.onnx'),
    voices: join(modelDir, 'voices.bin'),
    tokens: join(modelDir, 'tokens.txt'),
    dataDir: join(modelDir, 'espeak-ng-data'),
    lang: 'en-us',
  };
  await Promise.all([kokoro.model, kokoro.voices, kokoro.tokens, join(kokoro.dataDir, 'phontab')].map(file => access(file)));
  const { OfflineTts } = require('sherpa-onnx-node');
  return OfflineTts.createAsync({ model: { kokoro, numThreads: 2, provider: 'cpu' } });
}

function wave({ samples, sampleRate }: Samples): Buffer {
  if (!samples.length || !sampleRate) throw new Error('Kokoro returned no audio');
  const bytes = samples.length * 2;
  const buffer = Buffer.allocUnsafe(44 + bytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + bytes, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(bytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]!));
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return buffer;
}

/** Repeated calls share work across scoreboards. Keep inference off the event loop. */
export async function synthesizeSpeech(request: Request): Promise<Buffer | null> {
  const { voice, delivery, text } = request;
  const key = JSON.stringify([voice, delivery, text]);
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const existing = pending.get(key);
  if (existing) return existing;
  if (pending.size >= maxPending) return null;

  const job = queue.then(async () => {
    synthesizer ??= loadSynthesizer().catch((err: unknown) => {
      synthesizer = undefined;
      throw err;
    });
    const tts = await synthesizer;
    const { sid, lang } = speakers[voice];
    const buffer = wave(await tts.generateAsync({ text, generationConfig: { sid, speed: speeds[delivery], extra: { lang } } }));
    cache.set(key, buffer);
    if (cache.size > maxCached) cache.delete(cache.keys().next().value!);
    return buffer;
  }).finally(() => pending.delete(key));
  pending.set(key, job);
  queue = job.catch(() => {});
  return job;
}
