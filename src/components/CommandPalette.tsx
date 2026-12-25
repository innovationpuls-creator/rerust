import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  BookOpen,
  Clapperboard,
  CornerDownLeft,
  Cpu,
  Download,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Moon,
  Plus,
  Search,
  Sparkles,
  Sun,
  Users,
  Wand2,
} from 'lucide-react';
import { DIRECTOR_EASE, MODAL_VARIANTS } from '../lib/motion';
import { formatDurationLabel } from '../lib/scenes';
import type {
  ParsedScene,
  ScreenplayProjectSummary,
  ThemeMode,
  WorkspaceMode,
} from '../types/cineforge';

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  scenes: ParsedScene[];
  activeSceneIndex: number;
  recentProjects: ScreenplayProjectSummary[];
  activeProjectId: string | null;
  theme: ThemeMode;
  onSelectScene: (index: number) => void;
  onSelectProject: (projectId: string) => void;
  onNewSlate: () => void;
  onChangeMode: (mode: WorkspaceMode) => void;
  onOpenArchiveDrawer: () => void;
  onOpenVisualBible: () => void;
  onOpenPiModal: (section?: 'model' | 'auth' | 'media') => void;
  onTriggerAgentRun: () => void;
  onExtractAssets: () => void;
  onGenerateShots: () => void;
  onToggleTheme: () => void;
  onExportFountain: () => void;
}

type CommandGroupId = 'scenes' | 'actions' | 'views' | 'projects';

interface CommandItem {
  id: string;
  group: CommandGroupId;
  groupLabel: string;
  title: string;
  subtitle?: string;
  meta?: string;
  shortcut?: string;
  active?: boolean;
  keywords: string;
  icon: ReactNode;
  run: () => void;
}

const GROUP_ORDER: Array<{ id: CommandGroupId; label: string }> = [
  { id: 'scenes', label: '场次跳转' },
  { id: 'actions', label: '导演动作' },
  { id: 'views', label: '视图与抽屉' },
  { id: 'projects', label: '切换项目' },
];

export function CommandPalette({
  open,
  onClose,
  scenes,
  activeSceneIndex,
  recentProjects,
  activeProjectId,
  theme,
  onSelectScene,
  onSelectProject,
  onNewSlate,
  onChangeMode,
  onOpenArchiveDrawer,
  onOpenVisualBible,
  onOpenPiModal,
  onTriggerAgentRun,
  onExtractAssets,
  onGenerateShots,
  onToggleTheme,
  onExportFountain,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Reset search state & focus input when opened
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  // Global escape listener
  useEffect(() => {
    if (!open) return;
    const onEscapeEvent = () => onClose();
    window.addEventListener('cineforge:escape', onEscapeEvent);
    return () => window.removeEventListener('cineforge:escape', onEscapeEvent);
  }, [open, onClose]);

  const allItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [];

    // 1. 场次跳转
    scenes.forEach((scene, idx) => {
      const metaParts = [scene.intExt, scene.timeOfDay].filter(Boolean).join(' · ');
      const duration = formatDurationLabel(scene.estimatedSec);
      items.push({
        id: `scene-${scene.id}-${idx}`,
        group: 'scenes',
        groupLabel: '场次跳转',
        title: `${scene.label} · ${scene.location || '未命名场景'}`,
        subtitle: metaParts || scene.heading,
        meta: scene.estimatedSec > 0 ? duration : undefined,
        active: idx === activeSceneIndex,
        keywords: `场次 scene ${scene.label} ${scene.location} ${scene.heading} ${scene.intExt} ${scene.timeOfDay}`,
        icon: <Clapperboard className="h-3.5 w-3.5" />,
        run: () => onSelectScene(idx),
      });
    });

    // 2. 导演动作
    items.push(
      {
        id: 'action-agent-run',
        group: 'actions',
        groupLabel: '导演动作',
        title: '一键制片',
        subtitle: '启动 Pi 多阶段自动编剧、审稿、拆资产与分镜流程',
        keywords: '一键制片 agent pipeline 自动 生成 流水线',
        icon: <Sparkles className="h-3.5 w-3.5" />,
        run: onTriggerAgentRun,
      },
      {
        id: 'action-extract-assets',
        group: 'actions',
        groupLabel: '导演动作',
        title: '提取视觉资产',
        subtitle: '从当前剧本自动识别角色、场景与关键道具',
        keywords: '提取 视觉 资产 角色 场景 道具 visual bible extract',
        icon: <Users className="h-3.5 w-3.5" />,
        run: onExtractAssets,
      },
      {
        id: 'action-generate-shots',
        group: 'actions',
        groupLabel: '导演动作',
        title: 'AI 拆解镜头',
        subtitle: '围绕当前场次生成可拍分镜单元与提示词',
        keywords: 'ai 拆解 镜头 分镜 seedance shot storyboard',
        icon: <Wand2 className="h-3.5 w-3.5" />,
        run: onGenerateShots,
      },
      {
        id: 'action-export-fountain',
        group: 'actions',
        groupLabel: '导演动作',
        title: '导出 Fountain',
        subtitle: '将当前剧本导出为标准 .fountain 文本',
        keywords: '导出 export fountain 剧本 文件',
        icon: <Download className="h-3.5 w-3.5" />,
        run: onExportFountain,
      },
      {
        id: 'action-toggle-theme',
        group: 'actions',
        groupLabel: '导演动作',
        title: '切换昼夜主题',
        subtitle: theme === 'dark' ? '当前：暗房剪辑室 → 切换为暖纸白昼' : '当前：暖纸白昼 → 切换为暗房剪辑室',
        keywords: '切换 昼夜 主题 深色 浅色 暗房 白昼 theme dark light',
        icon:
          theme === 'dark' ? (
            <Sun className="h-3.5 w-3.5" />
          ) : (
            <Moon className="h-3.5 w-3.5" />
          ),
        run: onToggleTheme,
      }
    );

    // 3. 视图与抽屉
    items.push(
      {
        id: 'view-table',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '联排桌',
        subtitle: '左稿右镜的场次导演主工作台',
        shortcut: '⌘1',
        keywords: '联排桌 主视图 导演台 table workspace',
        icon: <Layers className="h-3.5 w-3.5" />,
        run: () => onChangeMode('table'),
      },
      {
        id: 'view-contact-sheet',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '全片胶片墙',
        subtitle: '横向巡检全片所有场次与已生成镜头画幅',
        shortcut: '⌘2',
        keywords: '全片 胶片墙 缩略图 contact sheet gallery',
        icon: <Film className="h-3.5 w-3.5" />,
        run: () => onChangeMode('contact_sheet'),
      },
      {
        id: 'drawer-archive',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '剧作档案',
        subtitle: '打开 8 步版本历史、导出与归档抽屉',
        shortcut: '⌘\\',
        keywords: '剧作 档案 版本 历史 导出 archive drawer',
        icon: <BookOpen className="h-3.5 w-3.5" />,
        run: onOpenArchiveDrawer,
      },
      {
        id: 'drawer-visual-bible',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '视觉圣经',
        subtitle: '管理全片角色、场景与道具参考设定',
        keywords: '视觉 圣经 资产 角色 场景 道具 visual bible',
        icon: <Users className="h-3.5 w-3.5" />,
        run: onOpenVisualBible,
      },
      {
        id: 'modal-pi-auth',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '模型与鉴权',
        subtitle: '切换模型、思考深度、OAuth 登录与 API Key',
        shortcut: '⌘,',
        keywords: '模型 鉴权 设置 oauth api key pi control',
        icon: <Cpu className="h-3.5 w-3.5" />,
        run: () => onOpenPiModal('auth'),
      },
      {
        id: 'modal-pi-media',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '生图与视频引擎',
        subtitle: '配置外部图像生成与视频生成接口密钥',
        keywords: '生图 视频 引擎 图像 接口 media config image video',
        icon: <ImageIcon className="h-3.5 w-3.5" />,
        run: () => onOpenPiModal('media'),
      },
      {
        id: 'view-new-slate',
        group: 'views',
        groupLabel: '视图与抽屉',
        title: '新建立项',
        subtitle: '返回开拍打板页创建新剧本或导入旧稿',
        keywords: '新建 立项 开拍 项目 new slate create',
        icon: <Plus className="h-3.5 w-3.5" />,
        run: onNewSlate,
      }
    );

    // 4. 切换项目
    recentProjects.forEach((proj) => {
      const title = (proj.name || '').trim() || '未命名剧本';
      items.push({
        id: `project-${proj.projectId}`,
        group: 'projects',
        groupLabel: '切换项目',
        title,
        subtitle: proj.concept || undefined,
        meta: (proj.updatedAt || '').slice(5, 10) || undefined,
        active: proj.projectId === activeProjectId,
        keywords: `项目 切换 project ${title} ${proj.concept || ''}`,
        icon: <FolderOpen className="h-3.5 w-3.5" />,
        run: () => onSelectProject(proj.projectId),
      });
    });

    return items;
  }, [
    scenes,
    activeSceneIndex,
    recentProjects,
    activeProjectId,
    theme,
    onSelectScene,
    onSelectProject,
    onNewSlate,
    onChangeMode,
    onOpenArchiveDrawer,
    onOpenVisualBible,
    onOpenPiModal,
    onTriggerAgentRun,
    onExtractAssets,
    onGenerateShots,
    onToggleTheme,
    onExportFountain,
  ]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.subtitle || '').toLowerCase().includes(q) ||
        item.groupLabel.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q)
    );
  }, [allItems, query]);

  const groupedSections = useMemo(() => {
    let cursor = 0;
    return GROUP_ORDER.map((g) => {
      const matches = filteredItems.filter((item) => item.group === g.id);
      const indexed = matches.map((item) => ({ item, flatIndex: cursor++ }));
      return { id: g.id, label: g.label, entries: indexed };
    }).filter((section) => section.entries.length > 0);
  }, [filteredItems]);

  // Clamp active index when query narrows results
  useEffect(() => {
    if (activeIndex >= filteredItems.length) {
      setActiveIndex(Math.max(0, filteredItems.length - 1));
    }
  }, [filteredItems.length, activeIndex]);

  // Ensure keyboard-focused item stays scrolled into view
  useEffect(() => {
    if (!open) return;
    const el = itemRefs.current[activeIndex];
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, open]);

  const executeItem = (item: CommandItem) => {
    onClose();
    item.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredItems.length === 0) return;
      setActiveIndex((prev) => (prev + 1) % filteredItems.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredItems.length === 0) return;
      setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredItems[activeIndex];
      if (target) {
        executeItem(target);
      }
    }
  };

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="command-palette-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16, ease: DIRECTOR_EASE }}
          onClick={onClose}
          className="no-print fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-4 pt-[12vh] backdrop-blur-[3px]"
          role="dialog"
          aria-modal="true"
          aria-label="导演快捷指令面板"
        >
          <motion.div
            key="command-palette-panel"
            variants={MODAL_VARIANTS}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleKeyDown}
            className="glass-panel flex max-h-[68vh] w-full max-w-[600px] flex-col overflow-hidden rounded-[10px] border border-[var(--color-border)] shadow-2xl"
          >
            {/* Search input */}
            <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--color-border)] px-4 py-3">
              <Search className="h-4 w-4 shrink-0 text-[var(--color-ink-muted)]" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                placeholder="搜索场次、导演动作、抽屉或近期项目…"
                className="h-7 min-w-0 flex-1 bg-transparent text-[14px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)] focus:outline-none"
                aria-label="搜索指令"
              />
              <kbd className="shrink-0 rounded-[4px] border border-[var(--color-border-strong)] bg-[var(--color-paper-muted)] px-1.5 py-0.5 font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                Esc
              </kbd>
            </div>

            {/* Grouped Results */}
            <div className="flex-1 overflow-y-auto px-2 py-2">
              {groupedSections.length === 0 ? (
                <div className="px-4 py-10 text-center text-[13px] text-[var(--color-ink-muted)]">
                  没有找到与「{query}」匹配的场次或指令
                </div>
              ) : (
                <div className="space-y-3">
                  {groupedSections.map((group) => (
                    <div key={group.id}>
                      <div className="px-2.5 pb-1 text-[11.5px] font-medium text-[var(--color-ink-muted)]">
                        {group.label}
                      </div>
                      <div className="space-y-0.5" role="listbox" aria-label={group.label}>
                        {group.entries.map(({ item, flatIndex }) => {
                          const selected = flatIndex === activeIndex;
                          return (
                            <button
                              key={item.id}
                              ref={(el) => {
                                itemRefs.current[flatIndex] = el;
                              }}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              onMouseEnter={() => setActiveIndex(flatIndex)}
                              onClick={() => executeItem(item)}
                              className={`flex w-full items-center justify-between gap-3 rounded-[6px] px-2.5 py-2 text-left transition-colors cursor-pointer ${
                                selected
                                  ? 'bg-[var(--color-accent-soft)] text-[var(--color-ink)]'
                                  : 'text-[var(--color-ink)] hover:bg-[var(--color-paper-muted)]'
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <span
                                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] border ${
                                    selected
                                      ? 'border-[var(--color-accent)]/35 bg-[var(--color-surface)] text-[var(--color-accent)]'
                                      : 'border-[var(--color-border)] bg-[var(--color-paper)] text-[var(--color-ink-muted)]'
                                  }`}
                                >
                                  {item.icon}
                                </span>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="truncate text-[13px] font-medium">
                                      {item.title}
                                    </span>
                                    {item.active ? (
                                      <span className="shrink-0 rounded-full bg-[var(--color-accent-soft)] px-1.5 py-[1px] text-[10.5px] font-medium text-[var(--color-accent)]">
                                        当前
                                      </span>
                                    ) : null}
                                  </div>
                                  {item.subtitle ? (
                                    <div className="truncate text-[11.5px] text-[var(--color-ink-muted)]">
                                      {item.subtitle}
                                    </div>
                                  ) : null}
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-2">
                                {item.meta ? (
                                  <span className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                                    {item.meta}
                                  </span>
                                ) : null}
                                {item.shortcut ? (
                                  <kbd className="rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-[1px] font-mono-tabular text-[10.5px] text-[var(--color-ink-muted)]">
                                    {item.shortcut}
                                  </kbd>
                                ) : null}
                                {selected ? (
                                  <CornerDownLeft className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                                ) : null}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Footer hints */}
            <div className="flex shrink-0 items-center justify-between border-t border-[var(--color-border)] bg-[var(--color-paper-muted)]/45 px-4 py-2 text-[11.5px] text-[var(--color-ink-muted)]">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-1 py-[0.5px] font-mono-tabular text-[10px]">
                    ↑↓
                  </kbd>
                  移动
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-1 py-[0.5px] font-mono-tabular text-[10px]">
                    ↵
                  </kbd>
                  执行
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-1 py-[0.5px] font-mono-tabular text-[10px]">
                    Esc
                  </kbd>
                  关闭
                </span>
              </div>
              <span className="font-mono-tabular">
                {filteredItems.length} 项指令
              </span>
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
