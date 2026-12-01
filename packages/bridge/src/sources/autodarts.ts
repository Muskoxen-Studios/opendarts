import { segmentValue, type Coords, type Segment } from '@darts/schema';
import { normalizeStatus, normalizeThrow, ThrowShapeError } from '../adapters/autodarts.ts';
import type { EventSink, Source } from './types.ts';

export interface AutodartsOptions {
  baseUrl: string;
  /** Forward the 30/s motion channel. Debugging only -- it is very noisy. */
  debugMotion?: boolean;
  /** Consider the board offline after this long without any liveness signal. */
  heartbeatTimeoutMs?: number;
  /** How often to poll `GET /api/state` for liveness. 0 disables polling. */
  pollIntervalMs?: number;
  /** Report `takeout.stuck` after "Takeout in progress" lasts this long. 0 disables. */
  stuckTakeoutMs?: number;
}

/**
 * Live source: the Autodarts Board Manager over its local websocket.
 *
 * Transport behaviour here is CONFIRMED against a real board (see
 * recon/FINDINGS.md), even though the throw payload inside `state` is not:
 *   - `/api/events` needs no auth and no subscribe frame; the server pushes
 *   - `motion_state` arrives at ~30/s and is dropped unless explicitly enabled
 *   - `state` is EDGE-TRIGGERED: it went completely silent for 45s on an idle
 *     board, so it must never be treated as a liveness signal
 *   - `stats` arrived at ~1/s on v1 and was the heartbeat we trusted
 *
 * Board Manager v2 no longer sends `stats` (or `motion_state`) at all -- a 25s
 * capture of a live board showed `state` frames only -- so `stats` alone would
 * mark a healthy board offline. `GET /api/state` still answers and carries
 * `connected`, so it is polled as the liveness signal; `stats` still counts
 * when a v1 board sends it.
 */
export function autodartsSource(opts: AutodartsOptions): Source {
  const wsUrl = opts.baseUrl.replace(/^http/, 'ws') + '/api/events';
  const heartbeatTimeout = opts.heartbeatTimeoutMs ?? 10_000;
  const pollInterval = opts.pollIntervalMs ?? 3000;
  const stuckTakeout = opts.stuckTakeoutMs ?? 15_000;
  const httpUrl = opts.baseUrl.replace(/\/$/, '');

  let socket: WebSocket | null = null;
  let closed = false;
  let backoff = 500;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let stuckTimer: NodeJS.Timeout | null = null;
  /** A takeout has started and `throws[]` has not shrunk since. */
  let takeoutOpen = false;
  let online = false;
  /** Number of darts already emitted for the current visit to the board. */
  let emittedThrows = 0;
  let currentEmit: EventSink | null = null;
  let manualSeq = 0;
  /**
   * Set when *we* zeroed the board's throw counter, so the shrinking
   * `throws[]` that follows is re-baselined silently instead of being read as
   * a takeout. See `noteCounterReset`.
   */
  let counterResetPending = false;

  const clearStuck = (): void => {
    if (stuckTimer) clearTimeout(stuckTimer);
    stuckTimer = null;
  };

  /**
   * The board sometimes sticks on "Takeout in progress" after the darts are
   * long gone. `state` is edge-triggered, so a stuck board is silent: the only
   * way to notice is that the status we last saw never gets followed up.
   */
  const armStuck = (emit: EventSink): void => {
    if (stuckTakeout <= 0 || stuckTimer) return;
    stuckTimer = setTimeout(() => {
      stuckTimer = null;
      emit({ type: 'takeout.stuck' });
    }, stuckTakeout);
  };

  const connect = (emit: EventSink): void => {
    if (closed) return;
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.onopen = () => {
      backoff = 500;
      online = true;
      emit({ type: 'board.connected' });
    };

    ws.onmessage = (ev: MessageEvent) => {
      let frame: { type?: string; data?: unknown };
      try {
        frame = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      handleFrame(frame, emit);
    };

    ws.onerror = () => {
      // onclose always follows; reconnection is handled there.
    };

    ws.onclose = () => {
      takeoutOpen = false;
      if (online) {
        online = false;
        emit({ type: 'board.disconnected', reason: 'socket closed' });
      }
      socket = null;
      if (closed) return;
      // Exponential backoff, unlike the stock UI's flat 1s retry.
      setTimeout(() => connect(emit), backoff);
      backoff = Math.min(backoff * 2, 15_000);
    };
  };

  const armHeartbeat = (emit: EventSink): void => {
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
      if (online) {
        online = false;
        emit({ type: 'board.disconnected', reason: 'no heartbeat' });
      }
    }, heartbeatTimeout);
  };

  /** Any sign of life: flip online if needed and push the offline deadline out. */
  const alive = (emit: EventSink, fps?: number): void => {
    if (!online) {
      online = true;
      emit({ type: 'board.connected' });
    }
    emit({ type: 'board.heartbeat', ...(fps !== undefined ? { fps } : {}) });
    armHeartbeat(emit);
  };

  const poll = async (emit: EventSink): Promise<void> => {
    try {
      const res = await fetch(`${httpUrl}/api/state`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok || closed) return;
      const body = (await res.json()) as { connected?: boolean; status?: string; running?: boolean };
      if (closed) return;
      // A new status word must not make a reachable board lose its heartbeat.
      // `connected: false` means the manager is up but the board is not.
      if (body.connected !== false) alive(emit);
      if (body.status) {
        const status = normalizeStatus(body.status);
        if (status !== 'Takeout in progress') clearStuck();
        emit({ type: 'board.status', status, running: Boolean(body.running) });
      }
    } catch (err) {
      if (err instanceof ThrowShapeError) console.error('[bridge] board status did not match expectations', err);
      // Unreachable: let the heartbeat deadline run out.
    }
  };

  const startPolling = (emit: EventSink): void => {
    if (pollInterval <= 0) return;
    void poll(emit);
    pollTimer = setInterval(() => void poll(emit), pollInterval);
  };

  const handleFrame = (frame: { type?: string; data?: unknown }, emit: EventSink): void => {
    switch (frame.type) {
      case 'stats': {
        const data = frame.data as { fps?: number } | undefined;
        alive(emit, data?.fps);
        return;
      }

      case 'motion_state': {
        // 30 frames a second of camera telemetry. Dropped by default.
        if (!opts.debugMotion) return;
        return;
      }

      case 'state': {
        const data = frame.data as
          | { status?: string; running?: boolean; throws?: unknown[]; event?: string }
          | undefined;
        if (!data) return;

        let status;
        try {
          status = data.status ? normalizeStatus(data.status) : undefined;
        } catch (err) {
          console.error('[bridge] board status did not match expectations', err);
        }
        if (status) {
          emit({
            type: 'board.status',
            status,
            running: Boolean(data.running),
          });
        }

        const takeoutWasOpen = takeoutOpen;
        if (status === 'Takeout in progress') {
          takeoutOpen = true;
          emit({ type: 'takeout.started' });
          armStuck(emit);
        } else if (status) {
          clearStuck();
        }

        const throws = Array.isArray(data.throws) ? data.throws : [];

        // The board appears to report the whole set of darts currently in the
        // board rather than just the newest one, so only emit what we have not
        // already seen. If the array shrinks, the darts were pulled out.
        // TODO(payload): confirm whether throws[] is cumulative for the turn.
        if (counterResetPending && Array.isArray(data.throws) && throws.length === 0) {
          // An empty-board reset has no count drop to consume the reset flag.
          // Acknowledge it now so the next real dart removal is not swallowed.
          counterResetPending = false;
          emittedThrows = 0;
          takeoutOpen = false;
          clearStuck();
        } else if (throws.length < emittedThrows) {
          emittedThrows = throws.length;
          takeoutOpen = false;
          // A reset we asked for is not a takeout: nobody pulled a dart out,
          // so the turn in progress must survive it.
          if (counterResetPending) {
            counterResetPending = false;
          } else {
            emit({ type: 'takeout.completed' });
          }
          clearStuck();
        }

        // A new dart while a takeout is still open: the board stuck on
        // "Takeout in progress" (or a takeout began and the player carried on
        // throwing). Either way the darts are out, and this dart belongs to the
        // next visit -- say so first, or it lands on the player who just threw.
        if (takeoutWasOpen && throws.length > emittedThrows) {
          takeoutOpen = false;
          clearStuck();
          emit({ type: 'takeout.completed', inferred: true });
        }

        for (let i = emittedThrows; i < throws.length; i++) {
          try {
            const dart = normalizeThrow(throws[i]);
            emit({ type: 'throw.detected', throw: dart });
          } catch (err) {
            if (err instanceof ThrowShapeError) {
              // Loud, but do not take the bridge down: the operator needs the
              // raw frame in the logs in order to fix the adapter.
              console.error('[bridge] throw payload did not match expectations');
              console.error(err.message);
            } else {
              throw err;
            }
          }
        }
        emittedThrows = throws.length;
        return;
      }

      default:
        return;
    }
  };

  return {
    name: 'autodarts',
    start(emit) {
      closed = false;
      currentEmit = emit;
      connect(emit);
      armHeartbeat(emit);
      startPolling(emit);
    },
    stop() {
      closed = true;
      currentEmit = null;
      if (heartbeatTimer) clearTimeout(heartbeatTimer);
      if (pollTimer) clearInterval(pollTimer);
      clearStuck();
      pollTimer = null;
      socket?.close();
      socket = null;
    },
    /**
     * The camera occasionally misses a dart outright, leaving nothing in
     * `throws[]` to correct. This lets an operator hand-enter the dart it
     * missed, same as the simulator, without waiting for the board to agree.
     *
     * `emittedThrows` is bumped along with it so the count stays in step: the
     * board's own array only ever grows by darts *it* saw, so a manual entry
     * would otherwise make the next real dart look like a repeat.
     */
    /**
     * The operator pressed Reset: the board's own throw counter is about to go
     * back to zero with the darts still in the board.
     *
     * Reset is a detection control -- it is pressed mid-visit when the board
     * has miscounted -- so it must not end the player's turn. Without this the
     * shrinking `throws[]` reads exactly like a takeout and the scoreboard
     * hands over. One reset arms one silent shrink; anything else is a real
     * takeout.
     */
    noteCounterReset() {
      counterResetPending = true;
    },

    inject(segment: Segment, coords?: Coords | null) {
      if (!currentEmit) return;
      const ts = new Date().toISOString();
      emittedThrows += 1;
      currentEmit({
        type: 'throw.detected',
        throw: {
          id: `ad-manual-${ts}-${manualSeq++}`,
          ts,
          segment,
          value: segmentValue(segment),
          coords: coords ?? null,
          source: 'manual',
        },
      });
    },
  };
}

/** Exported for tests: recompute a dart's value from its segment. */
export { segmentValue };
