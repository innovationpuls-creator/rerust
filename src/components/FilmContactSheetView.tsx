import { useMemo } from 'react';
import { motion } from 'motion/react';
import {
  Download,
  FileArchive,
  FileCode2,
  Film,
  MapPin,
  Package,
  Printer,
  User,
} from 'lucide-react';
import { isPlayable } from '../lib/media';
import { DIRECTOR_EASE } from '../lib/motion';
import { formatDurationLabel, matchShotsToScene } from '../lib/scenes';
import type {
  AssetBibleState,
  AssetCategory,
  MediaGenerationRecord,
  ParsedScene,
  ShotCardData,
} from '../types/cineforge';
import { VideoPlayer } from './VideoPlayer';

export interface FilmContactSheetViewProps {
  projectTitle: string;
  scenes: ParsedScene[];
  shots: ShotCardData[];
  assetBible: AssetBibleState;
  mediaGenerations: MediaGenerationRecord[];
  onJumpToScene: (sceneIndex: number) => void;
  onOpenVisualBible: (category: AssetCategory, highlightId?: string) => void;
  onExportFountain: () => void;
  onExportPdf: () => void;
  onExportCsv: () => void;
  onExportArchive: () => void;
}

export function FilmContactSheetView({
  projectTitle,
  scenes,
  shots,
  assetBible,
  mediaGenerations,
  onJumpToScene,
  onOpenVisualBible,
  onExportFountain,
  onExportPdf,
  onExportCsv,
  onExportArchive,
}: FilmContactSheetViewProps) {
  const totalSec = useMemo(
    () =>
      shots.length > 0
        ? shots.reduce((acc, s) => acc + (s.durationSec || 0), 0)
        : scenes.reduce((acc, s) => acc + (s.estimatedSec || 0), 0),
    [scenes, shots]
  );

  const renderedMediaCount = useMemo(() => {
    const units = new Set<number>();
    mediaGenerations.forEach((m) => {
      if (m.status === 'completed' && typeof m.unitIndex === 'number') {
        units.add(m.unitIndex);
      }
    });
    return units.size;
  }, [mediaGenerations]);

  const mediaByUnit = useMemo(() => {
    const map = new Map<number, MediaGenerationRecord>();
    for (const rec of mediaGenerations) {
      if (!isPlayable(rec) || typeof rec.unitIndex !== 'number') continue;
      if (!map.has(rec.unitIndex)) {
        map.set(rec.unitIndex, rec);
      }
    }
    return map;
  }, [mediaGenerations]);

  return (
    <motion.main
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -6 }}
      transition={{ duration: 0.3, ease: DIRECTOR_EASE }}
      className="paper-grain flex-1 overflow-y-auto px-6 py-8 sm:px-10"
    >
      <div className="mx-auto max-w-[1280px] space-y-10">
        {/* Header Summary & Quiet Export Bar */}
        <div className="flex flex-col justify-between gap-4 border-b border-[var(--color-border)] pb-5 md:flex-row md:items-end">
          <div>
            <h1 className="font-display text-[28px] font-semibold tracking-tight text-[var(--color-ink)]">
              {projectTitle || '全片总览'}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-4 text-[12.5px] text-[var(--color-ink-muted)]">
              <span className="font-mono-tabular">{scenes.length} 场戏</span>
              <span className="font-mono-tabular">{shots.length} 个分镜单元</span>
              <span className="font-mono-tabular">
                已出片 {renderedMediaCount}/{shots.length}
              </span>
              <span className="font-mono-tabular">总时长约 {formatDurationLabel(totalSec)}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onExportFountain}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
            >
              <FileCode2 className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
              Fountain
            </button>
            <button
              type="button"
              onClick={onExportPdf}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
            >
              <Printer className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
              打印 / PDF
            </button>
            <button
              type="button"
              onClick={onExportCsv}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
            >
              <Download className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
              分镜 CSV
            </button>
            <button
              type="button"
              onClick={onExportArchive}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
            >
              <FileArchive className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
              工程归档
            </button>
          </div>
        </div>

        {/* Contact Sheet Grid by Scene */}
        <section className="space-y-8">
          {scenes.map((scene) => {
            const sceneShots = matchShotsToScene(scene, scenes.length, shots);
            return (
              <div key={scene.id} className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onJumpToScene(scene.index)}
                    className="group flex items-baseline gap-2.5 text-left"
                  >
                    <span className="font-display text-[17px] font-semibold text-[var(--color-ink)] group-hover:text-[var(--color-accent)]">
                      {scene.label}
                    </span>
                    <span className="text-[13px] text-[var(--color-ink-muted)]">
                      {scene.location}
                      {scene.timeOfDay ? ` · ${scene.timeOfDay}` : ''}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onJumpToScene(scene.index)}
                    className="text-[12px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-accent)]"
                  >
                    编辑此场
                  </button>
                </div>

                {sceneShots.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => onJumpToScene(scene.index)}
                    className="flex w-full items-center justify-between rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)]/65 px-5 py-4 text-left transition-colors hover:border-[var(--color-accent)]/50"
                  >
                    <span className="line-clamp-1 max-w-[75%] font-display text-[13.5px] text-[var(--color-ink-muted)]">
                      {scene.body.trim().slice(0, 80) || '尚无剧本正文与镜头'}
                    </span>
                    <span className="shrink-0 text-[12px] text-[var(--color-accent)]">
                      生成分镜
                    </span>
                  </button>
                ) : (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    {sceneShots.map((shot) => {
                      const media = mediaByUnit.get(shot.unitIndex);
                      return (
                        <motion.button
                          key={`cs-${scene.id}-${shot.unitIndex}`}
                          type="button"
                          whileHover={{ y: -2 }}
                          transition={{ duration: 0.18, ease: DIRECTOR_EASE }}
                          onClick={() => onJumpToScene(scene.index)}
                          className="editorial-card group flex flex-col overflow-hidden rounded-[7px] text-left"
                        >
                          <div className="relative aspect-video w-full overflow-hidden bg-[var(--color-paper-muted)]">
                            {media?.kind === 'video' ? (
                              <VideoPlayer
                                record={media}
                                muted
                                className="h-full w-full object-cover"
                              />
                            ) : media?.dataUrl ? (
                              <img
                                src={media.dataUrl}
                                alt={shot.title}
                                className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center bg-[var(--color-paper-muted)]/75">
                                <Film className="h-4 w-4 text-[var(--color-ink-muted)]/45" />
                              </div>
                            )}
                            <span className="absolute left-2 top-2 rounded-[3px] bg-[var(--color-ink)]/75 px-1.5 py-0.5 font-mono-tabular text-[10px] text-[var(--color-paper)]">
                              {String(shot.unitIndex + 1).padStart(2, '0')} · {shot.durationSec}s
                            </span>
                          </div>
                          <div className="p-2.5">
                            <div className="truncate font-display text-[13px] font-medium text-[var(--color-ink)]">
                              {shot.title}
                            </div>
                            <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--color-ink-muted)]">
                              {shot.copyArea || shot.summary || '点击编辑此场'}
                            </p>
                          </div>
                        </motion.button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </section>

        {/* Visual Bible Overview */}
        <section className="space-y-4 border-t border-[var(--color-border)] pt-8">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-[19px] font-semibold text-[var(--color-ink)]">
              角色与场景
            </h2>
            <button
              type="button"
              onClick={() => onOpenVisualBible('characters')}
              className="text-[12px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-accent)]"
            >
              管理角色与场景
            </button>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
            {(
              [
                { key: 'characters', label: '角色', icon: User, items: assetBible.characters },
                { key: 'scenes', label: '场景', icon: MapPin, items: assetBible.scenes },
                { key: 'props', label: '道具', icon: Package, items: assetBible.props },
              ] as const
            ).map(({ key, label, icon: Icon, items }) => (
              <div key={key} className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--color-ink-muted)]">
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                  <span className="font-mono-tabular opacity-75">{items.length}</span>
                </div>
                {items.length === 0 ? (
                  <p className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)]/55 px-3 py-4 text-[12px] text-[var(--color-ink-muted)]">
                    尚未设定{label}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onOpenVisualBible(key, item.id)}
                        className="editorial-card block w-full rounded-[6px] p-3 text-left transition-colors hover:border-[var(--color-border-strong)]"
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="font-display text-[14px] font-semibold text-[var(--color-ink)]">
                            {item.name}
                          </span>
                          {item.subtitle && (
                            <span className="shrink-0 text-[11px] text-[var(--color-ink-muted)]">
                              {item.subtitle}
                            </span>
                          )}
                        </div>
                        {item.description && (
                          <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--color-ink-muted)]">
                            {item.description}
                          </p>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </motion.main>
  );
}
