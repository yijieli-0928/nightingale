type PitchFrame = [time: number, refHz: number | null, userHz: number | null, similarity: number];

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

/**
 * Records every scored pitch frame of the current playback (raw reference and
 * microphone pitches, similarity) and posts the whole session to a local
 * collector on song finish, so the full pitch comparison can be reviewed
 * afterwards. The collector is expected at `COLLECTOR_URL`; when it is not
 * running, all requests fail silently and singing is unaffected.
 */
export const pitchRecorder = {
  start(): void {
    frames = [];
    startedAt = Date.now();
  },

  frame(time: number, refHz: number | null, userHz: number | null, similarity: number): void {
    frames.push([
      Number(time.toFixed(3)),
      refHz === null ? null : Number(refHz.toFixed(2)),
      userHz === null ? null : Number(userHz.toFixed(2)),
      Number(similarity.toFixed(4)),
    ]);
  },

  finish(fileHash: string, score: number): void {
    if (frames.length === 0) {
      return;
    }
    post('/finish', { file_hash: fileHash, score, started_at: startedAt, frames });
    frames = [];
  },
};
