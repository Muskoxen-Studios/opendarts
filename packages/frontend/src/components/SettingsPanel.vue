<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import BoardControls from './BoardControls.vue';
import NativeDetector from './NativeDetector.vue';
import { announcementVoices, announcementVoiceWarning, audioSettings, effectsSupported, previewAudio, saveAudio,
  voiceSupported, type AnnouncementVoice } from '../audio.ts';
import { api, pushToast, type EffectLevel, type Settings, type SourceConfig } from '../store.ts';

const settings = ref<Settings | null>(null);
const busy = ref(false);
const recomputing = ref(false);
const result = ref<string | null>(null);

// -- bridge source ---------------------------------------------------------

const kind = ref<SourceConfig['kind']>('simulator');
const nativeUrl = ref('http://127.0.0.1:8091');
const loadError = ref<string | null>(null);
const scheme = ref<'http' | 'https'>('http');
const host = ref('192.168.120.40');
const port = ref(3180);
const debugMotion = ref(false);
const replayFile = ref('recon/captures/live.ndjson');
const replaySpeed = ref(1);
const replayLoop = ref(false);

const applying = ref(false);
const testing = ref(false);
const testResult = ref<{ ok: boolean; text: string } | null>(null);

const boardUrl = computed(() => `${scheme.value}://${host.value}:${port.value}`);

/** What the bridge is running right now, as opposed to what is on screen. */
const liveDescription = computed(() => settings.value?.bridge?.description ?? 'unknown');

const dirty = computed(() => {
  const live = settings.value?.bridge?.config;
  if (!live) return true;
  const next = buildConfig();
  return JSON.stringify(live) !== JSON.stringify(next);
});

function buildConfig(): SourceConfig {
  if (kind.value === 'native') return { kind: 'native', url: nativeUrl.value };
  if (kind.value === 'autodarts') {
    return { kind: 'autodarts', url: boardUrl.value, debugMotion: debugMotion.value };
  }
  if (kind.value === 'replay') {
    return { kind: 'replay', file: replayFile.value, speed: replaySpeed.value, loop: replayLoop.value };
  }
  return { kind: 'simulator' };
}

/** Seed the form from whatever the bridge is currently running. */
function loadFromConfig(config: SourceConfig | undefined | null): void {
  if (!config) return;
  kind.value = config.kind;
  if (config.kind === 'native') nativeUrl.value = config.url;
  if (config.kind === 'autodarts') {
    try {
      const parsed = new URL(config.url);
      scheme.value = parsed.protocol === 'https:' ? 'https' : 'http';
      host.value = parsed.hostname;
      port.value = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    } catch {
      // Leave the defaults in place if the stored url is unparseable.
    }
    debugMotion.value = config.debugMotion ?? false;
  }
  if (config.kind === 'replay') {
    replayFile.value = config.file;
    replaySpeed.value = config.speed ?? 1;
    replayLoop.value = config.loop ?? false;
  }
}

async function refresh(): Promise<void> {
  settings.value = await api.settings();
  nativeUrl.value = settings.value.runtime.detectorUrl;
  loadFromConfig(settings.value?.bridge?.config);
}

onMounted(() => { void refresh().catch(err => { loadError.value = (err as Error).message; }); });

watch(kind, () => { testResult.value = null; });

async function testBoard(): Promise<void> {
  testing.value = true;
  testResult.value = null;
  try {
    const native = kind.value === 'native';
    const r = await api.testBoard(native ? nativeUrl.value : boardUrl.value, native ? 'native' : 'autodarts');
    testResult.value = r.ok
      ? { ok: true, text: `Reachable — ${native ? 'native detector' : `Board Manager ${r.version ?? '?'}`} (${r.latencyMs ?? '?'}ms)` }
      : { ok: false, text: r.error ?? 'unreachable' };
  } catch (err) {
    testResult.value = { ok: false, text: (err as Error).message };
  } finally {
    testing.value = false;
  }
}

async function applySource(): Promise<void> {
  applying.value = true;
  try {
    await api.setBridgeSource(buildConfig());
    await refresh();
    pushToast('Source switched', liveDescription.value, '\u{1F50C}');
  } catch (err) {
    pushToast('Could not switch source', (err as Error).message, '\u{26A0}');
  } finally {
    applying.value = false;
  }
}

async function save(patch: Partial<Settings>): Promise<void> {
  busy.value = true;
  try {
    await api.saveSettings(patch);
    await refresh();
  } finally {
    busy.value = false;
  }
}

async function recompute(): Promise<void> {
  recomputing.value = true;
  result.value = null;
  try {
    const r = await api.recompute();
    result.value =
      `Rebuilt ${r.matches} matches for ${r.profiles} players. ` +
      `${r.unlocked} achievement unlocks recorded.`;
    pushToast('Backfill complete', result.value, '\u{2705}');
  } catch (err) {
    result.value = (err as Error).message;
  } finally {
    recomputing.value = false;
  }
}
</script>

<template>
  <section v-if="settings" class="settings">
    <div class="page-heading"><p class="page-eyebrow">Make it yours</p><h2>Settings</h2><p class="page-description">Tune your board, match-day effects and connections.</p></div>

    <div class="group">
      <h3>Dart source</h3>
      <p class="hint">
        Switches the bridge while everything is running &mdash; no restart. The
        choice is stored here, so it survives a restart of either the server or
        the bridge.
      </p>

      <p class="live">
        Currently running: <b>{{ liveDescription }}</b>
        <span v-if="!settings.bridge" class="bad">&mdash; bridge unreachable</span>
      </p>

      <div class="tabs">
        <button
          v-for="k in (['simulator', 'autodarts', 'native', 'replay'] as const)"
          :key="k"
          :class="{ on: kind === k }"
          @click="kind = k"
        >{{ k === 'autodarts' ? 'Real board' : k === 'simulator' ? 'Simulator' : k === 'native' ? 'Native detector' : 'Replay' }}</button>
      </div>

      <p v-if="kind === 'simulator'" class="hint">
        Darts come from the virtual board on the play screen.
      </p>

      <template v-else-if="kind === 'autodarts'">
        <div class="addr">
          <select v-model="scheme">
            <option value="http">http</option>
            <option value="https">https</option>
          </select>
          <input v-model="host" placeholder="192.168.120.40" autocomplete="off" data-1p-ignore />
          <span class="colon">:</span>
          <input v-model.number="port" type="number" min="1" max="65535" class="port" />
        </div>
        <p class="hint url">{{ boardUrl }}</p>

        <label class="toggle">
          <input type="checkbox" v-model="debugMotion" />
          <span>Forward the camera motion channel (~30/s, debugging only)</span>
        </label>

        <div class="actions">
          <button class="secondary" :disabled="testing" @click="testBoard">
            {{ testing ? 'Testing…' : 'Test connection' }}
          </button>
        </div>
        <p v-if="testResult" class="result" :class="{ bad: !testResult.ok }">
          {{ testResult.text }}
        </p>
      </template>

      <template v-else-if="kind === 'native'">
        <label class="row wide">
          <span>Detector URL</span>
          <input v-model="nativeUrl" aria-label="Native detector URL" autocomplete="off" data-1p-ignore />
        </label>
        <button v-if="settings" class="secondary" @click="nativeUrl = settings.runtime.detectorUrl; testResult = null">
          Use startup detector URL
        </button>
        <p v-if="settings" class="hint">Startup detector: {{ settings.runtime.detectorUrl }}</p>
        <p class="hint">Address as seen by the server. The native detector supports USB cameras and simulated images. USB detection requires camera setup and calibration; hardware accuracy is still being validated.</p>
        <button class="secondary" :disabled="testing" @click="testBoard">{{ testing ? 'Testing…' : 'Test connection' }}</button>
        <p v-if="testResult" class="result" :class="{ bad: !testResult.ok }">{{ testResult.text }}</p>
      </template>

      <template v-else>
        <label class="row wide">
          <span>Capture file</span>
          <input v-model="replayFile" autocomplete="off" data-1p-ignore />
        </label>
        <label class="row">
          <span>Speed</span>
          <input v-model.number="replaySpeed" type="number" min="0.1" max="100" step="0.5" />
        </label>
        <label class="toggle">
          <input type="checkbox" v-model="replayLoop" />
          <span>Loop the capture</span>
        </label>
      </template>

      <div class="actions">
        <button class="primary" :disabled="applying || !dirty" @click="applySource">
          {{ applying ? 'Switching…' : dirty ? 'Apply' : 'Applied' }}
        </button>
      </div>
    </div>

    <NativeDetector v-if="settings.bridge?.config.kind === 'native'" :key="settings.bridge.config.url" />

    <div class="group">
      <h3>Sounds &amp; voice</h3>
      <p class="hint">Audio is off by default. These preferences apply to this browser only.</p>
      <label class="row">
        <span>Announcement voice</span>
        <select class="wide-select" :value="audioSettings.announcementVoice"
          @change="saveAudio({ announcementVoice: ($event.target as HTMLSelectElement).value as AnnouncementVoice })">
          <option v-for="(label, voice) in announcementVoices" :key="voice" :value="voice"
            :disabled="voice !== 'system' && !effectsSupported">{{ label }}</option>
        </select>
      </label>
      <label class="toggle">
        <input type="checkbox" :checked="audioSettings.voice" :disabled="!voiceSupported"
          @change="saveAudio({ voice: ($event.target as HTMLInputElement).checked })" />
        <span>Announce turn scores, misses, Gotcha knockbacks, Golf targets, X01 checkout requirements, busts and wins</span>
      </label>
      <p v-if="!voiceSupported" class="hint">Speech is unavailable in this browser.</p>
      <p v-if="announcementVoiceWarning" class="hint" role="status">{{ announcementVoiceWarning }}</p>
      <label class="toggle">
        <input type="checkbox" :checked="audioSettings.effects" :disabled="!effectsSupported"
          @change="saveAudio({ effects: ($event.target as HTMLInputElement).checked })" />
        <span>Sound effects for registered throws, glass-shattering busts, wins and mine explosions</span>
      </label>
      <p v-if="!effectsSupported" class="hint">Sound effects are unavailable in this browser.</p>
      <label class="row">
        <span>Volume</span>
        <input type="range" min="0" max="1" step="0.05" aria-label="Audio volume"
          :value="audioSettings.volume" @input="saveAudio({ volume: Number(($event.target as HTMLInputElement).value) })" />
      </label>
      <button class="secondary" :disabled="!audioSettings.voice && !audioSettings.effects" @click="previewAudio">Test audio</button>
      <p class="hint">Kokoro voices run on the OpenDarts server. Click or press a key in the app after opening it to allow audio.</p>
    </div>

    <div class="group">
      <h3>Celebrations</h3>
      <label class="toggle">
        <input
          type="checkbox"
          :checked="settings.celebrations"
          :disabled="busy"
          @change="save({ celebrations: ($event.target as HTMLInputElement).checked })"
        />
        <span>Full-screen celebration when an achievement unlocks</span>
      </label>
      <label class="row">
        <span>Seconds on screen</span>
        <input
          type="number" min="1" max="30"
          :value="settings.celebrationSeconds"
          :disabled="busy || !settings.celebrations"
          @change="save({ celebrationSeconds: Number(($event.target as HTMLInputElement).value) })"
        />
      </label>

      <label class="row">
        <span>Bust &amp; Gotcha burst</span>
        <select
          class="wide-select"
          :value="settings.effects"
          :disabled="busy"
          @change="save({ effects: ($event.target as HTMLSelectElement).value as EffectLevel })"
        >
          <option value="full">Full &mdash; shockwave and debris</option>
          <option value="subtle">Subtle &mdash; flash and shake only</option>
          <option value="off">Off</option>
        </select>
      </label>
      <p class="hint">
        What the dartboard does when a turn busts or a Gotcha knockback lands.
        It fires under the dart that caused it.
      </p>
    </div>

    <div class="group">
      <h3>Data</h3>
      <p class="hint">
        Every match is stored as its command log. Statistics and achievements are
        derived from it, so they can always be rebuilt &mdash; run this after
        adding a new achievement or correcting a statistic.
      </p>
      <button class="secondary" :disabled="recomputing" @click="recompute">
        {{ recomputing ? 'Rebuilding…' : 'Rebuild statistics and achievements' }}
      </button>
      <p v-if="result" class="result">{{ result }}</p>
    </div>

    <div class="group">
      <h3>The board</h3>
      <p class="hint">
        Controls go through the server and bridge to the active detector.
        Native Reset adopts the current image baseline; it does not remove darts.
        Auto-calibration is unsupported by the native detector.
      </p>
      <BoardControls />
    </div>

    <div class="group">
      <h3>Connection</h3>
      <dl class="runtime">
        <dt>Bridge</dt><dd>{{ settings.runtime.bridgeWs }}</dd>
        <dt>Database</dt><dd>{{ settings.runtime.dbFile }}</dd>
        <dt>Board status</dt>
        <dd :class="settings.runtime.boardOnline ? 'ok' : 'bad'">
          {{ settings.runtime.boardOnline ? 'online' : 'offline' }}
        </dd>
      </dl>
      <p class="hint">
        The bridge address and database path come from the environment; change
        them in <code>.env</code> and restart the stack.
      </p>
    </div>
  </section>
  <p v-else class="hint">{{ loadError ? `Could not load settings: ${loadError}` : 'Loading settings…' }}</p>
</template>

<style scoped>
.settings { display: flex; flex-direction: column; gap: 1.25rem; max-width: 42rem; }
h2 { margin: 0; font-size: 1.1rem; }
h3 { margin: 0 0 0.5rem; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--ui-muted); }
.group { border: 1px solid var(--ui-border); border-radius: 10px; padding: 0.9rem 1rem; background: var(--ui-surface); }
.hint { margin: 0 0 0.7rem; font-size: 0.82rem; color: var(--ui-muted); line-height: 1.45; }
.toggle { display: flex; gap: 0.6rem; align-items: flex-start; cursor: pointer; }
.toggle input { margin-top: 0.2rem; }
.row { display: flex; gap: 0.75rem; align-items: center; margin-top: 0.6rem; font-size: 0.9rem; }
.row input { width: 5rem; }
.row .wide-select { margin-left: auto; }
input[type='number'] {
  background: var(--ui-surface-deep); border: 1px solid var(--ui-border); color: var(--ui-text);
  border-radius: 6px; padding: 0.35rem 0.5rem; font: inherit;
}
.secondary {
  background: #232936; border: 1px solid var(--ui-border); color: var(--ui-text);
  border-radius: 8px; padding: 0.55rem 1rem; cursor: pointer; font: inherit;
}
.secondary:disabled { opacity: 0.5; cursor: not-allowed; }
.result { margin: 0.6rem 0 0; font-size: 0.82rem; color: var(--ui-success); }
.result.bad { color: var(--ui-danger); }
.live { margin: 0 0 0.7rem; font-size: 0.85rem; color: var(--ui-secondary); }
.live .bad { color: var(--ui-danger); }
.tabs { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.7rem; }
.tabs button {
  background: var(--ui-surface-deep); border: 1px solid var(--ui-border); color: var(--ui-secondary);
  border-radius: 999px; padding: 0.35rem 0.9rem; cursor: pointer; font: inherit;
}
.tabs button.on { background: #2b3240; border-color: var(--ui-accent); color: #fff; }
.addr { display: flex; gap: 0.4rem; align-items: center; }
.addr input {
  flex: 1 1 8rem; background: var(--ui-surface-deep); border: 1px solid var(--ui-border);
  color: var(--ui-text); border-radius: 6px; padding: 0.4rem 0.55rem; font: inherit;
}
.addr input.port { flex: 0 0 6rem; }
.addr select {
  background: var(--ui-surface-deep); border: 1px solid var(--ui-border); color: var(--ui-text);
  border-radius: 6px; padding: 0.4rem 0.5rem; font: inherit;
}
.colon { color: var(--ui-muted); }
.hint.url { font-family: ui-monospace, monospace; margin-top: 0.35rem; }
.row.wide input { flex: 1; width: auto; }
.row input[type='text'], .row input:not([type]) {
  flex: 1; background: var(--ui-surface-deep); border: 1px solid var(--ui-border); color: var(--ui-text);
  border-radius: 6px; padding: 0.35rem 0.55rem; font: inherit;
}
.actions { display: flex; gap: 0.5rem; margin-top: 0.7rem; }
.primary {
  background: var(--ui-accent); border: none; color: #fff; font-weight: 600;
  border-radius: 8px; padding: 0.55rem 1.1rem; cursor: pointer; font: inherit;
}
.primary:disabled { opacity: 0.45; cursor: not-allowed; }
.runtime { display: grid; grid-template-columns: auto 1fr; gap: 0.3rem 1rem; margin: 0 0 0.7rem; font-size: 0.85rem; }
dt { color: var(--ui-muted); }
dd { margin: 0; font-family: ui-monospace, monospace; font-size: 0.8rem; word-break: break-all; }
dd.ok { color: var(--ui-success); font-family: inherit; }
dd.bad { color: var(--ui-danger); font-family: inherit; }
code { font-family: ui-monospace, monospace; background: var(--ui-surface-deep); padding: 0.05rem 0.3rem; border-radius: 3px; }

.settings { max-width: 1100px; margin-inline: auto; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; align-items: start; }
.settings > .page-heading, .settings > .page-heading + .group { grid-column: 1 / -1; }
.group { border-radius: 16px; padding: 1.3rem; background: linear-gradient(135deg, #15344980, #0b1e2d); box-shadow: var(--ui-shadow); min-width: 0; }
h3 { color: var(--ui-secondary); margin-bottom: 0.9rem; }.hint { line-height: 1.6; }.live { padding: 0.75rem; background: var(--ui-surface-deep); border: 1px solid var(--ui-border-soft); border-radius: 9px; }.live b { color: var(--ui-accent); }
.tabs button { border-radius: 9px; padding: 0.6rem 0.9rem; }.tabs button.on { background: #56cfff1a; border-color: var(--ui-accent); color: var(--ui-accent); }
.primary { color: #062337; font-weight: 750; background: linear-gradient(120deg, #71dcff, #40b9ef); }.secondary { background: var(--ui-surface-raised); border-color: var(--ui-border); }.primary, .secondary { border-radius: 10px; padding: 0.7rem 1rem; }
.row { flex-wrap: wrap; gap: 0.6rem; }.row input, .addr input, .addr select { padding: 0.6rem; border-radius: 8px; }.row .wide-select { max-width: 100%; background: var(--ui-surface-deep); color: var(--ui-text); border: 1px solid var(--ui-border); border-radius: 8px; padding: 0.6rem; }.addr { flex-wrap: wrap; }
.toggle { line-height: 1.5; margin-bottom: 0.8rem; }.runtime { gap: 0.7rem 1rem; }
@media (max-width: 850px) { .settings { grid-template-columns: 1fr; }.group { padding: 1rem; }.row .wide-select { margin-left: 0; } }

</style>
