import { invoke, isTauri } from './runtime';

export type PerformanceSummary = {
  id: string;
  file_hash: string;
  score: number;
  played_at: number;
  duration_sec: number;
  has_mixed: boolean;
};

export type PerformanceFrame = [time: number, refHz: number | null, userHz: number | null, similarity: number, realTime?: number];

export type PerformanceMetrics = {
  notes_total: number;
  notes_hit: number;
  sang_along: number;
  tendency_cents: number;
  energy_corr: number | null;
  energy_ratio_db: number | null;
};

export type PerformanceDetail = {
  id: string;
  file_hash: string;
  score: number;
  played_at: number;
  duration_sec: number;
  frames: PerformanceFrame[];
  mixed_path: string | null;
  vocal_path: string | null;
  metrics?: PerformanceMetrics | null;
};

export const listPerformances = async (): Promise<PerformanceSummary[]> => {
  if (!isTauri) {
    return [];
  }
  try {
    return await invoke<PerformanceSummary[]>('list_performances');
  } catch {
    return [];
  }
};

export const readPerformance = async (id: string): Promise<PerformanceDetail | null> => {
  if (!isTauri) {
    return null;
  }
  try {
    return await invoke<PerformanceDetail>('read_performance', { id });
  } catch {
    return null;
  }
};
