import { managedSourceConfig } from './managedDetector.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CoordsSchema,
  BullOffCommandSchema,
  BullOffStartSchema,
  GameConfigSchema,
  MatchCommandSchema,
  SegmentSchema,
  type GameConfig,
  type GameType,
} from '@darts/schema';
import { CATALOGUE } from '@darts/stats';
import { connectToBridge } from './bridgeClient.ts';
import { openDatabase } from './db.ts';
import { MatchManager, type ServerEvent } from './matchManager.ts';
import { resolveStatic, sendStatic } from './static.ts';
import { Store } from './store.ts';
import { gravatarUrl, gravatarImage } from './gravatar.ts';
import { MAX_RENDER_BODY, proxyNative } from './nativeProxy.ts';
import { parseSpeechRequest, synthesizeSpeech } from './speech.ts';

const PORT = Number(process.env.PORT ?? 8080);
/**
 * 0.0.0.0 so phones and tablets on the same network can watch the scoreboard.
 * The desktop app relies on this; set it to 127.0.0.1 to keep it to one machine.
 */
const HOST = process.env.HOST ?? '0.0.0.0';
/**
 * Serve the built frontend ourselves when this points at a `dist` directory.
 *
 * Unset under docker compose, where nginx does it. Set by the desktop app,
 * which has no nginx to hand -- and serving both from one origin is what lets
 * the frontend keep using relative `/api` and `/ws` urls in both worlds.
 */
const WEB_ROOT = process.env.WEB_ROOT ? resolve(process.env.WEB_ROOT) : null;
const DB_FILE = process.env.DB_FILE ?? 'data/darts.db';
const BRIDGE_WS = process.env.BRIDGE_WS ?? 'ws://localhost:8081/events';
const BRIDGE_HTTP = process.env.BRIDGE_HTTP ?? 'http://localhost:8081';

const db = openDatabase(DB_FILE);
const store = new Store(db);

const clients = new Set<WebSocket>();
function broadcast(event: ServerEvent): void {
  const payload = JSON.stringify(event);
  for (const c of clients) if (c.readyState === c.OPEN) c.send(payload);
}

const manager = new MatchManager(store, broadcast, () => {
  // Through the bridge, not the board: its /board/reset arms the source so the
  // shrinking throws[] is not misread as a takeout.
  fetch(`${BRIDGE_HTTP}/board/reset`, { method: 'POST', signal: AbortSignal.timeout(4000) }).catch(
    () => {},
  );
});

// Resume an interrupted match so a restart mid-leg does not lose the game.
const unfinished = store.findUnfinishedMatch();
if (unfinished) {
  const resumed = manager.resume(unfinished);
  if (resumed) console.log(`[server] resumed match ${unfinished} from its command log`);
}

// -- tiny router -------------------------------------------------------------

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
  body: unknown,
) => void | Promise<void>;

const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler }> = [];

function route(method: string, path: string, handler: Handler): void {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' +
      path.replace(/:[a-zA-Z]+/g, (m) => {
        keys.push(m.slice(1));
        return '([^/]+)';
      }) +
      '$',
  );
  routes.push({ method, pattern, keys, handler });
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(body));
}

const BODY_TOO_LARGE = Symbol('body too large');
async function readBody(req: IncomingMessage, limit = Infinity): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += (c as Buffer).length;
    if (bytes <= limit) chunks.push(c as Buffer);
    else chunks.length = 0; // Drain without retaining an oversized render upload.
  }
  if (bytes > limit) return BODY_TOO_LARGE;
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

route('POST', '/api/speech', async (_req, res, _params, body) => {
  const speech = parseSpeechRequest(body);
  if (!speech) return json(res, 400, { error: 'Invalid speech request' });
  let audio: Buffer | null;
  try {
    audio = await synthesizeSpeech(speech);
  } catch {
    return json(res, 503, { error: 'Kokoro speech is unavailable' });
  }
  if (!audio) return json(res, 503, { error: 'Kokoro speech is busy' });
  res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': audio.length, 'cache-control': 'no-store' });
  res.end(audio);
});

// -- profiles ---------------------------------------------------------------

// Serve images through our origin so desktop CSP and offline fallback work alike.
route('GET', '/api/profiles/:id/avatar', async (_req, res, params) => {
  const profile = store.getProfile(params.id ?? '');
  const url = gravatarUrl(profile?.email ?? null);
  const image = url ? await gravatarImage(url) : null;
  if (!image) {
    res.writeHead(404, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': image.contentType, 'cache-control': 'private, max-age=60', 'x-content-type-options': 'nosniff' });
  res.end(image.data);
});

route('GET', '/api/profiles', (_req, res) => json(res, 200, store.listProfiles()));

route('POST', '/api/profiles', (_req, res, _p, body) => {
  const b = body as { name?: unknown; color?: unknown; avatar?: unknown };
  if (typeof b?.name !== 'string' || b.name.trim() === '') {
    return json(res, 400, { error: 'name is required' });
  }
  const profile = store.createProfile(
    b.name.trim(),
    typeof b.color === 'string' ? b.color : undefined,
    typeof b.avatar === 'string' ? b.avatar : null,
  );
  json(res, 201, profile);
});

route('PATCH', '/api/profiles/:id', (_req, res, params, body) => {
  const b = body as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const k of ['name', 'color', 'avatar']) if (k in b) patch[k] = b[k];
  if ('email' in b) {
    if (b.email !== null && typeof b.email !== 'string') {
      return json(res, 400, { error: 'email must be a string or null' });
    }
    const email = typeof b.email === 'string' ? b.email.trim() : '';
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return json(res, 400, { error: 'Enter a valid email address' });
    }
    patch.email = email || null;
  }
  if ('phoneticName' in b) {
    if (b.phoneticName !== null && typeof b.phoneticName !== 'string') {
      return json(res, 400, { error: 'phoneticName must be a string or null' });
    }
    const phoneticName = typeof b.phoneticName === 'string' ? b.phoneticName.trim() : '';
    if (phoneticName.length > 100) return json(res, 400, { error: 'Phonetic name must be at most 100 characters' });
    patch.phoneticName = phoneticName || null;
  }
  const updated = store.updateProfile(params.id ?? '', patch);
  if (updated) broadcast({ type: 'profile.updated', profile: updated });
  updated ? json(res, 200, updated) : json(res, 404, { error: 'not found' });
});

route('DELETE', '/api/profiles/:id', (_req, res, params) => {
  const ok = store.deleteProfile(params.id ?? '');
  json(res, ok ? 204 : 404, ok ? {} : { error: 'not found' });
});

route('GET', '/api/profiles/:id/stats', (_req, res, params) =>
  json(res, 200, store.careerFor(params.id ?? '')),
);

/**
 * Where this player's darts have landed, across every finished match.
 *
 * Always answerable: the segment counts come from scoring alone. The `dots`
 * array is only populated for throws whose source reported coordinates, so the
 * map degrades to segment density rather than disappearing.
 */
route('GET', '/api/profiles/:id/heatmap', (_req, res, params) =>
  json(res, 200, store.heatmapFor(params.id ?? '')),
);

/**
 * The handicap this player would carry into their next match of `gameType`.
 *
 * `base` is an optional query param carrying the match's own configured start
 * score / target / lives -- X01/Gotcha/Killer's suggestions are mapped onto
 * that, not a stored historical value. Golf ignores it; its own base is
 * always the fixed 36-point Stableford scale.
 */
route('GET', '/api/profiles/:id/handicap/:gameType', (req, res, params) => {
  const gameType = params.gameType as GameType;
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const rawBase = url.searchParams.get('base');
  const base = rawBase !== null && rawBase !== '' ? Number(rawBase) : undefined;
  try {
    const profileId = params.id ?? '';
    const result =
      gameType === 'golf'
        ? store.handicapFor(profileId, gameType, base)
        : store.handicapFor(profileId, gameType, base);
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('GET', '/api/profiles/:id/achievements', (_req, res, params) => {
  const rows = new Map(store.readAchievements(params.id ?? '').map((a) => [a.achievementId, a]));
  json(
    res,
    200,
    CATALOGUE.map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      icon: a.icon,
      tier: a.tier ?? null,
      unlockedAt: rows.get(a.id)?.unlockedAt ?? null,
      progress: rows.get(a.id)?.progress ?? 0,
      // Fall back to the catalogue's own target so a player who has never
      // thrown a dart still sees "0 / 10" rather than "0 / 1".
      goal: rows.get(a.id)?.goal ?? a.goal ?? 1,
    })),
  );
});

/**
 * Delete an achievement, e.g. when a misdetected dart triggered it.
 *
 * There is no "stays deleted" flag. Achievements are derived from the command
 * log, so if it is still earned it will simply be awarded again -- correcting
 * the misdetected throw is what makes the removal stick.
 */
route('DELETE', '/api/profiles/:id/achievements/:achievementId', (_req, res, params) => {
  const profileId = params.id ?? '';
  const achievementId = params.achievementId ?? '';
  store.deleteAchievement(profileId, achievementId);
  // Allow it to be re-awarded and celebrated again in the current match.
  manager.forgetAnnounced(profileId, achievementId);
  json(res, 200, { ok: true });
});

// -- matches ----------------------------------------------------------------

route('GET', '/api/matches', (_req, res) => json(res, 200, store.listMatches()));

/**
 * `last` is accepted wherever a match id is, and resolves to the most recently
 * finished match. That is what the scoreboard's "Last game" button asks for,
 * and it saves the client a round trip just to learn an id.
 */
function resolveMatchId(id: string): string | null {
  return id === 'last' ? store.lastFinishedMatchId() : id;
}

route('GET', '/api/matches/:id/report', (_req, res, params) => {
  const id = resolveMatchId(params.id ?? '');
  const report = id ? store.summaryFor(id) : null;
  report ? json(res, 200, report) : json(res, 404, { error: 'no such match' });
});

/** The config and roster of a past match, so it can be set up again. */
route('GET', '/api/matches/:id/setup', (_req, res, params) => {
  const id = resolveMatchId(params.id ?? '');
  const setup = id ? store.setupOf(id) : null;
  setup ? json(res, 200, setup) : json(res, 404, { error: 'no such match' });
});

route('GET', '/api/state', (_req, res) =>
  json(res, 200, { view: manager.view, bullOff: manager.bullOff, boardOnline: manager.isBoardOnline }),
);

route('POST', '/api/bull-off', (_req, res, _p, body) => {
  const parsed = BullOffStartSchema.safeParse(body);
  if (!parsed.success) return json(res, 400, { error: parsed.error.message });
  const players = parsed.data.playerIds.map(id => store.getProfile(id));
  if (players.some(player => !player)) return json(res, 400, { error: 'Unknown profile id' });
  try {
    return json(res, 201, manager.startBullOff(players.filter(player => player !== null).map(({ id, name, color }) => ({ id, name, color }))));
  } catch (error) {
    return json(res, 409, { error: (error as Error).message });
  }
});

route('POST', '/api/bull-off/:id/command', (_req, res, params, body) => {
  const command = BullOffCommandSchema.safeParse(body);
  if (!command.success) return json(res, 400, { error: command.error.message });
  try {
    return json(res, 200, manager.commandBullOff(params.id!, command.data));
  } catch (error) {
    return json(res, 409, { error: (error as Error).message });
  }
});

route('POST', '/api/matches', (_req, res, _p, body) => {
  if (manager.bullOff) return json(res, 409, { error: 'Finish or cancel the bull-off before starting a match' });
  const b = body as { config?: unknown; playerIds?: unknown };
  const config = GameConfigSchema.safeParse(b?.config);
  if (!config.success) return json(res, 400, { error: config.error.message });

  const ids = Array.isArray(b?.playerIds) ? (b.playerIds as string[]) : [];
  if (ids.length === 0) return json(res, 400, { error: 'at least one player is required' });
  if (config.data.gameType === 'bobs27' && ids.length !== 1) return json(res, 400, { error: "Bob's 27 requires exactly one player" });

  const players = ids.map((id) => store.getProfile(id)).filter((p) => p !== null);
  if (players.length !== ids.length) return json(res, 400, { error: 'unknown profile id' });

  // Golf is always played off a handicap derived from past rounds; Gotcha and
  // Killer's are opt-in, signalled by the config actually carrying a
  // `handicaps` entry for someone. Either way, any gap is resolved here and
  // written into the match config, so the match stays reproducible from its
  // own record even after a player's handicap has moved on. X01's handicap is
  // just its ordinary `perPlayer.startScore` override -- rulesFor() already
  // falls back to the base start score for anyone left out, so it needs no
  // separate resolution step.
  let resolved: GameConfig = config.data;
  if (config.data.gameType === 'golf') {
    const data = config.data;
    resolved = {
      ...data,
      handicaps: Object.fromEntries(
        players.map((p) => [p.id, data.handicaps[p.id] ?? store.handicapFor(p.id, 'golf').handicap]),
      ),
    };
  } else if (config.data.gameType === 'gotcha' && Object.keys(config.data.handicaps).length > 0) {
    const data = config.data;
    resolved = {
      ...data,
      handicaps: Object.fromEntries(
        players.map((p) => [p.id, data.handicaps[p.id] ?? store.handicapFor(p.id, 'gotcha', data.target).handicap]),
      ),
    };
  } else if (config.data.gameType === 'killer' && Object.keys(config.data.handicaps).length > 0) {
    const data = config.data;
    resolved = {
      ...data,
      handicaps: Object.fromEntries(
        players.map((p) => [
          p.id,
          data.handicaps[p.id] ?? store.handicapFor(p.id, 'killer', data.startingLives).handicap,
        ]),
      ),
    };
  }

  const view = manager.start(
    resolved,
    players.map((p) => ({ id: p.id, name: p.name, color: p.color })),
  );
  json(res, 201, view);
});

route('POST', '/api/match/command', (_req, res, _p, body) => {
  if (manager.bullOff) return json(res, 409, { error: 'Finish or cancel the bull-off before changing the match' });
  const cmd = MatchCommandSchema.safeParse((body as { command?: unknown })?.command);
  if (!cmd.success) return json(res, 400, { error: cmd.error.message });
  const view = manager.apply(cmd.data);
  view ? json(res, 200, view) : json(res, 409, { error: 'no active match' });
});

/**
 * Virtual dartboard input. Forwarded to the bridge rather than applied here, so
 * simulated darts travel the same path real ones will.
 */
route('POST', '/api/simulate', async (_req, res, _p, body) => {
  const segment = SegmentSchema.safeParse((body as { segment?: unknown })?.segment);
  if (!segment.success) return json(res, 400, { error: 'expected { segment }' });
  const coords = CoordsSchema.safeParse((body as { coords?: unknown })?.coords);
  try {
    const upstream = await fetch(`${BRIDGE_HTTP}/inject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        segment: segment.data,
        coords: coords.success ? coords.data : null,
      }),
    });
    json(res, upstream.status, await upstream.json().catch(() => ({})));
  } catch (err) {
    json(res, 502, { error: `bridge unreachable: ${(err as Error).message}` });
  }
});

/** Add a player to the match already in progress. */
route('POST', '/api/match/players', (_req, res, _p, body) => {
  if (manager.view?.gameType === 'conquest') return json(res, 409, { error: 'Conquest homes are fixed; late joins are unavailable.' });
  if (manager.view?.gameType === 'bobs27') return json(res, 409, { error: "Bob's 27 is solo-only; late joins are unavailable." });
  const id = (body as { profileId?: unknown })?.profileId;
  if (typeof id !== 'string') return json(res, 400, { error: 'profileId is required' });
  const profile = store.getProfile(id);
  if (!profile) return json(res, 404, { error: 'unknown profile' });
  const view = manager.apply({
    type: 'ADD_PLAYER',
    player: { id: profile.id, name: profile.name, color: profile.color },
  });
  view ? json(res, 200, view) : json(res, 409, { error: 'no active match' });
});

route('DELETE', '/api/match/players/:profileId', (_req, res, params) => {
  const view = manager.apply({ type: 'REMOVE_PLAYER', playerId: params.profileId ?? '' });
  view ? json(res, 200, view) : json(res, 409, { error: 'no active match' });
});

// -- leaderboard ------------------------------------------------------------

/**
 * The table of every player, ranked over the current season.
 *
 * A season is a window on the command log, not a separate store: resetting the
 * leaderboard moves the timestamp it counts from, and nothing is deleted.
 */
route('GET', '/api/leaderboard', (_req, res) => json(res, 200, store.leaderboard()));

/**
 * Archive the current table and start a new one.
 *
 * Confirmed by the client, not here: this is not destructive -- every match
 * stays in the log -- but it does change what everyone sees on the front page.
 */
route('POST', '/api/leaderboard/reset', (_req, res, _p, body) => {
  const label = (body as { label?: unknown })?.label;
  json(res, 201, store.resetLeaderboard(typeof label === 'string' ? label : undefined));
});

route('GET', '/api/leaderboard/archives', (_req, res) => json(res, 200, store.listArchives()));

route('GET', '/api/leaderboard/archives/:id', (_req, res, params) => {
  const archive = store.getArchive(params.id ?? '');
  archive ? json(res, 200, archive) : json(res, 404, { error: 'no such archive' });
});

route('DELETE', '/api/leaderboard/archives/:id', (_req, res, params) => {
  const ok = store.deleteArchive(params.id ?? '');
  json(res, ok ? 204 : 404, ok ? {} : { error: 'no such archive' });
});

// -- bridge source ----------------------------------------------------------

/**
 * The desired source configuration lives here rather than in the bridge's
 * environment, so a choice made on the settings screen survives a restart of
 * either process. It is pushed to the bridge on every reconnect.
 */
function storedSourceConfig(): unknown {
  return managedSourceConfig(store.getSetting<unknown>('bridgeSource', null), process.env.MANAGED_DETECTOR_URL);
}

async function pushSourceToBridge(config: unknown): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${BRIDGE_HTTP}/source`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error ?? `bridge returned ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** Re-apply the stored configuration whenever the bridge comes back. */
async function syncSourceToBridge(): Promise<void> {
  const config = storedSourceConfig();
  if (!config) return;
  const result = await pushSourceToBridge(config);
  if (result.ok) console.log('[server] pushed stored source config to bridge');
  else console.warn(`[server] could not push source config: ${result.error}`);
}

route('GET', '/api/bridge/source', async (_req, res) => {
  try {
    const upstream = await fetch(`${BRIDGE_HTTP}/source`);
    const live = await upstream.json();
    json(res, 200, { ...(live as object), stored: storedSourceConfig() });
  } catch (err) {
    json(res, 502, { error: `bridge unreachable: ${(err as Error).message}` });
  }
});

route('PUT', '/api/bridge/source', async (_req, res, _p, body) => {
  const config = managedSourceConfig((body as { config?: unknown })?.config, process.env.MANAGED_DETECTOR_URL);
  if (!config || typeof config !== 'object') {
    return json(res, 400, { error: 'expected { config }' });
  }
  const result = await pushSourceToBridge(config);
  if (!result.ok) return json(res, 502, { error: result.error });
  // Only persist once the bridge has accepted it, so a rejected config does
  // not get replayed on every reconnect.
  store.setSetting('bridgeSource', config);
  json(res, 200, { ok: true, config });
});

/** Check a board is reachable before switching to it. */
route('POST', '/api/bridge/test', async (_req, res, _p, body) => {
  const { url, kind } = (body ?? {}) as { url?: unknown; kind?: unknown };
  if (typeof url !== 'string') return json(res, 400, { error: 'expected { url }' });
  if (kind !== undefined && kind !== 'native' && kind !== 'autodarts') {
    return json(res, 400, { error: 'unsupported connection-test source' });
  }
  try {
    const upstream = await fetch(`${BRIDGE_HTTP}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ url, kind }),
    });
    json(res, upstream.status, await upstream.json());
  } catch (err) {
    json(res, 502, { error: `bridge unreachable: ${(err as Error).message}` });
  }
});

// Diagnostic images are streamed separately from scoring events. Query strings
// only bust the browser cache; the proxy sends allowlisted paths to the bridge.
for (const path of ['/api/native/health', '/api/native/state', '/api/native/cameras/:id/frame', '/api/native/calibration/frame/:id', '/api/native/usb/devices']) {
  route('GET', path, (req, res) => proxyNative(req, res, BRIDGE_HTTP));
}
for (const path of [
  '/api/native/sim/throw', '/api/native/sim/takeout', '/api/native/sim/reset',
  '/api/native/render/configure', '/api/native/render/frames', '/api/native/render/reset',
  '/api/native/calibration/freeze', '/api/native/calibration/apply',
  '/api/native/usb/connect', '/api/native/usb/disconnect',
]) {
  route('POST', path, (req, res, _params, body) => proxyNative(req, res, BRIDGE_HTTP, body));
}

// -- board controls ---------------------------------------------------------

/**
 * Start, stop, reset and calibrate the board itself.
 *
 * The bridge dispatches to the active source's own control API. No game state
 * is touched on the way: stopping
 * detection stops darts arriving, it does not end the match.
 */
const BOARD_ACTIONS = ['start', 'stop', 'reset', 'calibrate'] as const;

route('GET', '/api/board/state', async (_req, res) => {
  try {
    const upstream = await fetch(`${BRIDGE_HTTP}/board/state`);
    // Always 200: whether the board answered is reported in the body, so the
    // client can tell "no board configured" from "board did not answer" from
    // "the bridge itself is down" -- three different things to say to a person.
    json(res, 200, {
      ...((await upstream.json()) as object),
      boardOnline: manager.isBoardOnline,
    });
  } catch (err) {
    json(res, 502, { ok: false, error: `bridge unreachable: ${(err as Error).message}` });
  }
});

route('POST', '/api/board/:action', async (_req, res, params) => {
  const action = params.action ?? '';
  if (!(BOARD_ACTIONS as readonly string[]).includes(action)) {
    return json(res, 404, { ok: false, error: `unknown board action "${action}"` });
  }
  try {
    const upstream = await fetch(`${BRIDGE_HTTP}/board/${action}`, { method: 'POST' });
    json(res, 200, await upstream.json());
  } catch (err) {
    json(res, 502, { ok: false, error: `bridge unreachable: ${(err as Error).message}` });
  }
});

// -- settings ---------------------------------------------------------------

/**
 * How loud the bust / knockback burst on the dartboard is.
 *
 * A setting rather than a constant because it is genuinely divisive: it is a
 * big motion on a screen people are staring at all evening.
 */
const EFFECT_LEVELS = ['full', 'subtle', 'off'] as const;
type EffectLevel = (typeof EFFECT_LEVELS)[number];

route('GET', '/api/settings', async (_req, res) => {
  let bridge: unknown = null;
  try {
    const upstream = await fetch(`${BRIDGE_HTTP}/source`, { signal: AbortSignal.timeout(2000) });
    bridge = await upstream.json();
  } catch {
    // The settings screen still works with the bridge down; it just cannot
    // show what the bridge is currently running.
  }
  json(res, 200, {
    celebrations: store.getSetting('celebrations', true),
    celebrationSeconds: store.getSetting('celebrationSeconds', 6),
    effects: store.getSetting('effects', 'full'),
    bridge,
    runtime: {
      bridgeWs: BRIDGE_WS,
      dbFile: DB_FILE,
      boardOnline: manager.isBoardOnline,
      detectorUrl: process.env.DETECTOR_URL ?? 'http://127.0.0.1:8091',
      managedDetector: Boolean(process.env.MANAGED_DETECTOR_URL),
    },
  });
});

route('PUT', '/api/settings', (_req, res, _p, body) => {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.celebrations === 'boolean') store.setSetting('celebrations', b.celebrations);
  if (typeof b.celebrationSeconds === 'number') {
    store.setSetting('celebrationSeconds', Math.min(30, Math.max(1, b.celebrationSeconds)));
  }
  // Only the three known intensities. Anything else is dropped rather than
  // stored, so the frontend never has to defend against a junk value.
  if (EFFECT_LEVELS.includes(b.effects as EffectLevel)) store.setSetting('effects', b.effects);
  json(res, 200, store.allSettings());
});

route('POST', '/api/recompute', (_req, res) => {
  const result = store.recomputeAll();
  // A rebuild only sees finished matches; re-apply anything earned in the match
  // still being played.
  manager.revalidateAchievements();
  json(res, 200, result);
});

// -- server -----------------------------------------------------------------

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    return res.end();
  }

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const match = r.pattern.exec(url.pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => {
      params[k] = decodeURIComponent(match[i + 1] ?? '');
    });
    const renderUpload = ['/api/native/render/configure', '/api/native/render/frames'].includes(url.pathname);
    const limit = renderUpload ? MAX_RENDER_BODY : (url.pathname === '/api/native/render/reset' || (url.pathname.startsWith('/api/native/calibration/') || url.pathname.startsWith('/api/native/usb/'))) ? 4096 : Infinity;
    const speechRequest = url.pathname === '/api/speech';
    const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req, speechRequest ? 2048 : limit);
    if (body === BODY_TOO_LARGE) return json(res, 413, { error: speechRequest ? 'Speech body too large' : 'render body too large' });
    if (body === null) return json(res, 400, { error: 'invalid JSON body' });
    try {
      await r.handler(req, res, params, body);
    } catch (err) {
      console.error('[server] handler failed:', err);
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    }
    return;
  }
  if (WEB_ROOT && (req.method === 'GET' || req.method === 'HEAD')) {
    const file = await resolveStatic(WEB_ROOT, url.pathname);
    if (file) return sendStatic(res, file, req.method === 'HEAD');
  }

  json(res, 404, { error: 'not found' });
});

/**
 * The addresses another device on the same network can reach us on.
 *
 * Logged on boot so "open it on your phone" does not require going and
 * finding the machine's IP by hand. Empty when bound to loopback only.
 */
function lanAddresses(): string[] {
  if (HOST !== '0.0.0.0' && HOST !== '::') return [];
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i!.address);
}

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (socket) => {
  clients.add(socket);
  socket.send(JSON.stringify({ type: 'view', view: manager.view } satisfies ServerEvent));
  socket.send(JSON.stringify({ type: 'bull-off', bullOff: manager.bullOff } satisfies ServerEvent));
  socket.on('close', () => clients.delete(socket));
});

server.listen(PORT, HOST, () => {
  console.log(`[server] listening on ${HOST}:${PORT}  db=${DB_FILE}`);
  if (WEB_ROOT) console.log(`[server] serving the scoreboard from ${WEB_ROOT}`);
  for (const address of lanAddresses()) {
    console.log(`[server] on this network: http://${address}:${PORT}`);
  }
  connectToBridge(BRIDGE_WS, (e) => manager.onBoardEvent(e), {
    onConnect: () => void syncSourceToBridge(),
  });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    console.log(`\n[server] ${signal}, shutting down`);
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
