import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react';

export interface SectionLabelProps {
  children: ReactNode;
  className?: string;
  action?: ReactNode;
}

export function SectionLabel({ children, className = '', action }: SectionLabelProps) {
  return (
    <div className={`flex items-center justify-between gap-2 ${className}`}>
      <h3 className="text-[12px] font-medium tracking-[0.04em] text-ink-muted">{children}</h3>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export interface EditorialCardProps {
  children: ReactNode;
  className?: string;
  padding?: 'none' | 'sm' | 'md' | 'lg';
  tone?: 'surface' | 'paper' | 'muted';
}

const CARD_PADDING: Record<NonNullable<EditorialCardProps['padding']>, string> = {
  none: '',
  sm: 'p-4',
  md: 'p-6',
  lg: 'p-8',
};

const CARD_TONE: Record<NonNullable<EditorialCardProps['tone']>, string> = {
  surface: 'bg-surface border-paper-border editorial-card',
  paper: 'bg-paper border-paper-border',
  muted: 'bg-paper-muted border-paper-border',
};

export function EditorialCard({
  children,
  className = '',
  padding = 'md',
  tone = 'surface',
}: EditorialCardProps) {
  return (
    <div
      className={`rounded-[6px] border ${CARD_TONE[tone]} ${CARD_PADDING[padding]} ${className}`}
    >
      {children}
    </div>
  );
}

export type EditorialButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type EditorialButtonSize = 'sm' | 'md';

export interface EditorialButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: EditorialButtonVariant;
  size?: EditorialButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

const BUTTON_VARIANTS: Record<EditorialButtonVariant, string> = {
  primary:
    'bg-accent text-white border border-accent hover:bg-accent-hover hover:border-accent-hover disabled:opacity-50',
  secondary:
    'bg-surface text-ink border border-paper-border hover:bg-paper-muted hover:border-border-strong disabled:opacity-50',
  ghost:
    'bg-transparent text-ink-muted border border-transparent hover:bg-paper-muted hover:text-ink disabled:opacity-50',
  danger:
    'bg-surface text-danger border border-danger/35 hover:bg-danger-soft disabled:opacity-50',
};

const BUTTON_SIZES: Record<EditorialButtonSize, string> = {
  sm: 'h-8 px-3 text-[12px] gap-1.5',
  md: 'h-9 px-4 text-[13px] gap-2',
};

export function EditorialButton({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  children,
  className = '',
  disabled,
  type = 'button',
  ...rest
}: EditorialButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center whitespace-nowrap rounded-[4px] font-medium transition-colors cursor-pointer disabled:cursor-not-allowed ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${className}`}
      {...rest}
    >
      {loading ? (
        <span
          className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-current border-t-transparent"
          aria-hidden="true"
        />
      ) : (
        icon
      )}
      {children}
    </button>
  );
}

export type StatusPillTone = 'ok' | 'warn' | 'info' | 'neutral' | 'accent' | 'danger';

export interface StatusPillProps {
  children: ReactNode;
  tone?: StatusPillTone;
  dot?: boolean;
  className?: string;
}

const PILL_STYLES: Record<StatusPillTone, { wrap: string; dot: string }> = {
  ok: { wrap: 'bg-ok-soft text-ok', dot: 'bg-ok' },
  warn: { wrap: 'bg-warn-soft text-warn', dot: 'bg-warn' },
  info: { wrap: 'bg-info-soft text-info', dot: 'bg-info' },
  neutral: { wrap: 'bg-paper-muted text-ink-muted', dot: 'bg-ink-muted' },
  accent: { wrap: 'bg-accent-soft text-accent', dot: 'bg-accent' },
  danger: { wrap: 'bg-danger-soft text-danger', dot: 'bg-danger' },
};

export function StatusPill({
  children,
  tone = 'neutral',
  dot = false,
  className = '',
}: StatusPillProps) {
  const styles = PILL_STYLES[tone];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-medium leading-[18px] whitespace-nowrap ${styles.wrap} ${className}`}
    >
      {dot ? (
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${styles.dot}`} aria-hidden="true" />
      ) : null}
      {children}
    </span>
  );
}

export interface ThinkingDisclosureProps {
  thinking: string;
  isStreaming?: boolean;
  durationSec?: number | null;
  defaultOpen?: boolean;
  title?: string;
  className?: string;
}

export function ThinkingDisclosure({
  thinking,
  isStreaming = false,
  durationSec,
  defaultOpen = false,
  title = '思考过程',
  className = '',
}: ThinkingDisclosureProps) {
  const [open, setOpen] = useState(defaultOpen || isStreaming);
  const [userCollapsed, setUserCollapsed] = useState(false);

  useEffect(() => {
    if (isStreaming && !userCollapsed) {
      setOpen(true);
    }
    if (!isStreaming) {
      setUserCollapsed(false);
    }
  }, [isStreaming, userCollapsed]);

  const expanded = open;

  return (
    <div
      className={`rounded-[6px] border border-paper-border bg-paper overflow-hidden ${className}`}
    >
      <button
        type="button"
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            if (isStreaming && !next) setUserCollapsed(true);
            return next;
          });
        }}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-paper-muted/70 cursor-pointer"
        aria-expanded={expanded}
      >
        <div className="flex items-center gap-2 min-w-0">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          )}
          <span className="text-[12px] font-medium text-ink">{title}</span>
          {isStreaming ? (
            <span className="inline-flex items-center gap-1 text-[12px] text-accent">
              <span className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
              推演中
            </span>
          ) : null}
        </div>
        {typeof durationSec === 'number' && durationSec > 0 ? (
          <span className="font-mono-tabular text-[12px] text-ink-muted">
            {durationSec.toFixed(1)}s
          </span>
        ) : thinking ? (
          <span className="font-mono-tabular text-[12px] text-ink-muted">
            {thinking.length} 字
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div className="border-t border-paper-border px-3 py-2.5 max-h-[260px] overflow-y-auto">
          {thinking ? (
            <p className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[20px] text-ink-muted">
              {thinking}
              {isStreaming ? <span className="streaming-cursor" aria-hidden="true" /> : null}
            </p>
          ) : (
            <p className="text-[12px] text-ink-muted/80">
              {isStreaming ? '正在等待模型展开推理…' : '本轮生成尚未产生可展开的推理记录。'}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

export interface EmptySheetStateProps {
  eyebrow?: string;
  title: string;
  description: string;
  icon?: ReactNode;
  children?: ReactNode;
  className?: string;
}

export function EmptySheetState({
  eyebrow,
  title,
  description,
  icon,
  children,
  className = '',
}: EmptySheetStateProps) {
  return (
    <div
      className={`editorial-card mx-auto flex max-w-[540px] flex-col items-center justify-center rounded-[6px] border border-paper-border bg-surface px-8 py-12 text-center ${className}`}
    >
      <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-full border border-paper-border bg-paper text-accent">
        {icon ?? <Sparkles className="h-4 w-4" />}
      </div>
      {eyebrow ? (
        <span className="mb-2 text-[12px] font-medium tracking-[0.06em] text-ink-muted">
          {eyebrow}
        </span>
      ) : null}
      <h2 className="font-display text-[24px] leading-[34px] font-semibold text-ink">
        {title}
      </h2>
      <p className="mt-2 max-w-[420px] text-[14px] leading-[22px] text-ink-muted">
        {description}
      </p>
      {children ? <div className="mt-6 w-full">{children}</div> : null}
    </div>
  );
}
