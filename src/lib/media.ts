import { convertFileSrc } from '@tauri-apps/api/core';
import { isTauri } from './tauri';
import type { MediaGenerationRecord } from '../types/cineforge';

/** Where a video can be played from, best first: the local copy, then the upstream link, which expires. */
export function videoSources(record: MediaGenerationRecord): string[] {
  const sources: string[] = [];
  if (record.filePath && isTauri()) sources.push(convertFileSrc(record.filePath));
  if (record.videoUrl) sources.push(record.videoUrl);
  return sources;
}

/** A finished record that has something to show. */
export function isPlayable(record: MediaGenerationRecord): boolean {
  if (record.status !== 'completed') return false;
  return record.kind === 'video' ? videoSources(record).length > 0 : Boolean(record.dataUrl);
}

export function isInProgress(status: string): boolean {
  return status === 'queued' || status === 'running' || status === 'processing';
}
