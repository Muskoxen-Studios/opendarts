import { reactive, readonly } from 'vue';
import type { MatchView, Segment, DomainEvent, BullOffView, BullOffCommand } from '@darts/schema';
import { C, mmToSvg, segmentCentre } from './boardGeometry.ts';
import { planAudio, playAudio, stopAudio } from './audio.ts';

export interface Profile {
  id: string;
  name: string;
  color: string;
  avatar: string | null;
  email: string | null;
  phoneticName: string | null;
  createdAt: string;
}

export interface AchievementView {
  id: string;
  name: string;
  description: string;
  icon: string;
  tier: string | null;
  unlockedAt: string | null;
  progress: number;
  goal: number;
}

/**
 * Statistics types mirrored from @darts/stats.
 *
 * Deliberately re-declared rather than imported: the frontend depends on
 * @darts/schema and nothing else, and importing the stats package would pull
 * the whole engine into the browser bundle to gain a type.
 */
export interface HeatCell {
  number: number;
  ring: string;
  count: number;
}

export interface Heatmap {
  total: number;
  cells: HeatCell[];
  max: number;
  byNumber: Record<number, number>;
  maxByNumber: number;
  dots: Array<{ x: number; y: number; playerId: string }>;
  /** How many of the throws carried coordinates. */
  withCoords: number;
}

export interface GolfHoleResult {
  hole: number;
  par: number;
  strokes: number;
  points: number;
  holed: boolean;
}

export interface GolfHandicap {
  handicap: number;
  rounds: number;
  recent: Array<{
    matchId: string;
    endedAt: string | null;
    handicap: number;
    points: number;
    holesPlayed: number;
    parTarget: number;
    adjustment: number;
    handicapAfter: number;
  }>;
}

/** X01/Gotcha/Killer's opt-in handicap: a single suggested value plus how much history backs it. */
export interface ModeHandicap {
  handicap: number;
  matches: number;
  counted: number;
}

export interface PlayerReport {
  training?: { label: string; detail: Record<string, unknown> } | null;
  playerId: string;
  name: string;
  color: string;
  darts: number;
  score: number;
  legsWon: number;
  average3: number | null;
  first9Average: number | null;
  bestTurn: number | null;
  count180: number;
  count140plus: number;
  count100plus: number;
  bustedTurns: number;
  checkouts: Array<{ startScore: number; darts: number; finisher: string; from: number }>;
  highestCheckout: number;
  mpr: number | null;
  golf: {
    handicap: number;
    handicapAfter: number;
    handicapChange: number;
    parTarget: number;
    points: number;
    holes: GolfHoleResult[];
    holed: number;
    birdiesOrBetter: number;
  } | null;
  heatmap: Heatmap;
}

export interface MatchReport {
  matchId: string;
  gameType: string;
  winnerId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  conceded: boolean;
  legsPlayed: number;
  totalDarts: number;
  players: PlayerReport[];
  heatmap: Heatmap;
  winningTurn: {
    playerId: string;
    name: string;
    color: string;
    darts: Array<{ label: string; value: number; counted: number; coords: { x: number; y: number } | null }>;
  } | null;
}

/**
 * A row of the leaderboard. Mirrored from @darts/stats for the same reason the
 * heatmap types are: the frontend depends on @darts/schema and nothing else.
 */
export interface LeaderboardRow {
  rank: number;
  playerId: string;
  name: string;
  color: string;
  points: number;
  matchesPlayed: number;
  matchesWon: number;
  winRate: number | null;
  legsWon: number;
  dartsThrown: number;
  average3: number | null;
  first9Average: number | null;
  bestTurn: number | null;
  count180: number;
  count140plus: number;
  count100plus: number;
  checkoutsHit: number;
  checkoutRate: number | null;
  highestCheckout: number;
  bestLegDarts: number | null;
  bustedTurns: number;
  mpr: number | null;
  golfRounds: number;
  golfBestPoints: number | null;
  golfHandicap: number;
  golfBestCard: GolfHoleResult[] | null;
  currentStreak: number;
  longestStreak: number;
  lastPlayed: string | null;
  heatmap: Heatmap;
}

export interface Leaderboard {
  /** Where the current season starts; null means "everything on record". */
  since: string | null;
  generatedAt: string;
  matchesCounted: number;
  rows: LeaderboardRow[];
  heatmap: Heatmap;
}

/** The condensed row kept in an archive: no heatmap, no golf card. */
export type ArchivedRow = Omit<
  LeaderboardRow,
  | 'heatmap'
  | 'golfBestCard'
  | 'count140plus'
  | 'count100plus'
  | 'bestLegDarts'
  | 'currentStreak'
  | 'lastPlayed'
>;

export interface LeaderboardArchiveSummary {
  id: string;
  label: string;
  createdAt: string;
  from: string | null;
  to: string;
  matches: number;
}

export interface LeaderboardArchive extends LeaderboardArchiveSummary {
  rows: ArchivedRow[];
}

/**
 * The board's own state, straight from the Board Manager.
 *
 * `state` is whatever the board returned; `ok` is false when it could not be
 * reached at all, which is a different thing from a board that is merely
 * stopped.
 */
export interface BoardStateResult {
  ok: boolean;
  /** False when the bridge has no board at all -- simulator or replay source. */
  attached?: boolean;
  actions?: BoardAction[];
  error?: string;
  url?: string;
  boardOnline?: boolean;
  state?: {
    connected?: boolean;
    running?: boolean;
    status?: string;
    event?: string;
    numThrows?: number;
  } | null;
}

export type BoardAction = 'start' | 'stop' | 'reset' | 'calibrate';

export interface MatchSetupRecord {
  gameType: string;
  config: Record<string, unknown>;
  playerIds: string[];
}

export type SourceConfig =
  | { kind: 'simulator' }
  | { kind: 'native'; url: string }
  | { kind: 'autodarts'; url: string; debugMotion?: boolean }
  | { kind: 'replay'; file: string; speed?: number; loop?: boolean };

export interface BridgeStatus {
  config: SourceConfig;
  description: string;
  acceptsInjection: boolean;
  stored?: SourceConfig | null;
}

/** How loud the bust / knockback burst on the board is. */
export type EffectLevel = 'full' | 'subtle' | 'off';

export interface Settings {
  celebrations: boolean;
  celebrationSeconds: number;
  effects: EffectLevel;
  /** Null when the bridge cannot be reached. */
  bridge: BridgeStatus | null;
  runtime: {
    bridgeWs: string;
    dbFile: string;
    boardOnline: boolean;
    detectorUrl: string;
    managedDetector: boolean;
  };
}

export interface Celebration {
  key: number;
  playerId: string;
  playerName: string;
  playerColor: string;
  id: string;
  name: string;
  description: string;
  icon: string;
  tier: string | null;
}

/**
 * A burst on the dartboard, fired by a bust or a Gotcha knockback.
 *
 * `key` is what makes a repeat replay: two busts in a row are two separate
 * events, and re-keying the overlay restarts its animations. `origin` is in
 * the Dartboard's own SVG units so the burst starts under the dart that
 * caused it, and is null when that dart carried no coordinates.
 *
 * `title` and `body` ride along with the burst rather than going to a toast:
 * the news and the animation belong to the same moment, and eyes are on the
 * board when it happens, not on the corner of the screen.
 */
export interface BoardEffect {
  key: number;
  kind: 'bust' | 'gotcha' | 'mine' | 'blast' | 'defuse';
  color: string;
  origin: { x: number; y: number } | null;
  title: string;
  body: string;
}

export interface Toast {
  id: number;
  title: string;
  body: string;
  icon: string;
}

interface State {
  bullOff: BullOffView | null;
  completedReport: MatchReport | null;
  view: MatchView | null;
  profiles: Profile[];
  boardOnline: boolean;
  /** The board's own status word, e.g. "Throw" or "Takeout". Null when unknown. */
  boardStatus: string | null;
  boardRunning: boolean;
  /** The board has sat on "Takeout in progress" suspiciously long. */
  takeoutStuck: boolean;
  connected: boolean;
  toasts: Toast[];
  lastError: string | null;
  /** Front of the celebration queue; the rest wait their turn. */
  celebration: Celebration | null;
  celebrationQueue: Celebration[];
  celebrationsEnabled: boolean;
  celebrationSeconds: number;
  effects: EffectLevel;
  boardEffect: BoardEffect | null;
}

const state = reactive<State>({
  bullOff: null,
  completedReport: null,
  view: null,
  profiles: [],
  boardOnline: false,
  boardStatus: null,
  boardRunning: false,
  takeoutStuck: false,
  connected: false,
  toasts: [],
  lastError: null,
  celebration: null,
  celebrationQueue: [],
  celebrationsEnabled: true,
  celebrationSeconds: 6,
  effects: 'full',
  boardEffect: null,
});

let toastId = 0;
let celebrationKey = 0;
let celebrationTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Celebrations are queued rather than stacked. A nine-darter can unlock several
 * at once, and showing them on top of each other would mean seeing none of them.
 */
function enqueueCelebration(c: Omit<Celebration, 'key'>): void {
  const entry: Celebration = { ...c, key: celebrationKey++ };
  if (state.celebration === null) showCelebration(entry);
  else state.celebrationQueue.push(entry);
}

function showCelebration(c: Celebration): void {
  state.celebration = c;
  if (celebrationTimer) clearTimeout(celebrationTimer);
  celebrationTimer = setTimeout(dismissCelebration, state.celebrationSeconds * 1000);
}

/**
 * Drop a celebration for an achievement that has just been withdrawn.
 *
 * Undoing a dart immediately after it unlocked something is a normal
 * correction, and leaving the celebration on screen would be actively
 * misleading -- so pull it, whether it is showing or still queued.
 */
function retractCelebration(achievementIds: string[]): void {
  const ids = new Set(achievementIds);
  for (let i = state.celebrationQueue.length - 1; i >= 0; i--) {
    if (ids.has(state.celebrationQueue[i]!.id)) state.celebrationQueue.splice(i, 1);
  }
  if (state.celebration && ids.has(state.celebration.id)) dismissCelebration();
}

export function dismissStuckTakeout(): void {
  state.takeoutStuck = false;
}

export function dismissCelebration(): void {
  if (celebrationTimer) clearTimeout(celebrationTimer);
  celebrationTimer = null;
  const next = state.celebrationQueue.shift();
  if (next) showCelebration(next);
  else state.celebration = null;
}

export function pushToast(title: string, body: string, icon = '\u{1F3AF}'): void {
  const toast: Toast = { id: toastId++, title, body, icon };
  state.toasts.push(toast);
  setTimeout(() => {
    const i = state.toasts.findIndex((t) => t.id === toast.id);
    if (i >= 0) state.toasts.splice(i, 1);
  }, 6000);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    state.lastError = (body as { error?: string }).error ?? res.statusText;
    throw new Error(state.lastError);
  }
  state.lastError = null;
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

export const api = {
  async startBullOff(playerIds: string[]): Promise<void> {
    const result = await request<BullOffView>('/api/bull-off', { method: 'POST', body: JSON.stringify({ playerIds }) });
    if (!state.bullOff || state.bullOff.id === result.id && state.bullOff.revision <= result.revision) state.bullOff = result;
  },
  async bullOffCommand(id: string, command: BullOffCommand): Promise<string[] | undefined> {
    const result = await request<{ bullOff: BullOffView | null; playerIds?: string[] }>(`/api/bull-off/${encodeURIComponent(id)}/command`, { method: 'POST', body: JSON.stringify(command) });
    const current = state.bullOff;
    const next = result.bullOff;
    // HTTP replies can arrive after a newer board update or session cancellation.
    if (!next) {
      if (current?.id === id) state.bullOff = null;
    } else if (current && (current.id === id || current.id === next.id)) {
      if (current.id !== next.id || next.revision >= current.revision) state.bullOff = next;
    }
    return result.playerIds;
  },
  async loadProfiles(): Promise<void> {
    state.profiles = await request<Profile[]>('/api/profiles');
  },
  createProfile(name: string, color: string): Promise<Profile> {
    return request<Profile>('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name, color }),
    });
  },
  updateProfile(id: string, patch: { name?: string; color?: string; email?: string | null; phoneticName?: string | null }): Promise<Profile> {
    return request<Profile>(`/api/profiles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },
  deleteProfile(id: string): Promise<void> {
    return request<void>(`/api/profiles/${id}`, { method: 'DELETE' });
  },
  achievements(profileId: string): Promise<AchievementView[]> {
    return request<AchievementView[]>(`/api/profiles/${profileId}/achievements`);
  },
  stats(profileId: string): Promise<Record<string, unknown>> {
    return request<Record<string, unknown>>(`/api/profiles/${profileId}/stats`);
  },
  startMatch(config: unknown, playerIds: string[]): Promise<MatchView> {
    return request<MatchView>('/api/matches', {
      method: 'POST',
      body: JSON.stringify({ config, playerIds }),
    });
  },
  command(command: unknown): Promise<MatchView> {
    return request<MatchView>('/api/match/command', {
      method: 'POST',
      body: JSON.stringify({ command }),
    });
  },
  /**
   * Virtual dartboard input; travels through the bridge like a real dart.
   *
   * Coordinates are optional and only the virtual board has them. Real darts
   * still arrive without, so nothing may depend on their presence.
   */
  async simulate(segment: Segment, coords?: { x: number; y: number } | null): Promise<unknown> {
    const source = await api.bridgeSource();
    if (source.config.kind === 'native' || source.acceptsInjection !== true) {
      throw new Error('This source does not accept injected darts. For native synthetic images, use Settings → camera diagnostics.');
    }
    return request('/api/simulate', {
      method: 'POST',
      body: JSON.stringify({ segment, coords: coords ?? null }),
    });
  },

  // -- history --------------------------------------------------------------

  /** Everything the post-match overview shows. `last` is a valid match id. */
  matchReport(matchId: string): Promise<MatchReport> {
    return request<MatchReport>(`/api/matches/${matchId}/report`);
  },
  /** The config and roster of a past match, so it can be set up again. */
  matchSetup(matchId: string): Promise<MatchSetupRecord> {
    return request<MatchSetupRecord>(`/api/matches/${matchId}/setup`);
  },
  heatmap(profileId: string): Promise<Heatmap> {
    return request<Heatmap>(`/api/profiles/${profileId}/heatmap`);
  },
  /** Golf's own handicap; use `modeHandicap` for X01/Gotcha/Killer's opt-in one. */
  handicap(profileId: string, gameType: 'golf' = 'golf'): Promise<GolfHandicap> {
    return request<GolfHandicap>(`/api/profiles/${profileId}/handicap/${gameType}`);
  },
  modeHandicap(profileId: string, gameType: 'x01' | 'gotcha' | 'killer', base: number): Promise<ModeHandicap> {
    return request<ModeHandicap>(`/api/profiles/${profileId}/handicap/${gameType}?base=${base}`);
  },

  // -- roster changes during a match ---------------------------------------
  addPlayerToMatch(profileId: string): Promise<MatchView> {
    return request<MatchView>('/api/match/players', {
      method: 'POST',
      body: JSON.stringify({ profileId }),
    });
  },
  removePlayerFromMatch(profileId: string): Promise<MatchView> {
    return request<MatchView>(`/api/match/players/${profileId}`, { method: 'DELETE' });
  },

  /** Remove an achievement. It can be earned again; the log is what decides. */
  deleteAchievement(profileId: string, achievementId: string): Promise<unknown> {
    return request(`/api/profiles/${profileId}/achievements/${achievementId}`, {
      method: 'DELETE',
    });
  },

  // -- leaderboard ----------------------------------------------------------

  leaderboard(): Promise<Leaderboard> {
    return request<Leaderboard>('/api/leaderboard');
  },
  /** Archive the current table and start a new one. Nothing is deleted. */
  resetLeaderboard(label?: string): Promise<LeaderboardArchive> {
    return request<LeaderboardArchive>('/api/leaderboard/reset', {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
  },
  leaderboardArchives(): Promise<LeaderboardArchiveSummary[]> {
    return request<LeaderboardArchiveSummary[]>('/api/leaderboard/archives');
  },
  leaderboardArchive(id: string): Promise<LeaderboardArchive> {
    return request<LeaderboardArchive>(`/api/leaderboard/archives/${id}`);
  },
  deleteLeaderboardArchive(id: string): Promise<void> {
    return request<void>(`/api/leaderboard/archives/${id}`, { method: 'DELETE' });
  },

  // -- the board itself -----------------------------------------------------

  boardState(): Promise<BoardStateResult> {
    return request<BoardStateResult>('/api/board/state');
  },
  /** Start/stop detection, reset the throw counter, or auto-calibrate. */
  boardAction(action: BoardAction): Promise<BoardStateResult & { action: BoardAction }> {
    return request(`/api/board/${action}`, { method: 'POST' });
  },

  // -- settings -------------------------------------------------------------
  async settings(): Promise<Settings> {
    const s = await request<Settings>('/api/settings');
    state.celebrationsEnabled = s.celebrations;
    state.celebrationSeconds = s.celebrationSeconds;
    state.effects = s.effects ?? 'full';
    return s;
  },
  saveSettings(patch: Partial<Settings>): Promise<unknown> {
    return request('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
  },
  recompute(): Promise<{ matches: number; profiles: number; unlocked: number }> {
    return request('/api/recompute', { method: 'POST' });
  },

  // -- bridge source --------------------------------------------------------
  bridgeSource(): Promise<BridgeStatus> {
    return request<BridgeStatus>('/api/bridge/source');
  },
  setBridgeSource(config: SourceConfig): Promise<{ ok: boolean }> {
    return request('/api/bridge/source', {
      method: 'PUT',
      body: JSON.stringify({ config }),
    });
  },
  testBoard(url: string, kind: 'autodarts' | 'native' = 'autodarts'): Promise<{ ok: boolean; version?: string | null; latencyMs?: number; error?: string }> {
    return request('/api/bridge/test', { method: 'POST', body: JSON.stringify(kind === 'native' ? { kind, url } : { url }) });
  },
  nativeRenderConfigure(body: import('./nativeDetector.ts').RenderConfiguration, signal?: AbortSignal): Promise<{ ok: boolean; session: string; error?: string }> {
    return request('/api/native/render/configure', { method: 'POST', body: JSON.stringify(body), signal });
  },
  nativeRenderFrames(body: import('./nativeDetector.ts').RenderFrameBatch, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    return request('/api/native/render/frames', { method: 'POST', body: JSON.stringify(body), signal });
  },
  nativeHealth(signal?: AbortSignal): Promise<unknown> {
    return request('/api/native/health', { signal });
  },
  nativeState(signal?: AbortSignal): Promise<unknown> {
    return request('/api/native/state', { signal });
  },
  nativeSim(action: 'throw' | 'takeout' | 'reset', body: { x_mm: number; y_mm: number } | { count?: number }, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    return request(`/api/native/sim/${action}`, { method: 'POST', body: JSON.stringify(body), signal });
  },
};

export function connect(): void {
  let audioEvents: DomainEvent[] = [];
  let receivedView = false;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    state.connected = true;
  };

  ws.onclose = () => {
    audioEvents = [];
    stopAudio();
    state.connected = false;
    setTimeout(connect, 1500);
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data as string);
    switch (msg.type) {
      case 'profile.updated': {
        const index = state.profiles.findIndex(p => p.id === msg.profile.id);
        if (index >= 0) state.profiles[index] = msg.profile;
        break;
      }
      case 'bull-off': state.bullOff = msg.bullOff; break;
      case 'match.report':
        state.completedReport = msg.report;
        break;
      case 'view': {
        const old = state.view;
        const next = msg.view as MatchView | null;
        const last = old?.recent.at(-1);
        if (old && (!next || old.matchId !== next.matchId || (last && (
          !next.recent.some((dart) => dart.id === last.id) ||
          (next.recent.at(-1)?.id === last.id && next.recent.at(-1)?.label !== last.label)
        )))) {
          clearBoardEffect();
          stopAudio();
        }
        playAudio(planAudio(receivedView ? old : null, next, audioEvents, state.profiles));
        receivedView = true;
        audioEvents = [];
        state.view = next;
        break;
      }
      case 'board':
        if (msg.event?.type === 'board.connected' || msg.event?.type === 'board.heartbeat') {
          state.boardOnline = true;
        }
        if (msg.event?.type === 'board.disconnected') {
          state.boardOnline = false;
          // The status word came from a board we can no longer hear from, so
          // it says nothing about the board now. Clear it rather than leave a
          // stale "Throw" on screen next to an offline indicator.
          state.boardStatus = null;
          state.boardRunning = false;
        }
        if (msg.event?.type === 'takeout.stuck') state.takeoutStuck = true;
        if (
          msg.event?.type === 'takeout.completed' ||
          msg.event?.type === 'throw.detected' ||
          msg.event?.type === 'board.disconnected' ||
          (msg.event?.type === 'board.status' && msg.event.status !== 'Takeout in progress')
        ) {
          state.takeoutStuck = false;
        }
        if (msg.event?.type === 'board.status') {
          state.boardStatus = msg.event.status ?? null;
          state.boardRunning = Boolean(msg.event.running);
        }
        break;
      case 'achievements.unlocked': {
        const color =
          state.view?.players.find((p) => p.playerId === msg.playerId)?.color ?? '#4f8ef7';
        for (const a of msg.achievements ?? []) {
          if (state.celebrationsEnabled) {
            enqueueCelebration({
              playerId: msg.playerId,
              playerName: msg.playerName,
              playerColor: color,
              id: a.id,
              name: a.name,
              description: a.description,
              icon: a.icon,
              tier: a.tier ?? null,
            });
          } else {
            pushToast(`${a.icon} ${a.name}`, `${msg.playerName} — ${a.description}`, '\u{1F3C6}');
          }
        }
        break;
      }
      case 'achievements.withdrawn': {
        const ids = (msg.achievementIds ?? []) as string[];
        retractCelebration(ids);
        for (const id of ids) {
          pushToast('Achievement withdrawn', `${msg.playerName}: ${id} — the throw was undone`, '\u{21A9}');
        }
        break;
      }
      case 'domain':
        audioEvents.push(...(msg.events ?? []));
        for (const e of msg.events ?? []) announce(e);
        break;
      default:
        break;
    }
  };
}

function announce(event: DomainEvent): void {
  if (event.type === 'player.busted') {
    fireBoardEffect('bust', String(event.playerId ?? ''), 'Bust', String(event.reason ?? ''));
  }
  if (event.type === 'gotcha.knockback') {
    // The victim's colour, not the thrower's: the victim is what exploded.
    const victimId = String(event.victimPlayerId ?? '');
    const victim = state.view?.players.find((p) => p.playerId === victimId)?.name ?? 'Knocked back';
    fireBoardEffect('gotcha', victimId, 'Gotcha!', `${victim}: ${event.from} \u2192 ${event.to}`);
  }
  if (event.type === 'minefield.exploded' || event.type === 'minefield.defused') {
    const origin = event.coords ? mmToSvg(event.coords) : segmentCentre(event.segment);
    if (event.type === 'minefield.defused') {
      fireBoardEffect('defuse', event.playerId, 'Defused!', `${event.number === 25 ? 'Bull' : event.number} ${event.rearmed ? 'is armed again (0 HP)' : 'is safe again'}`, { origin, color: '#5cdfac' });
    } else {
      const title = event.hazard === 'blast' ? 'Blast zone!' : 'Boom!';
      const body = event.resetsScore ? (event.value === 0 ? 'Score unchanged' : 'Score reset to 0') : `${event.value} points`;
      fireBoardEffect(event.hazard, event.playerId, title, body, { origin, color: event.hazard === 'blast' ? '#ffb347' : '#ff425e' });
    }
  }
  if (event.type === 'leg.won') pushToast('Leg won', `in ${event.darts} darts`, '\u{1F3AF}');
}

let effectKey = 0;
let effectTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * How long the overlay stays up. Longer than the burst itself, because the
 * label under it carries the reason ("bust: 3 left") and has to be readable.
 */
const EFFECT_MS = 2600;

function clearBoardEffect(): void {
  if (effectTimer) clearTimeout(effectTimer);
  effectTimer = null;
  state.boardEffect = null;
}

/**
 * Blow up the board.
 *
 * The burst starts under the dart that caused it when that dart carried
 * coordinates, and at the bull otherwise -- board-sourced darts only started
 * carrying them recently, and a burst in the middle still reads fine.
 *
 * The reason text rides on the overlay itself, so this fires even with the
 * burst turned off -- the news must not disappear with the animation.
 */
function fireBoardEffect(
  kind: BoardEffect['kind'],
  playerId: string,
  title: string,
  body: string,
  effect?: { origin: { x: number; y: number }; color: string },
): void {
  const color = effect?.color ?? state.view?.players.find((p) => p.playerId === playerId)?.color ?? '#d8453f';
  const last = state.view?.turn.throws.at(-1);
  const origin = effect?.origin ?? (last?.coords ? mmToSvg(last.coords) : { x: C, y: C });

  state.boardEffect = { key: effectKey++, kind, color, origin, title, body };
  if (effectTimer) clearTimeout(effectTimer);
  effectTimer = setTimeout(() => {
    state.boardEffect = null;
    effectTimer = null;
  }, EFFECT_MS);
}

export const store = readonly(state);
export const mutableState = state;
