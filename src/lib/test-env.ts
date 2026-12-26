import { mockIPC } from '@tauri-apps/api/mocks';
import { vi } from 'vitest';
import type { ShotCardData } from '../types/cineforge';

/** Entries are own properties, as in a browser, so Object.keys lists them. */
class MemoryStorage {
  getItem(key: string): string | null {
    return Object.hasOwn(this, key) ? (Reflect.get(this, key) as string) : null;
  }
  setItem(key: string, value: string): void {
    Reflect.set(this, key, value);
  }
  removeItem(key: string): void {
    Reflect.deleteProperty(this, key);
  }
}

/** Tauri command name to its fake. Commands without one are rejected. */
export type Backend = Record<string, (args: never) => unknown>;

/** Fresh store modules, an empty localStorage and a fake desktop backend. Import the stores after this. */
export function setUpDesktop(backend: Backend): void {
  vi.resetModules();
  vi.stubGlobal('window', { localStorage: new MemoryStorage() });
  mockIPC(async (cmd, args) => {
    const command = backend[cmd];
    if (!command) throw new Error(`Unexpected command: ${cmd}`);
    return command(args as never);
  });
}

export function tearDownDesktop(): void {
  vi.unstubAllGlobals();
}

/** Make every localStorage write fail, as when its quota is used up. */
export function fillLocalStorage(): void {
  vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
}

/** A promise settled by hand, to hold a backend call open. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function makeShot(unitIndex: number, changes: Partial<ShotCardData> = {}): ShotCardData {
  return {
    unitIndex,
    title: `镜头 ${unitIndex + 1}`,
    durationSec: 10,
    subShotCount: 2,
    sceneType: '叙事',
    summary: `摘要 ${unitIndex + 1}`,
    copyArea: `提示词 ${unitIndex + 1}`,
    noteArea: `备注 ${unitIndex + 1}`,
    status: 'done',
    sceneIndexHint: null,
    ...changes,
  };
}
