import { isInProgress } from './media';
import type { VideoJobStatus } from '../types/cineforge';

const FAST_INTERVAL_MS = 2_500;
const SLOW_INTERVAL_MS = 10_000;
const FAST_PHASE_MS = 120_000;
const TROUBLE_INTERVAL_MS = 60_000;
const TROUBLE_AFTER_ERRORS = 5;

export interface VideoJobWatcher {
  watch: (jobId: string) => void;
  stop: (jobId: string) => void;
}

/**
 * Follows video jobs until they end, however long that takes. `onStatus` gets every change of status.
 * When the status cannot be read several times in a row, `onTrouble` is called once and the job is asked
 * about less often until that works again.
 */
export function createVideoJobWatcher(options: {
  poll: (jobId: string) => Promise<VideoJobStatus>;
  onStatus: (job: VideoJobStatus) => void;
  onTrouble: (jobId: string, error: unknown) => void;
}): VideoJobWatcher {
  // One token per watch, so an answer that arrives after stop() is dropped
  const watches = new Map<string, symbol>();

  const follow = async (jobId: string, token: symbol) => {
    const startedAt = Date.now();
    let lastStatus: string | null = null;
    let errors = 0;
    for (;;) {
      let interval = Date.now() - startedAt < FAST_PHASE_MS ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS;
      if (errors >= TROUBLE_AFTER_ERRORS) interval = TROUBLE_INTERVAL_MS;
      await new Promise((resolve) => setTimeout(resolve, interval));
      if (watches.get(jobId) !== token) return;

      let job: VideoJobStatus;
      try {
        job = await options.poll(jobId);
      } catch (err) {
        if (watches.get(jobId) !== token) return;
        errors += 1;
        if (errors === TROUBLE_AFTER_ERRORS) options.onTrouble(jobId, err);
        continue;
      }
      if (watches.get(jobId) !== token) return;

      errors = 0;
      const ended = !isInProgress(job.status);
      if (ended) watches.delete(jobId);
      if (job.status !== lastStatus) options.onStatus(job);
      if (ended) return;
      lastStatus = job.status;
    }
  };

  return {
    watch: (jobId) => {
      if (watches.has(jobId)) return;
      const token = Symbol(jobId);
      watches.set(jobId, token);
      void follow(jobId, token);
    },
    stop: (jobId) => {
      watches.delete(jobId);
    },
  };
}
