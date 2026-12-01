import { computed, reactive, readonly, ref } from 'vue';
import type { DomainEvent, MatchView } from '@darts/schema';
import glassShatterUrl from './assets/sounds/glass-shatter.wav?url';

export const announcementVoices = { system: 'System voice', george: 'Kokoro George', bella: 'Kokoro Bella' } as const;
export type AnnouncementVoice = keyof typeof announcementVoices;
export interface AudioSettings { voice: boolean; announcementVoice: AnnouncementVoice; effects: boolean; volume: number }
const defaults: AudioSettings = { voice: false, announcementVoice: 'system', effects: false, volume: 0.7 };
const storageKey = 'opendarts.audio';
function load(): AudioSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    return { voice: saved.voice === true, effects: saved.effects === true,
      announcementVoice: saved.announcementVoice === 'george' || saved.announcementVoice === 'bella' ? saved.announcementVoice : 'system',
      volume: typeof saved.volume === 'number' && Number.isFinite(saved.volume)
        ? Math.max(0, Math.min(1, saved.volume)) : defaults.volume };
  } catch { return { ...defaults }; }
}
const settings = reactive(load());
export const audioSettings = readonly(settings);
const systemVoiceSupported = typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined';
export const effectsSupported = typeof AudioContext !== 'undefined';
export const voiceSupported = computed(() => systemVoiceSupported || (effectsSupported && settings.announcementVoice !== 'system'));
const kokoroFailed = ref(false);
export const announcementVoiceWarning = computed(() => kokoroFailed.value
  ? `Kokoro speech is unavailable.${systemVoiceSupported ? ' Using system speech.' : ''}`
  : null);

type Cue = 'bust' | 'win' | 'explosion';
export interface AudioPlan { words: string[]; cue?: Cue; throwConfirmed?: boolean; explosion?: boolean; previewVoice?: boolean }

export function playerTurnPhrase(name: string, phoneticName?: string | null): string {
  const pronunciation = phoneticName?.trim();
  const handle = name.trim();
  // Kokoro's phonemizer can drop the possessive after an all-caps handle.
  const spokenName = pronunciation || (handle === handle.toUpperCase() ? handle.toLowerCase() : handle);
  return `${spokenName}'s turn`;
}

/** Domain events precede their view. Use both to avoid guessing rules or replaying history. */
export function planAudio(old: MatchView | null, next: MatchView | null, events: readonly DomainEvent[], profiles: readonly { id: string; name: string; phoneticName?: string | null }[] = []): AudioPlan {
  const words: string[] = [];
  let cue: Cue | undefined;
  if (!next) return { words };
  const win = events.find(e => e.type === 'match.won') ?? events.find(e => e.type === 'leg.won');
  // Completing the standings is not necessarily winning: Golf compares totals,
  // and X01 played to places can finish long after the winner checked out.
  // Use the outgoing turn, since a new leg may already have changed the active player.
  const finishingPlayer = events.find(e => e.type === 'throw.recorded')?.playerId ??
    events.find(e => e.type === 'turn.completed')?.playerId ?? old?.activePlayerId;
  const winningFinish = win && win.playerId === finishingPlayer;
  const checkout = events.find(e => e.type === 'x01.checkout');
  const firstFinisher = old?.players.find(p => p.detail.place === 1)?.playerId;
  const bust = events.find(e => e.type === 'player.busted');
  const gotcha = events.some(e => e.type === 'gotcha.knockback');
  const explosion = events.some(e => e.type === 'minefield.exploded');
  if (win && winningFinish) {
    words.push(win.type === 'match.won' ? 'Game shot. Match won.' : 'Game shot. Leg won.');
    cue = 'win';
  } else if (checkout && !win) {
    words.push('Checkout.');
    if (!firstFinisher || firstFinisher === checkout.playerId) cue = 'win';
  } else if (bust && 'playerId' in bust) {
    words.push('Bust.');
    cue = 'bust';
  } else if (gotcha) {
    words.push('Gotcha!');
  } else {
    // A zero counted value may be a failed double-in or a special game rule.
    // Only the actual segment label proves the dart missed the board.
    const missed = events.some(e => e.type === 'throw.recorded' &&
      next.recent.at(-1)?.playerId === e.playerId && next.recent.at(-1)?.label === 'MISS');
    if (missed) words.push('Miss.');
    for (const e of events) {
      if (e.type === 'turn.completed' && !e.busted && !explosion) words.push(e.total === 0 ? 'No score.' : `${e.total}.`);
    }
  }
  // Only announce a requirement on arrival at the oche, with a server-provided
  // legal route. A bogey number or an undo must never trigger a checkout call.
  const starts = events.some(e => e.type === 'match.started');
  const turnChanged = old?.matchId === next.matchId && (
    old.activePlayerId !== next.activePlayerId || old.leg !== next.leg || old.set !== next.set ||
    (old.awaitingTakeout && !next.awaitingTakeout));
  const corrected = old?.matchId === next.matchId && old.recent.some(dart =>
    !next.recent.some(d => d.id === dart.id && d.label === dart.label)) &&
    !events.some(e => e.type === 'throw.recorded');
  if (!corrected && (starts || turnChanged) && next.status === 'playing' && !next.awaitingTakeout) {
    const player = next.players.find(p => p.playerId === next.activePlayerId);
    const profile = profiles.find(p => p.id === next.activePlayerId);
    if (player) words.push(playerTurnPhrase(profile?.name ?? player.name, profile?.phoneticName));
  }
  if (!corrected && (starts || turnChanged) && next.status === 'playing' && !next.awaitingTakeout && next.gameType === 'x01') {
    const player = next.players.find(p => p.playerId === next.activePlayerId);
    if (player?.checkout?.length) words.push(`You require ${player.score}.`);
  }
  if (!corrected && next.gameType === 'golf' && next.status === 'playing' && !next.awaitingTakeout) {
    const hole = next.players.find(p => p.playerId === next.activePlayerId)?.detail.hole;
    const previousHole = old?.players.find(p => p.playerId === old.activePlayerId)?.detail.hole;
    const completedHole = events.some(e => e.type === 'golf.hole');
    // Read the actual current target, not the projected remaining-dart hints:
    // handicaps can keep a hole open across several turns. After the last dart,
    // wait for handover and call the incoming target even if its number is unchanged.
    if ((starts || turnChanged || (completedHole && hole !== previousHole)) &&
      typeof hole === 'number' && Number.isInteger(hole) && hole > 0) {
      words.push(`Target ${hole}.`);
    }
  }
  const last = next.recent.at(-1);
  const throwConfirmed = !gotcha && !explosion && last && last.label !== 'MISS' &&
    events.some(e => e.type === 'throw.recorded' && e.playerId === last.playerId) &&
    !events.some(e => e.type === 'player.busted' || (e.type === 'turn.completed' && e.busted));
  return { words, cue, ...(throwConfirmed ? { throwConfirmed: true } : {}), ...(explosion ? { explosion: true } : {}) };
}

let context: AudioContext | undefined;
let unlocked = false;
const queue: AudioPlan[] = [];
let active = false;
let generation = 0;
let finishPlayback: (() => void) | undefined;
let speechRequest: AbortController | undefined;
const waits = new Map<ReturnType<typeof setTimeout>, () => void>();
const tones = new Set<OscillatorNode | AudioBufferSourceNode>();
let glassShatter: Promise<AudioBuffer | undefined> | undefined;
let explosionBuffer: AudioBuffer | undefined;
export function stopAudio(): void {
  generation++;
  queue.length = 0;
  active = false;
  finishPlayback?.();
  finishPlayback = undefined;
  speechRequest?.abort();
  speechRequest = undefined;
  for (const [timer, resolve] of waits) { clearTimeout(timer); resolve(); }
  waits.clear();
  if (systemVoiceSupported) speechSynthesis.cancel();
  for (const tone of tones) { try { tone.stop(); } catch { /* Already ended. */ } }
  tones.clear();
}

/** Called inside a user gesture, so browsers can authorise sound playback. */
export function unlockAudio(previewVoice = false): void {
  unlocked = true;
  if ((!settings.effects && !settings.voice && !previewVoice) || !effectsSupported) return;
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') void context.resume().catch(() => {});
    if (settings.effects) void loadGlassShatter(context);
  } catch { /* Audio must never interrupt scoring. */ }
}

export function saveAudio(patch: Partial<AudioSettings>): void {
  if (patch.announcementVoice !== undefined) kokoroFailed.value = false;
  Object.assign(settings, patch);
  settings.volume = Number.isFinite(settings.volume) ? Math.max(0, Math.min(1, settings.volume)) : defaults.volume;
  stopAudio();
  try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch { /* Private browsing. */ }
  unlockAudio();
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(() => { waits.delete(timer); resolve(); }, ms);
    waits.set(timer, resolve);
  });
}

function tone(frequency: number, start: number, duration: number, volume: number, type: OscillatorType = 'sine', fallTo?: number): void {
  const oscillator = context!.createOscillator();
  const gain = context!.createGain();
  oscillator.type = type;
  oscillator.frequency.value = frequency;
  if (fallTo !== undefined) {
    oscillator.frequency.setValueAtTime(frequency, start);
    oscillator.frequency.exponentialRampToValueAtTime(fallTo, start + duration * 0.6);
  }
  gain.gain.setValueAtTime(volume, start);
  gain.gain.exponentialRampToValueAtTime(0.00001, start + duration);
  oscillator.connect(gain).connect(context!.destination);
  tones.add(oscillator);
  oscillator.onended = () => { tones.delete(oscillator); oscillator.disconnect(); gain.disconnect(); };
  oscillator.start(start);
  oscillator.stop(start + duration);
}

async function primeOutput(current: number): Promise<void> {
  if (!effectsSupported) return;
  try {
    unlockAudio();
    if (context?.state === 'suspended') await context.resume();
    if (current !== generation || !context || context.state !== 'running') return;
    // Open the output before speech starts, giving sleeping audio devices a
    // second to wake up without sacrificing the first spoken word.
    tone(30, context.currentTime, 1, 0.0001);
    await wait(1000);
  } catch { /* Speech can still work if Web Audio is unavailable. */ }
}

async function playCue(cue: Cue | undefined, current: number): Promise<void> {
  if (!settings.effects || !effectsSupported || !cue) return;
  try {
    if (!context || context.state !== 'running') return;
    if (cue === 'explosion') {
      playExplosion();
      await wait(1100);
      return;
    }
    if (cue === 'bust') {
      const buffer = await loadGlassShatter(context);
      if (buffer && current === generation && context.state === 'running') {
        await playBufferToEnd(buffer, settings.volume * 0.6);
      }
      return;
    }
    const notes = [523, 659, 784];
    notes.forEach((frequency, i) => {
      tone(frequency, context!.currentTime + i * 0.12, 0.2, settings.volume * 0.18);
    });
    // Effects finish before speech, so the opening syllable stays clear.
    await wait((notes.length - 1) * 120 + 300);
  } catch { /* Unsupported or blocked audio is silent. */ }
}

function loadGlassShatter(output: AudioContext): Promise<AudioBuffer | undefined> {
  glassShatter ??= fetch(glassShatterUrl, { signal: AbortSignal.timeout(3000) })
    .then(async response => {
      if (!response.ok) throw new Error('Glass shatter recording is unavailable');
      return output.decodeAudioData(await response.arrayBuffer());
    })
    .catch(() => {
      glassShatter = undefined;
      return undefined;
    });
  return glassShatter;
}

/** A sharp initial blast followed by a low boom and fading noise. */
function playExplosion(): void {
  if (!explosionBuffer) {
    const rate = context!.sampleRate;
    explosionBuffer = context!.createBuffer(1, rate, rate);
    const samples = explosionBuffer.getChannelData(0);
    let seed = 91;
    let rumble = 0;
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate;
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      const noise = (seed >>> 0) / 2147483648 - 1;
      rumble += 0.15 * (noise - rumble);
      const envelope = (1 - Math.exp(-t * 900)) * Math.exp(-t * 7);
      const boom = Math.sin(2 * Math.PI * (45 * t + 3 * (1 - Math.exp(-t * 18))));
      samples[i] = envelope * (0.5 * boom + 0.3 * rumble + 0.2 * noise * Math.exp(-t * 55));
    }
  }
  playBuffer(explosionBuffer);
}

function playBuffer(buffer: AudioBuffer, volume = settings.volume * 0.6, detune = 0, onEnded?: () => void): void {
  const source = context!.createBufferSource();
  const gain = context!.createGain();
  source.buffer = buffer;
  if (detune) source.detune.value = detune;
  gain.gain.setValueAtTime(volume, context!.currentTime);
  source.connect(gain).connect(context!.destination);
  tones.add(source);
  source.onended = () => { tones.delete(source); source.disconnect(); gain.disconnect(); onEnded?.(); };
  source.start();
}

function playBufferToEnd(buffer: AudioBuffer, volume: number, detune = 0): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      if (finishPlayback === done) finishPlayback = undefined;
      resolve();
    };
    playBuffer(buffer, volume, detune, done);
    finishPlayback = done;
  });
}

const deliverySettings = {
  normal: { rate: 1, pitch: 1, detune: 0, volume: 1 },
  excited: { rate: 1.06, pitch: 1.14, detune: 85, volume: 1.08 },
  subdued: { rate: 0.94, pitch: 0.88, detune: -70, volume: 0.68 },
} as const;
type Delivery = keyof typeof deliverySettings;
type Call = { text: string; delivery: Delivery };

function speechCalls(words: string[]): Call[] {
  const calls: Call[] = [];
  for (const word of words) {
    if (word === '180.' || word === 'One hundred and eighty!') {
      calls.push({ text: 'One hundred and eighty!', delivery: 'excited' });
    } else if (word === 'Bust.' || word === 'Gotcha!') {
      calls.push({ text: word === 'Bust.' ? 'Bust!' : word, delivery: 'excited' });
    } else if (word === 'Miss.') {
      calls.push({ text: word, delivery: 'subdued' });
    } else {
      const previous = calls.at(-1);
      if (previous?.delivery === 'normal') previous.text += ' ' + word;
      else calls.push({ text: word, delivery: 'normal' });
    }
  }
  return calls;
}

function speakSystem({ text, delivery }: Call): Promise<void> {
  if (!systemVoiceSupported) return Promise.resolve();
  const style = deliverySettings[delivery];
  return new Promise(resolve => {
    const done = () => {
      if (finishPlayback === done) finishPlayback = undefined;
      resolve();
    };
    try {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en-GB';
      utterance.rate = style.rate;
      utterance.pitch = style.pitch;
      utterance.volume = Math.min(1, settings.volume * style.volume);
      utterance.onend = utterance.onerror = done;
      finishPlayback = done;
      speechSynthesis.speak(utterance);
    } catch { done(); }
  });
}

async function speakKokoro(voice: Exclude<AnnouncementVoice, 'system'>, call: Call, current: number): Promise<void> {
  const output = context;
  if (!output || output.state !== 'running') return speakSystem(call);
  const request = new AbortController();
  speechRequest = request;
  const timeout = setTimeout(() => request.abort(), 8000);
  let buffer: AudioBuffer;
  try {
    const response = await fetch('/api/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voice, ...call }),
      signal: request.signal,
    });
    if (!response.ok) throw new Error('Kokoro speech is unavailable');
    buffer = await output.decodeAudioData(await response.arrayBuffer());
  } catch {
    if (current !== generation) return;
    kokoroFailed.value = true;
    return speakSystem(call);
  } finally {
    clearTimeout(timeout);
    if (speechRequest === request) speechRequest = undefined;
  }
  if (current !== generation) return;
  try {
    const style = deliverySettings[call.delivery];
    await playBufferToEnd(buffer, Math.min(1, settings.volume * style.volume), style.detune);
    if (current === generation) kokoroFailed.value = false;
  } catch {
    if (current !== generation) return;
    kokoroFailed.value = true;
    await speakSystem(call);
  }
}

async function drain(current: number): Promise<void> {
  await primeOutput(current);
  while (current === generation && queue.length) {
    const plan = queue.shift()!;
    if (plan.explosion) await playCue('explosion', current);
    if (current !== generation) return;
    await playCue(plan.cue, current);
    if (current !== generation) return;
    if ((settings.voice || plan.previewVoice) && voiceSupported.value) {
      for (const call of speechCalls(plan.words)) {
        if (current !== generation) return;
        const voice = settings.announcementVoice;
        if (voice === 'system') await speakSystem(call);
        else await speakKokoro(voice, call, current);
      }
    }
  }
  if (current === generation) active = false;
}

export function playAudio(plan: AudioPlan): void {
  if (!unlocked || (typeof document !== 'undefined' && document.hidden) || settings.volume === 0) return;
  if (plan.throwConfirmed && settings.effects && effectsSupported) void confirmThrow(generation);
  if (!((settings.voice || plan.previewVoice) && voiceSupported.value && plan.words.length) && !(settings.effects && effectsSupported && (plan.cue || plan.explosion))) return;
  queue.push({ words: [...plan.words], cue: plan.cue, explosion: plan.explosion, previewVoice: plan.previewVoice });
  if (!active) {
    active = true;
    void drain(generation);
  }
}

/** Receipt feedback bypasses the commentary queue and its output lead-in. */
async function confirmThrow(current: number): Promise<void> {
  try {
    unlockAudio();
    if (context?.state === 'suspended') await context.resume();
    if (current !== generation || !settings.effects || !context || context.state !== 'running') return;
    // Short, low, falling resonance gives a dull board knock rather than a beep.
    tone(220, context.currentTime, 0.075, settings.volume * 0.25, 'sine', 90);
  } catch { /* Audio must never interrupt scoring. */ }
}

export function previewAudio(): void {
  unlockAudio();
  playAudio({ words: ['One hundred and eighty!', 'You require forty.'], cue: 'win' });
}

export function previewPlayerTurn(name: string, phoneticName?: string | null): void {
  unlockAudio(true);
  playAudio({ words: [playerTurnPhrase(name, phoneticName)], previewVoice: true });
}
