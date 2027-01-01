import { invoke, isTauri } from '@/bridge/runtime';

type PitchFrame = [
  time: number,
  refHz: number | null,
  userHz: number | null,
  similarity: number,
  realTime: number,
];

const COLLECTOR_URL = 'http://127.0.0.1:49321';
const FLUSH_INTERVAL_MS = 10_000;
const MIN_FLUSH_FRAMES = 60;

let frames: PitchFrame[] = [];
let startedAt = Date.now();

function post(path: string, payload: Record<string, unknown>): void {
  void fetch(`${COLLECTOR_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

// Periodically flush a growing session so a crash or mid-song exit still
// leaves a recoverable trace on the local collector.
setInterval(() => {
  if (frames.length > MIN_FLUSH_FRAMES) {
    post('/flush', { started_at: startedAt, frames });
  }
}, FLUSH_INTERVAL_MS);

function startRecording(): void {
  if (!isTauri) {
    return;
  }
  void invoke('start_perf_recording').catch(() => {});
}

function stopRecording(): void {
  if (!isTauri) {
    return;
  }
  void invoke('stop_perf_recording').catch(() => {});
}

/**
 * Records every scored pitch frame of the current playback (raw reference and
 * microphone pitches, similarity) and archives the whole session when the
 * song finishes:
 *  - posts the frames to a local collector on 127.0.0.1:49321 (optional),
 *  - asks the desktop backend to stop the microphone recording and to mix it
 *    with the instrumental into a replayable performance archive.
 * The collector is expected at `COLLECTOR_URL`; when it is not running, all
 * requests fail silently and singing is unaffected.
 */
export const pitchRecorder = {
  start(): void {
    frames = [];
    startedAt = Date.now();
    startRecording();
  },

  frame(time: number, refHz: number | null, userHz: number | null, similarity: number): void {
    frames.push([
      Number(time.toFixed(3)),
      refHz === null ? null : Number(refHz.toFixed(2)),
      userHz === null ? null : Number(userHz.toFixed(2)),
      Number(similarity.toFixed(4)),
      // Wall-clock time (unix seconds). Playback time (col 0) jumps when the
      // user seeks, and session-relative clocks drift apart from the actual
      // recording file start (mic stream cold-start), so the archive mixer
      // aligns against the absolute clock instead.
      Number((Date.now() / 1000).toFixed(3)),
    ]);
  },

  finish(fileHash: string, score: number): void {
    const captured = frames;
    const sessionStart = startedAt;
    frames = [];
    void (async () => {
      // Stop first: save_performance consumes the recording stop left behind.
      if (isTauri) {
        await invoke('stop_perf_recording').catch(() => {});
      }
      if (captured.length === 0) {
        return;
      }
      post('/finish', { file_hash: fileHash, score, started_at: sessionStart, frames: captured });
      if (isTauri) {
        await invoke('save_performance', {
          fileHash,
          score,
          // Must match the score record's played_at (written at settlement
          // time), not the session start — the leaderboard detail view pairs
          // archives with score records by |played_at diff| <= 8s.
          playedAt: Math.floor(Date.now() / 1000),
          frames: captured,
        }).catch(() => {});
      }
    })();
  },

  /** Stops a still-running recording when playback exits without finishing. */
  abort(): void {
    stopRecording();
    frames = [];
  },
};
