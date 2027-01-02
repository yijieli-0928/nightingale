import { useQuery } from '@tanstack/react-query';
import { ClipboardCopyIcon, MusicIcon } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { toast } from 'sonner';

import { readPerformance, type PerformanceDetail, type PerformanceFrame } from '@/bridge/performance';
import { convertFileSrc } from '@/bridge/media';
import { loadTranscript } from '@/bridge/playback';
import { formatDate, t } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/shared/components/ui/dialog';
import type { Song } from '@/types/Song';
import type { Segment } from '@/types/Transcript';

const FOLLOW_HEIGHT = 220;
const MINIMAP_HEIGHT = 56;
// Visible pitch window around the playhead, in seconds.
const WINDOW_SEC = 16;
const WINDOW_LEAD_SEC = WINDOW_SEC / 3; // playhead sits 1/3 from the left

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const noteName = (st: number): string =>
  `${NOTE_NAMES[((st % 12) + 12) % 12]}${Math.floor(st / 12) - 1}`;

const fmtTime = (t: number): string => {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
};

const freqToSemitone = (hz: number | null | undefined): number | null =>
  hz != null && hz > 0 ? 12 * Math.log2(hz / 440) + 69 : null;

const snapOctave = (diff: number): number => diff - 12 * Math.round(diff / 12);

function seriesStats(frames: PerformanceFrame[]): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const [, ref, user] of frames) {
    for (const hz of [ref, user]) {
      if (hz === null) {
        continue;
      }
      const st = freqToSemitone(hz);
      if (st !== null) {
        min = Math.min(min, st);
        max = Math.max(max, st);
      }
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { min: 55, max: 79 };
  }
  const mid = (min + max) / 2;
  const half = Math.max(9, (max - min) / 2 + 2);
  return { min: mid - half, max: mid + half };
}

function setupCanvas(
  canvas: HTMLCanvasElement,
  height: number,
): { ctx: CanvasRenderingContext2D; width: number } | null {
  const width = canvas.clientWidth || 640;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return null;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width };
}

function drawPitchLine(
  ctx: CanvasRenderingContext2D,
  frames: PerformanceFrame[],
  index: number,
  color: string,
  lineWidth: number,
  xOf: (t: number) => number,
  yOf: (st: number) => number,
  min: number,
  max: number,
  start: number,
  end: number,
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  let pen = false;
  for (const frame of frames) {
    const t = frame[0];
    if (t < start || t > end) {
      pen = false;
      continue;
    }
    const st = freqToSemitone(frame[index]);
    if (st === null || st < min || st > max) {
      pen = false;
      continue;
    }
    const x = xOf(t);
    const y = yOf(st);
    if (pen) {
      ctx.lineTo(x, y);
    } else {
      ctx.moveTo(x, y);
      pen = true;
    }
  }
  ctx.stroke();
}

/// Replay of the live pitch display: a ~16 s window that follows the audio
/// playhead (1/3 from the left), with the frame axis being the mixed file's
/// own time axis — frames column 0 is the playback position, so no offset
/// mapping is needed.
function drawFollow(
  canvas: HTMLCanvasElement,
  frames: PerformanceFrame[],
  t: number,
  duration: number,
): void {
  const s = setupCanvas(canvas, FOLLOW_HEIGHT);
  if (!s) {
    return;
  }
  const { ctx, width } = s;
  const start = Math.max(0, Math.min(t - WINDOW_LEAD_SEC, Math.max(0, duration - WINDOW_SEC)));
  const end = Math.max(start + 2, Math.min(duration, start + WINDOW_SEC));
  const span = end - start;
  const win = frames.filter((f) => f[0] >= start - 0.5 && f[0] <= end + 0.5);
  const { min, max } = seriesStats(win.length > 0 ? win : frames);
  const yOf = (st: number) => FOLLOW_HEIGHT - ((st - min) / (max - min)) * FOLLOW_HEIGHT;
  const xOf = (tt: number) => ((tt - start) / span) * width;

  // Semitone grid with note-name labels on even semitones, octaves bolder.
  ctx.font = '10px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (let st = Math.ceil(min); st <= Math.floor(max); st++) {
    const y = yOf(st);
    const octave = st % 12 === 0;
    ctx.strokeStyle = octave
      ? 'rgba(148,163,184,0.30)'
      : st % 2 === 0
        ? 'rgba(148,163,184,0.12)'
        : 'rgba(148,163,184,0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
    if (st % 2 === 0) {
      ctx.fillStyle = octave ? 'rgba(148,163,184,0.8)' : 'rgba(148,163,184,0.45)';
      ctx.fillText(noteName(st), 2, y);
    }
  }

  // Time ticks every 4 s.
  ctx.textBaseline = 'alphabetic';
  for (let tt = Math.ceil(start / 4) * 4; tt <= end; tt += 4) {
    const x = xOf(tt);
    ctx.strokeStyle = 'rgba(148,163,184,0.18)';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, FOLLOW_HEIGHT);
    ctx.stroke();
    ctx.fillStyle = 'rgba(148,163,184,0.6)';
    ctx.fillText(fmtTime(tt), x + 3, FOLLOW_HEIGHT - 3);
  }

  drawPitchLine(ctx, frames, 1, 'rgba(96,165,250,0.95)', 2, xOf, yOf, min, max, start, end);
  drawPitchLine(ctx, frames, 2, 'rgba(249,115,22,0.95)', 2, xOf, yOf, min, max, start, end);

  // Playhead.
  const px = xOf(t);
  ctx.strokeStyle = 'rgba(255,255,255,0.7)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, FOLLOW_HEIGHT);
  ctx.stroke();
}

/// Whole-song thumbnail; the shaded band is the follow window. Click seeks.
function drawMinimap(
  canvas: HTMLCanvasElement,
  frames: PerformanceFrame[],
  t: number,
  duration: number,
): void {
  const s = setupCanvas(canvas, MINIMAP_HEIGHT);
  if (!s || duration <= 0) {
    return;
  }
  const { ctx, width } = s;
  const { min, max } = seriesStats(frames);
  const yOf = (st: number) => MINIMAP_HEIGHT - ((st - min) / (max - min)) * MINIMAP_HEIGHT;
  const xOf = (tt: number) => (tt / duration) * width;
  drawPitchLine(ctx, frames, 1, 'rgba(96,165,250,0.8)', 1, xOf, yOf, min, max, 0, duration);
  drawPitchLine(ctx, frames, 2, 'rgba(249,115,22,0.8)', 1, xOf, yOf, min, max, 0, duration);
  const vx0 = Math.max(0, Math.min(t - WINDOW_LEAD_SEC, Math.max(0, duration - WINDOW_SEC)));
  const vx1 = Math.min(duration, vx0 + WINDOW_SEC);
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(0, 0, xOf(vx0), MINIMAP_HEIGHT);
  ctx.fillRect(xOf(vx1), 0, Math.max(0, width - xOf(vx1)), MINIMAP_HEIGHT);
  ctx.strokeStyle = 'rgba(255,255,255,0.6)';
  ctx.lineWidth = 1;
  for (const x of [xOf(vx0), xOf(vx1)]) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, MINIMAP_HEIGHT);
    ctx.stroke();
  }
}

function buildReviewText(
  detail: PerformanceDetail,
  song?: Song,
  segments?: Segment[],
): string {
  const frames = detail.frames;
  const lines: string[] = [
    'NIGHTINGALE-REVIEW v1',
    `song_hash: ${detail.file_hash}`,
  ];
  if (song) {
    lines.push(`song: ${song.title} - ${song.artist}`);
  }
  lines.push(`score: ${detail.score}`);
  lines.push(`duration_sec: ${detail.duration_sec}`);
  lines.push(`frames: ${frames.length}`);
  const m = detail.metrics;
  if (m) {
    lines.push(`metrics_notes: ${m.notes_hit}/${m.notes_total}`);
    lines.push(`metrics_sang_along: ${(m.sang_along * 100).toFixed(0)}%`);
    lines.push(`metrics_tendency_cents: ${m.tendency_cents.toFixed(0)}`);
    if (m.energy_corr != null) {
      lines.push(`metrics_energy_corr: ${m.energy_corr.toFixed(2)}`);
    }
    if (m.energy_ratio_db != null) {
      lines.push(`metrics_energy_ratio_db: ${m.energy_ratio_db.toFixed(1)}`);
    }
  }
  lines.push('local_reports_dir: D:\\K歌\\reports (AI 可读取 *_pitch.csv 获取逐帧数据+歌词)');
  lines.push(`lyrics_loaded: ${segments?.length ?? 0}`);
  lines.push('');
  lines.push('per_second: t,ref_st,user_st,diff_st,sim,flag,lyric');

  const lyricAt = (t: number): string =>
    segments?.find((s) => t >= s.start - 0.1 && t <= s.end + 0.1)?.text ?? '';

  const bins = new Map<number, PerformanceFrame[]>();
  for (const frame of frames) {
    const bin = Math.floor(frame[0]);
    const list = bins.get(bin);
    if (list) {
      list.push(frame);
    } else {
      bins.set(bin, [frame]);
    }
  }
  const median = (values: number[]): number => {
    const sorted = values.toSorted((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const mean = (values: number[]): number =>
    values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length);

  for (const bin of [...bins.keys()].toSorted((a, b) => a - b)) {
    const group = bins.get(bin) ?? [];
    const refs = group.flatMap((f) => {
      const st = freqToSemitone(f[1]);
      return st === null ? [] : [st];
    });
    const users = group.flatMap((f) => {
      const st = freqToSemitone(f[2]);
      return st === null ? [] : [st];
    });
    const diffs = group.flatMap((f) => {
      const rs = freqToSemitone(f[1]);
      const us = freqToSemitone(f[2]);
      return rs !== null && us !== null ? [snapOctave(us - rs)] : [];
    });
    const sims = group.flatMap((f) => (f[3] > 0 ? [f[3]] : []));
    if (diffs.length === 0) {
      lines.push(`${bin},,,,none,,${lyricAt(bin + 0.5)}`);
      continue;
    }
    const diff = mean(diffs);
    const flag = Math.abs(diff) < 0.5 ? 'ok' : 'off';
    const ref = refs.length > 0 ? median(refs).toFixed(1) : '';
    const user = users.length > 0 ? median(users).toFixed(1) : '';
    lines.push(
      `${bin},${ref},${user},${diff.toFixed(2)},${mean(sims).toFixed(2)},${flag},${lyricAt(bin + 0.5)}`,
    );
  }

  // Worst 2-second windows by absolute pitch deviation.
  lines.push('');
  lines.push('worst_segments: start_sec,end_sec,mean_abs_diff_st,lyric');
  const windowSec = 2;
  const step = 1;
  const windows: { start: number; end: number; score: number }[] = [];
  for (let start = 0; start < detail.duration_sec - windowSec; start += step) {
    const inWindow = frames.filter(
      (f) => f[0] >= start && f[0] < start + windowSec,
    );
    let sum = 0;
    let count = 0;
    for (const f of inWindow) {
      const rs = freqToSemitone(f[1]);
      const us = freqToSemitone(f[2]);
      if (rs !== null && us !== null) {
        sum += Math.abs(snapOctave(us - rs));
        count++;
      }
    }
    if (count < 5) {
      continue;
    }
    windows.push({ start, end: start + windowSec, score: sum / count });
  }
  windows
    .toSorted((a, b) => b.score - a.score)
    .slice(0, 10)
    .forEach((w) => {
      lines.push(
        `${w.start},${w.end},${w.score.toFixed(2)},${lyricAt((w.start + w.end) / 2)}`,
      );
    });

  // Per-lyric-line accuracy, using the app's own timed lyrics (same timeline as playback).
  if (segments && segments.length > 0) {
    lines.push('');
    lines.push('per_lyric: start_sec,end_sec,hit_rate,mean_diff_st,lyric');
    const sorted = [...segments].toSorted((a, b) => a.start - b.start);
    for (const seg of sorted) {
      const diffs = frames
        .filter((f) => f[0] >= seg.start - 0.1 && f[0] <= seg.end + 0.1)
        .flatMap((f) => {
          const rs = freqToSemitone(f[1]);
          const us = freqToSemitone(f[2]);
          return rs !== null && us !== null ? [snapOctave(us - rs)] : [];
        });
      if (diffs.length === 0) {
        continue;
      }
      const hitRate = diffs.filter((d) => Math.abs(d) <= 1).length / diffs.length;
      lines.push(
        `${seg.start.toFixed(1)},${seg.end.toFixed(1)},${(hitRate * 100).toFixed(0)}%,${mean(diffs).toFixed(2)},${seg.text}`,
      );
    }
  }

  return lines.join('\n');
}

type PerformanceDetailProps = {
  id: string | null;
  song?: Song;
  onClose: () => void;
};

export const PerformanceDetailDialog = ({ id, song, onClose }: PerformanceDetailProps) => {
  const open = id !== null;
  const followRef = useRef<HTMLCanvasElement>(null);
  const miniRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  // Playback position of the mixed audio; frames column 0 shares this axis.
  const [playT, setPlayT] = useState(0);
  const { data: detail, isLoading } = useQuery({
    queryKey: ['performance-detail', id],
    queryFn: () => readPerformance(id as string),
    enabled: open && id !== null,
  });
  const { data: transcript } = useQuery({
    queryKey: ['performance-transcript', detail?.file_hash],
    queryFn: () => loadTranscript((detail as PerformanceDetail).file_hash),
    enabled: !!detail,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const segments = transcript?.segments;

  const duration = detail ? Math.max(detail.duration_sec, 1) : 1;

  useEffect(() => {
    if (!detail) {
      return;
    }
    // rAF so the dialog has laid out and clientWidth is real.
    const raf = requestAnimationFrame(() => {
      if (followRef.current) {
        drawFollow(followRef.current, detail.frames, playT, duration);
      }
      if (miniRef.current) {
        drawMinimap(miniRef.current, detail.frames, playT, duration);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [detail, playT, duration]);

  // Track playback position: rAF while playing, events while paused/seeking.
  useEffect(() => {
    const a = audioRef.current;
    if (!a || !detail) {
      return;
    }
    let raf = 0;
    let playing = false;
    const tick = () => {
      setPlayT(a.currentTime);
      raf = requestAnimationFrame(tick);
    };
    const onPlay = () => {
      if (!playing) {
        playing = true;
        raf = requestAnimationFrame(tick);
      }
    };
    const onPause = () => {
      playing = false;
      cancelAnimationFrame(raf);
      setPlayT(a.currentTime);
    };
    const onSeek = () => {
      setPlayT(a.currentTime);
    };
    a.addEventListener('play', onPlay);
    a.addEventListener('pause', onPause);
    a.addEventListener('seeked', onSeek);
    a.addEventListener('timeupdate', onSeek);
    return () => {
      playing = false;
      cancelAnimationFrame(raf);
      a.removeEventListener('play', onPlay);
      a.removeEventListener('pause', onPause);
      a.removeEventListener('seeked', onSeek);
      a.removeEventListener('timeupdate', onSeek);
    };
  }, [detail]);

  const seekFromMinimap = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const a = audioRef.current;
    if (!a || !detail || !e.currentTarget.clientWidth) {
      return;
    }
    const t = (e.nativeEvent.offsetX / e.currentTarget.clientWidth) * duration;
    a.currentTime = t;
    setPlayT(t);
  };

  // Stats for the lyric line currently under the playhead.
  const curSeg = segments?.find((s) => playT >= s.start - 0.2 && playT <= s.end + 0.2);
  let lineInfo: { hit: number; diff: number } | null = null;
  if (detail && curSeg) {
    const diffs = detail.frames
      .filter((f) => f[0] >= curSeg.start - 0.1 && f[0] <= curSeg.end + 0.1)
      .flatMap((f) => {
        const rs = freqToSemitone(f[1]);
        const us = freqToSemitone(f[2]);
        return rs !== null && us !== null ? [snapOctave(us - rs)] : [];
      });
    if (diffs.length > 0) {
      lineInfo = {
        hit: Math.round((diffs.filter((d) => Math.abs(d) <= 1).length / diffs.length) * 100),
        diff: diffs.reduce((sum, d) => sum + d, 0) / diffs.length,
      };
    }
  }

  const copyReview = async () => {
    if (!detail) {
      return;
    }
    let reviewSegments: Segment[] | undefined = segments;
    if (!reviewSegments) {
      try {
        reviewSegments = (await loadTranscript(detail.file_hash)).segments;
      } catch {
        // Timed lyrics are optional; the review export still works without them.
      }
    }
    const text = buildReviewText(detail, song, reviewSegments);
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('profiles.performances.copied'));
    } catch {
      toast.error(t('profiles.performances.copyFailed'));
    }
  };

  const playedAt = detail ? new Date(detail.played_at * 1000) : null;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent showCloseButton={false} className="flex max-h-[calc(100svh-2rem)] min-h-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="shrink-0 gap-1 border-b p-4 pr-10">
          <DialogTitle className="flex min-w-0 items-start gap-2 text-base">
            <MusicIcon className="size-4 shrink-0 self-center text-primary" />
            <span className="min-w-0">
              <span className="block truncate">
                {song?.title ?? t('profiles.performances.title')}
              </span>
              {playedAt !== null && !Number.isNaN(playedAt.getTime()) && (
                <span className="block truncate text-xs font-normal text-muted-foreground">
                  {formatDate(playedAt, { dateStyle: 'short', timeStyle: 'short' })}
                  {' · '}
                  {t('profiles.performances.scoreLabel', { score: detail?.score ?? 0 })}
                </span>
              )}
            </span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t('profiles.performances.title')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overscroll-contain overflow-auto p-4">
          {isLoading && (
            <p className="py-10 text-center text-sm text-muted-foreground">{t('common.loading')}</p>
          )}
          {!isLoading && detail && (
            <div className="flex flex-col gap-4">
              {curSeg && (
                <div className="min-w-0 text-sm">
                  <span className="font-medium">{curSeg.text}</span>
                  {lineInfo && (
                    <span className="ml-2 whitespace-nowrap text-xs text-muted-foreground">
                      {t('profiles.performances.lineStat', {
                        hit: lineInfo.hit,
                        diff: `${lineInfo.diff >= 0 ? '+' : ''}${lineInfo.diff.toFixed(2)}`,
                      })}
                    </span>
                  )}
                </div>
              )}
              <canvas
                ref={followRef}
                style={{ width: '100%', height: FOLLOW_HEIGHT }}
                aria-hidden="true"
              />
              <canvas
                ref={miniRef}
                style={{ width: '100%', height: MINIMAP_HEIGHT, cursor: 'pointer' }}
                onClick={seekFromMinimap}
                aria-hidden="true"
              />
              {detail.metrics && (
                <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                  <span className="rounded-md border bg-muted/40 px-2 py-1">
                    {t('profiles.performances.notesHit')}: {detail.metrics.notes_hit}/{detail.metrics.notes_total}
                  </span>
                  <span className="rounded-md border bg-muted/40 px-2 py-1">
                    {t('profiles.performances.sangAlong')}: {(detail.metrics.sang_along * 100).toFixed(0)}%
                  </span>
                  <span className="rounded-md border bg-muted/40 px-2 py-1">
                    {t('profiles.performances.tendency')}: {detail.metrics.tendency_cents > 0 ? '+' : ''}
                    {detail.metrics.tendency_cents.toFixed(0)}¢
                  </span>
                  {detail.metrics.energy_corr != null && (
                    <span className="rounded-md border bg-muted/40 px-2 py-1">
                      {t('profiles.performances.energy')}: {(detail.metrics.energy_corr * 100).toFixed(0)}%
                    </span>
                  )}
                </div>
              )}
              {detail.mixed_path ? (
                <div className="flex flex-col gap-1">
                  <p className="text-xs text-muted-foreground">
                    {t('profiles.performances.playback')}
                  </p>
                  <audio
                    ref={audioRef}
                    controls
                    src={convertFileSrc(detail.mixed_path)}
                    className="w-full"
                  />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('profiles.performances.noAudio')}
                </p>
              )}
            </div>
          )}
          {!isLoading && !detail && (
            <p className="py-10 text-center text-sm text-muted-foreground">
              {t('profiles.performances.noArchive')}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t p-3">
          <Button variant="outline" onClick={() => void copyReview()} disabled={!detail}>
            <ClipboardCopyIcon className="mr-1 size-4" />
            {t('profiles.performances.copyReview')}
          </Button>
          <Button variant="outline" onClick={onClose}>
            {t('common.actions.close')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
