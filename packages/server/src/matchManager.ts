import { Match } from '@darts/engine';
import { randomUUID } from 'node:crypto';
import { BullOff } from './bullOff.ts';
import {
  analyzeMatch,
  MatchAnalyzer,
  CATALOGUE,
  computeCareer,
  evaluateMatch,
  summarizeMatch,
  type MatchAnalysis,
  type MatchRecord,
  type MatchReport,
} from '@darts/stats';
import type {
  BoardEvent,
  BullOffCommand,
  BullOffView,
  DomainEvent,
  GameConfig,
  MatchCommand,
  MatchView,
  Player,
} from '@darts/schema';
import type { Profile, Store } from './store.ts';

export type ServerEvent =
  | { type: 'profile.updated'; profile: Profile }
  | { type: 'bull-off'; bullOff: BullOffView | null }
  | { type: 'match.report'; report: MatchReport }
  | { type: 'view'; view: MatchView | null }
  | { type: 'domain'; events: DomainEvent[] }
  | { type: 'board'; event: BoardEvent }
  | {
      type: 'achievements.unlocked';
      playerId: string;
      playerName: string;
      achievements: Array<{
        id: string;
        name: string;
        description: string;
        icon: string;
        tier: string | null;
      }>;
    }
  | {
      /** An unlock the command log no longer supports, after an undo or correction. */
      type: 'achievements.withdrawn';
      playerId: string;
      playerName: string;
      achievementIds: string[];
    };

export class MatchManager {
  private store: Store;
  private broadcast: (e: ServerEvent) => void;
  private resetBoard: (() => void) | undefined;
  private match: Match | null = null;
  private matchId: string | null = null;
  private liveAnalyzer: MatchAnalyzer | null = null;
  /** Latest board status, surfaced to the UI as a connection indicator. */
  private boardOnline = false;
  private bullOffSession: BullOff | null = null;

  get bullOff(): BullOffView | null { return this.bullOffSession?.view ?? null; }

  startBullOff(players: Player[]): BullOffView {
    if (this.bullOffSession) throw new Error('A bull-off is already open');
    this.bullOffSession = new BullOff(randomUUID(), players);
    this.resetBoard?.();
    this.broadcast({ type: 'bull-off', bullOff: this.bullOff });
    return this.bullOff!;
  }

  commandBullOff(id: string, command: BullOffCommand): { bullOff: BullOffView | null; playerIds?: string[] } {
    const session = this.bullOffSession;
    if (!session || session.view.id !== id) throw new Error('This bull-off is no longer open');
    let playerIds: string[] | undefined;
    switch (command.type) {
      case 'CANCEL': this.bullOffSession = null; this.resetBoard?.(); break;
      case 'FINISH':
        if (!session.view.complete) throw new Error('Complete the bull-off before applying the order');
        playerIds = session.view.groups.flat();
        this.bullOffSession = null;
        this.resetBoard?.();
        break;
      case 'NEXT': if (session.next()) this.resetBoard?.(); break;
      case 'UNDO': session.undo(); this.resetBoard?.(); break;
      case 'RESTART':
        this.bullOffSession = new BullOff(randomUUID(), session.view.players);
        this.resetBoard?.();
        break;
      case 'MEASURE':
        if (session.measure(command.distanceMm)) session.next();
        break;
    }
    this.broadcast({ type: 'bull-off', bullOff: this.bullOff });
    return { bullOff: this.bullOff, ...(playerIds ? { playerIds } : {}) };
  }

  /**
   * Analyses of every finished match, cached so live achievement checks after
   * each dart do not re-read and re-replay the whole history from SQLite.
   */
  private finishedAnalyses: MatchAnalysis[] = [];
  /** Achievements already announced during the current match, per player. */
  private announced = new Map<string, Set<string>>();
  /**
   * Achievements each player already held when this match started.
   *
   * Anything in here was earned by earlier, finished matches, so undoing a dart
   * in the current match must never take it away.
   */
  private heldAtMatchStart = new Map<string, Set<string>>();

  /**
   * @param resetBoard Asks the board to zero its throw counter. Called when a
   *   dart shows up while the previous turn is still held for takeout -- see
   *   `onBoardEvent`. Optional: only a real board has a counter to reset.
   */
  constructor(
    store: Store,
    broadcast: (e: ServerEvent) => void,
    resetBoard?: () => void,
  ) {
    this.store = store;
    this.broadcast = broadcast;
    this.resetBoard = resetBoard;
    this.refreshHistory();
  }

  /**
   * Re-apply the live match's achievements after a rebuild.
   *
   * A rebuild recomputes from finished matches only, so it does not know about
   * the match currently being played. Without this, pressing "rebuild" mid-leg
   * would clear an achievement that was legitimately earned minutes earlier.
   */
  revalidateAchievements(): void {
    this.heldAtMatchStart.clear();
    if (!this.match) return;
    for (const p of this.match.view.players) this.snapshotHeld(p.playerId);
    this.checkLiveAchievements();
  }

  /**
   * Forget that an achievement was announced this match, so it can be awarded
   * -- and celebrated -- again. Used after a player deletes one by hand.
   */
  forgetAnnounced(playerId: string, achievementId: string): void {
    this.announced.get(playerId)?.delete(achievementId);
  }

  private refreshHistory(): void {
    this.finishedAnalyses = this.store.loadFinishedMatches().map(analyzeMatch);
  }

  /** Record what a player already held, so this match can only add to it. */
  private snapshotHeld(playerId: string): Set<string> {
    const existing = this.heldAtMatchStart.get(playerId);
    if (existing) return existing;
    const held = new Set(
      this.store
        .readAchievements(playerId)
        .filter((a) => a.unlockedAt !== null)
        .map((a) => a.achievementId),
    );
    this.heldAtMatchStart.set(playerId, held);
    return held;
  }

  get view(): MatchView | null {
    return this.match?.view ?? null;
  }

  get isBoardOnline(): boolean {
    return this.boardOnline;
  }

  start(config: GameConfig, players: Player[]): MatchView {
    if (this.bullOffSession) throw new Error('Finish or cancel the bull-off before starting a match');
    if (config.gameType === 'bobs27' && players.length !== 1) throw new Error("Bob's 27 requires exactly one player");
    // Close anything still open. Unlock state is derived from finished matches,
    // so an abandoned match left open would have its achievements wiped by the
    // next rebuild -- it counts as played, with no winner.
    this.abandonCurrent();

    const id = this.store.createMatch(config.gameType, config, players);
    this.matchId = id;
    this.match = new Match(id, players, config);
    this.liveAnalyzer = new MatchAnalyzer({
      matchId: id, gameType: config.gameType, config, players, commands: [], endedAt: null,
    });
    this.announced.clear();
    this.heldAtMatchStart.clear();
    for (const p of players) this.snapshotHeld(p.id);
    this.apply({ type: 'START' });
    return this.match.view;
  }

  /** Close an unfinished match so its history still counts. */
  private abandonCurrent(): void {
    if (this.matchId && this.match && !this.match.finished) {
      this.store.finishMatch(this.matchId, null);
      this.refreshHistory();
    }
  }

  /** Restore an interrupted match from its persisted command log. */
  resume(matchId: string): MatchView | null {
    const record = this.store.loadMatchRecord(matchId);
    if (!record) return null;
    this.matchId = matchId;
    this.match = Match.fromLog(matchId, record.players, record.config, record.commands);
    this.liveAnalyzer = new MatchAnalyzer(record);
    this.announced.clear();
    this.heldAtMatchStart.clear();
    for (const p of this.match.view.players) this.snapshotHeld(p.playerId);
    this.broadcast({ type: 'view', view: this.match.view });
    return this.match.view;
  }

  apply(cmd: MatchCommand): MatchView | null {
    if (this.bullOffSession) return this.view;
    if (!this.match || !this.matchId) return null;

    const wasFinished = this.match.finished;
    const events = this.match.apply(cmd);

    if (cmd.type === 'UNDO' || cmd.type === 'CORRECT_THROW') {
      // Historical edits replace the durable log and invalidate its projection.
      this.store.replaceCommands(this.matchId, this.match.log);
      this.liveAnalyzer = new MatchAnalyzer(this.liveRecord()!);
    } else {
      // Match normalises dart values before logging. Persist and project that
      // exact command, without revisiting any of the previous commands.
      const log = this.match.log;
      const appended = log[log.length - 1]!;
      this.store.appendCommand(this.matchId, log.length - 1, appended);
      this.liveAnalyzer!.append(appended);
    }

    if (events.length > 0) this.broadcast({ type: 'domain', events });
    this.broadcast({ type: 'view', view: this.match.view });

    // Check achievements after every command so an unlock is celebrated the
    // moment it happens, rather than being held back until the match ends.
    if (!wasFinished && this.match.finished) this.finalize();
    else if (!this.match.finished) this.checkLiveAchievements();
    return this.match.view;
  }

  /** A record for the match as it currently stands, for mid-match analysis. */
  private liveRecord(): MatchRecord | null {
    if (!this.match || !this.matchId) return null;
    return {
      matchId: this.matchId,
      gameType: this.match.config.gameType,
      config: this.match.config,
      // The initial roster: any later joins and departures are in the log.
      players: this.match.players,
      commands: [...this.match.log],
      endedAt: null,
    };
  }

  /**
   * Reconcile achievements against the match as it currently stands.
   *
   * This runs after every command and works in BOTH directions. An unlock is a
   * projection of the command log, so when a dart is undone or corrected and
   * the achievement is no longer earned, it has to be withdrawn again --
   * otherwise undo would leave a permanent reward behind, and players could
   * farm achievements by throwing and undoing.
   *
   * Achievements held before this match started are never touched.
   */
  private checkLiveAchievements(): void {
    if (!this.match || !this.liveAnalyzer) return;

    const analysis = this.liveAnalyzer.analysis;
    const history = [...this.finishedAnalyses.filter((a) => a.matchId !== this.matchId), analysis];

    for (const player of this.match.view.players) {
      const id = player.playerId;
      const held = this.snapshotHeld(id);
      const seen = this.announced.get(id) ?? new Set<string>();
      const current = new Map(this.store.readAchievements(id).map((a) => [a.achievementId, a]));
      const career = computeCareer(id, history);
      const now = new Date().toISOString();

      const earned = new Set<string>();
      const celebrate: Array<{
        id: string;
        name: string;
        description: string;
        icon: string;
        tier: string | null;
      }> = [];
      /** Rows this match owns: unlock state is ours to set, either way. */
      const unlockRows: Array<{
        achievementId: string;
        unlockedAt: string | null;
        progress: number;
        goal: number;
      }> = [];
      /** Rows held from earlier matches: progress only, never unlock state. */
      const progressRows: Array<{ achievementId: string; progress: number; goal: number }> = [];

      for (const achievement of CATALOGUE) {
        const result = achievement.evaluate({ playerId: id, match: analysis, career });
        const progress = result.progress ?? (result.unlocked ? 1 : 0);
        const goal = result.goal ?? achievement.goal ?? 1;

        // Held before this match started: not ours to award or take away.
        if (held.has(achievement.id)) {
          progressRows.push({ achievementId: achievement.id, progress, goal });
          continue;
        }

        if (result.unlocked) {
          earned.add(achievement.id);
          unlockRows.push({
            achievementId: achievement.id,
            // Keep the moment it was first earned, not the latest dart.
            unlockedAt: current.get(achievement.id)?.unlockedAt ?? now,
            progress,
            goal,
          });
          if (!seen.has(achievement.id)) {
            celebrate.push({
              id: achievement.id,
              name: achievement.name,
              description: achievement.description,
              icon: achievement.icon,
              tier: achievement.tier ?? null,
            });
          }
        } else {
          // Explicitly not earned. Writing the row keeps progress bars moving
          // during the match, and withdraws anything an undo invalidated.
          unlockRows.push({ achievementId: achievement.id, unlockedAt: null, progress, goal });
        }
      }

      // Awarded during this match but no longer supported by the log.
      const withdrawn = [...seen].filter((a) => !earned.has(a));
      for (const achievementId of withdrawn) seen.delete(achievementId);
      for (const a of celebrate) seen.add(a.id);
      this.announced.set(id, seen);

      if (unlockRows.length > 0) this.store.writeAchievements(id, unlockRows);
      if (progressRows.length > 0) this.store.writeProgress(id, progressRows);

      if (celebrate.length > 0) {
        this.broadcast({
          type: 'achievements.unlocked',
          playerId: id,
          playerName: player.name,
          achievements: celebrate,
        });
      }

      if (withdrawn.length > 0) {
        this.broadcast({
          type: 'achievements.withdrawn',
          playerId: id,
          playerName: player.name,
          achievementIds: withdrawn,
        });
      }
    }
  }

  onBoardEvent(event: BoardEvent): void {
    if (this.bullOffSession && (event.type === 'throw.detected' || event.type === 'takeout.completed')) {
      const session = this.bullOffSession;
      if (event.type === 'throw.detected') {
        if (session.record(event.throw) && event.throw.source !== 'board') session.next();
      } else if (session.next() && event.inferred) this.resetBoard?.();
      this.broadcast({ type: 'board', event });
      this.broadcast({ type: 'bull-off', bullOff: this.bullOff });
      return;
    }
    switch (event.type) {
      case 'board.connected':
      case 'board.heartbeat':
        this.boardOnline = true;
        break;
      case 'board.disconnected':
        this.boardOnline = false;
        break;
      case 'throw.detected': {
        this.broadcast({ type: 'board', event });
        // A board dart while the last turn is still held means the takeout
        // happened but the board never said so (it sticks on "Takeout in
        // progress"). The engine would drop the dart, so treat it as proof the
        // darts are out: hand over, score it for the next player, and zero the
        // board's counter so it does not carry the old darts forward. Sources
        // with image-observed occupancy opt out: an extra dart alone cannot
        // establish that the previous darts were removed.
        if (this.view?.awaitingTakeout && event.throw.source === 'board') {
          // Do not log ignored throws: projections and recent-player attribution
          // assume every persisted THROW has a matching throw.recorded event.
          if (event.allowTakeoutInference === false) return;
          this.apply({ type: 'ADVANCE_TURN' });
          this.resetBoard?.();
        }
        const view = this.apply({ type: 'THROW', throw: event.throw });
        // A real board holds the finished turn until the darts are physically
        // pulled out (see BaseState.turnEnded), so players get a moment to
        // check the detection was right before the highlight moves on. The
        // simulator and manual entry have no physical takeout to wait for, so
        // release the hold at once -- same as today's instant handover.
        if (view?.awaitingTakeout && event.throw.source !== 'board') {
          this.apply({ type: 'ADVANCE_TURN' });
        }
        return;
      }
      case 'takeout.completed': {
        // A takeout is physical proof the turn is over. Usually the turn is
        // already held (`awaitingTakeout`) and this just releases it -- but a
        // dart that misses the board entirely is never detected, so the engine
        // still thinks darts are owed and ADVANCE_TURN would be a no-op,
        // stranding the turn until someone pressed "End turn". End it instead.
        const view = this.view;
        if (view?.awaitingTakeout) {
          this.apply({ type: 'ADVANCE_TURN' });
        } else if (view?.status === 'playing' && view.turn.throws.length > 0) {
          this.apply({ type: 'NEXT_PLAYER' });
        }
        // With nothing thrown there is no turn to end: a stray takeout at a
        // fresh oche must not skip a player.
        // An inferred takeout means the board is stuck with stale darts in it.
        if (event.inferred) this.resetBoard?.();
        this.broadcast({ type: 'board', event });
        return;
      }
      default:
        break;
    }
    this.broadcast({ type: 'board', event });
  }

  /**
   * Roll a finished match into the durable projections.
   *
   * Achievements are diffed before and after so genuinely new unlocks can be
   * announced, rather than re-announcing everything the player already had.
   */
  private finalize(): void {
    if (!this.match || !this.matchId) return;
    const view = this.match.view;
    const roster = view.players.map((p) => ({ id: p.playerId, name: p.name }));

    const before = new Map<string, Set<string>>();
    for (const p of roster) {
      before.set(
        p.id,
        new Set(
          this.store
            .readAchievements(p.id)
            .filter((a) => a.unlockedAt !== null)
            .map((a) => a.achievementId),
        ),
      );
    }

    this.store.finishMatch(this.matchId, view.winnerId);
    const record = this.store.loadMatchRecord(this.matchId);
    if (!record) return;
    const analysis = analyzeMatch(record);
    this.broadcast({ type: 'match.report', report: summarizeMatch(analysis) });

    // Replaying and backfilling the entire history here blocks the server even
    // after the results have reached the client. Only this match needs replay;
    // reuse cached analyses for career totals and evaluate the catalogue once
    // per participant. Full historical backfills remain an explicit rebuild.
    this.finishedAnalyses = [
      ...this.finishedAnalyses.filter((a) => a.matchId !== this.matchId),
      analysis,
    ];
    this.store.writeThrows(this.matchId, analysis);
    for (const p of analysis.players) {
      const career = computeCareer(p.id, this.finishedAnalyses);
      this.store.writeCareer(p.id, career);
      const previous = new Map(this.store.readAchievements(p.id).map((a) => [a.achievementId, a]));
      const entries = [...evaluateMatch(p.id, analysis, career).values()].map((entry) => {
        const prior = previous.get(entry.achievementId);
        return {
          ...entry,
          unlockedAt: prior?.unlockedAt ?? entry.unlockedAt,
          progress: Math.max(prior?.progress ?? 0, entry.progress),
        };
      });
      this.store.writeAchievements(p.id, entries);
    }

    for (const p of roster) {
      const now = this.store
        .readAchievements(p.id)
        .filter((a) => a.unlockedAt !== null)
        .map((a) => a.achievementId);
      const prior = before.get(p.id) ?? new Set<string>();
      const seen = this.announced.get(p.id) ?? new Set<string>();
      // Anything already celebrated mid-match is not announced a second time.
      const fresh = now.filter((id) => !prior.has(id) && !seen.has(id));
      if (fresh.length === 0) continue;

      const details = fresh
        .map((id) => CATALOGUE.find((a) => a.id === id))
        .filter((a) => a !== undefined)
        .map((a) => ({
          id: a.id,
          name: a.name,
          description: a.description,
          icon: a.icon,
          tier: a.tier ?? null,
        }));

      this.broadcast({
        type: 'achievements.unlocked',
        playerId: p.id,
        playerName: p.name,
        achievements: details,
      });
    }
  }
}
