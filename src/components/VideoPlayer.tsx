import { useState, type VideoHTMLAttributes } from 'react';
import { videoSources } from '../lib/media';
import type { MediaGenerationRecord } from '../types/cineforge';

export interface VideoPlayerProps extends VideoHTMLAttributes<HTMLVideoElement> {
  record: MediaGenerationRecord;
}

/** Plays the first source that works. */
export function VideoPlayer({ record, ...videoProps }: VideoPlayerProps) {
  const [failedSources, setFailedSources] = useState<string[]>([]);
  const src = videoSources(record).find((source) => !failedSources.includes(source));

  if (!src) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--color-paper-muted)] px-4 py-10 text-[12px] text-[var(--color-ink-muted)]">
        视频文件不可用
      </div>
    );
  }
  return (
    <video
      {...videoProps}
      key={src}
      src={src}
      onError={() => setFailedSources((prev) => [...prev, src])}
    />
  );
}
