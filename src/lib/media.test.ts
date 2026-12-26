import { mockConvertFileSrc } from '@tauri-apps/api/mocks';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaGenerationRecord } from '../types/cineforge';
import { isPlayable, videoSources } from './media';
import { setUpDesktop, tearDownDesktop } from './test-env';

function makeRecord(changes: Partial<MediaGenerationRecord> = {}): MediaGenerationRecord {
  return { id: 'm1', kind: 'video', prompt: '', status: 'completed', createdAt: '', ...changes };
}

const filePath = '/videos/j1.mp4';
const videoUrl = 'https://example.com/j1.mp4';

function setUpFileAccess(): void {
  setUpDesktop({});
  mockConvertFileSrc('macos');
}

afterEach(tearDownDesktop);

describe('videoSources', () => {
  it('prefers the local copy to the link that expires', () => {
    setUpFileAccess();
    expect(videoSources(makeRecord({ filePath, videoUrl }))).toEqual([
      `asset://localhost/${encodeURIComponent(filePath)}`,
      videoUrl,
    ]);
  });

  it('has only the link in a browser, which cannot open local files', () => {
    expect(videoSources(makeRecord({ filePath, videoUrl }))).toEqual([videoUrl]);
  });
});

describe('isPlayable', () => {
  it('needs a finished video with a source', () => {
    setUpFileAccess();
    expect(isPlayable(makeRecord({ filePath }))).toBe(true);
    expect(isPlayable(makeRecord())).toBe(false);
    for (const status of ['processing', 'failed', 'cancelled']) {
      expect(isPlayable(makeRecord({ status, filePath, videoUrl }))).toBe(false);
    }
  });

  it('needs the picture itself for an image', () => {
    expect(isPlayable(makeRecord({ kind: 'image', dataUrl: 'data:image/png;base64,AA==' }))).toBe(true);
    expect(isPlayable(makeRecord({ kind: 'image' }))).toBe(false);
  });
});
