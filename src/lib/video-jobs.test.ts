import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoJobStatus } from '../types/cineforge';
import { createVideoJobWatcher, type VideoJobWatcher } from './video-jobs';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const job = (status: string): VideoJobStatus => ({ jobId: 'j1', status });

const poll = vi.fn<(jobId: string) => Promise<VideoJobStatus>>();
const onStatus = vi.fn<(job: VideoJobStatus) => void>();
const onTrouble = vi.fn<(jobId: string, error: unknown) => void>();
let watcher: VideoJobWatcher;

const reported = () => onStatus.mock.calls.map(([{ status }]) => status);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function pollsDuring(ms: number): Promise<number> {
  const before = poll.mock.calls.length;
  await wait(ms);
  return poll.mock.calls.length - before;
}

/** Leave the next poll unanswered until one of the returned functions is called. */
function holdNextPoll() {
  let answer: (job: VideoJobStatus) => void = () => {};
  let fail: (error: Error) => void = () => {};
  poll.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      })
  );
  return {
    answer: (status: string) => answer(job(status)),
    fail: () => fail(new Error('网络中断')),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  poll.mockResolvedValue(job('running'));
  watcher = createVideoJobWatcher({ poll, onStatus, onTrouble });
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('a stopped job', () => {
  it('is not asked about again', async () => {
    watcher.watch('j1');
    await wait(3 * SECOND);
    watcher.stop('j1');
    expect(await pollsDuring(MINUTE)).toBe(0);
  });

  it('drops a late answer', async () => {
    const held = holdNextPoll();
    watcher.watch('j1');
    await wait(3 * SECOND);
    watcher.stop('j1');
    held.answer('completed');
    await wait(MINUTE);

    expect(poll).toHaveBeenCalledTimes(1);
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('drops the late answer to its first watch when it is watched again', async () => {
    const held = holdNextPoll();
    watcher.watch('j1');
    await wait(3 * SECOND);
    watcher.stop('j1');
    watcher.watch('j1');
    held.answer('completed');
    await wait(0);
    expect(onStatus).not.toHaveBeenCalled();

    await wait(3 * SECOND);
    expect(reported()).toEqual(['running']);
  });

  it('drops a late error', async () => {
    poll.mockRejectedValue(new Error('网络中断'));
    watcher.watch('j1');
    await wait(4 * 2.5 * SECOND);
    const held = holdNextPoll();
    await wait(2.5 * SECOND);
    watcher.stop('j1');
    held.fail();
    await wait(MINUTE);

    expect(poll).toHaveBeenCalledTimes(5);
    expect(onTrouble).not.toHaveBeenCalled();
  });
});

describe('a long job', () => {
  it('is followed every 2.5 seconds for two minutes, then every 10 until it ends', async () => {
    watcher.watch('j1');
    expect(await pollsDuring(2 * MINUTE)).toBe(48);
    expect(await pollsDuring(30 * MINUTE)).toBe(180);

    poll.mockResolvedValue(job('completed'));
    await wait(10 * SECOND);
    expect(reported()).toEqual(['running', 'completed']);
  });
});

describe('a job whose status cannot be read', () => {
  it('is reported once, asked about every minute, and followed normally after a success', async () => {
    poll.mockRejectedValue(new Error('网络中断'));
    watcher.watch('j1');
    await wait(4 * 2.5 * SECOND);
    expect(onTrouble).not.toHaveBeenCalled();
    await wait(2.5 * SECOND);
    expect(onTrouble).toHaveBeenCalledExactlyOnceWith('j1', new Error('网络中断'));

    expect(await pollsDuring(10 * MINUTE)).toBe(10);
    expect(onTrouble).toHaveBeenCalledTimes(1);

    poll.mockResolvedValue(job('running'));
    await wait(MINUTE);
    expect(reported()).toEqual(['running']);
    expect(await pollsDuring(MINUTE)).toBe(6);
  });

  it('is not reported when a success comes between the errors', async () => {
    watcher.watch('j1');
    for (let round = 0; round < 2; round += 1) {
      poll.mockRejectedValue(new Error('网络中断'));
      await wait(4 * 2.5 * SECOND);
      poll.mockResolvedValue(job('running'));
      await wait(2.5 * SECOND);
    }
    expect(onTrouble).not.toHaveBeenCalled();
  });
});

describe('a watched job', () => {
  it('goes on at its own pace when it is watched twice', async () => {
    watcher.watch('j1');
    await wait(2 * SECOND);
    watcher.watch('j1');
    expect(await pollsDuring(0.5 * SECOND)).toBe(1);
    expect(await pollsDuring(2.5 * SECOND)).toBe(1);
  });

  it('can be watched again after it ended', async () => {
    poll.mockResolvedValue(job('completed'));
    watcher.watch('j1');
    await wait(MINUTE);
    watcher.watch('j1');
    expect(await pollsDuring(MINUTE)).toBe(1);
  });

  it.each(['completed', 'failed', 'cancelled'])(
    'reports each change of status once and ends when it is %s',
    async (ending) => {
      for (const status of ['queued', 'queued', 'processing', 'processing', ending]) {
        poll.mockResolvedValueOnce(job(status));
      }
      watcher.watch('j1');
      expect(await pollsDuring(MINUTE)).toBe(5);
      expect(reported()).toEqual(['queued', 'processing', ending]);
    }
  );
});
