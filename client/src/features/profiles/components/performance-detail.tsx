import { useQuery } from '@tanstack/react-query';
import { ClipboardCopyIcon, MusicIcon } from 'lucide-react';
import { useEffect, useRef } from 'react';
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

const CANVAS_HEIGHT = 200;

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

function drawOverview(canvas: HTMLCanvasElement, frames: PerformanceFrame[]): void {
  const width = canvas.clientWidth || 640;
  const height = CANVAS_HEIGHT;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const duration = frames.length > 0 ? frames[frames.length - 1][0] : 1;
  if (duration <= 0) {
    return;
  }
  const { min, max } = seriesStats(frames);
  const yOf = (st: number) => height - ((st - min) / (max - min)) * height;
  const xOf = (t: number) => (t / duration) * width;

  // Semitone grid every 5 st, octave lines bolder.
  ctx.lineWidth = 1;
  for (let st = Math.ceil(min); st <= max; st++) {
    const y = yOf(st);
    ctx.strokeStyle = st % 12 === 0 ? 'rgba(148,163,184,0.35)' : 'rgba(148,163,184,0.12)';
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  const drawLine = (index: number, color: string, width2: number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width2;
    ctx.beginPath();
    let pen = false;
    for (const frame of frames) {
      const st = freqToSemitone(frame[index]);
      if (st === null || st < min || st > max) {
        pen = false;
        continue;
      }
      const x = xOf(frame[0]);
      const y = yOf(st);
      if (pen) {
        ctx.lineTo(x, y);
      } else {
        ctx.moveTo(x, y);
        pen = true;
      }
    }
    ctx.stroke();
  };

  drawLine(1, 'rgba(96,165,250,0.9)', 1.6); // reference
  drawLine(2, 'rgba(249,115,22,0.95)', 1.6); // user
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
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { data: detail, isLoading } = useQuery({
    queryKey: ['performance-detail', id],
    queryFn: () => readPerformance(id as string),
    enabled: open && id !== null,
  });

  useEffect(() => {
    if (detail && canvasRef.current) {
      drawOverview(canvasRef.current, detail.frames);
    }
  }, [detail]);

  const copyReview = async () => {
    if (!detail) {
      return;
    }
    let segments: Segment[] | undefined;
    try {
      const transcript = await loadTranscript(detail.file_hash);
      segments = transcript.segments;
    } catch {
      // Timed lyrics are optional; the review export still works without them.
    }
    const text = buildReviewText(detail, song, segments);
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
              <canvas ref={canvasRef} style={{ width: '100%', height: CANVAS_HEIGHT }} aria-hidden="true" />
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
                  <audio controls src={convertFileSrc(detail.mixed_path)} className="w-full" />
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
