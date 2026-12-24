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
      <h3 className="text-[12px] font-medium tracking-[0.04em] text-[#57534E]">{children}</h3>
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
  surface: 'bg-[#FFFFFF] border-[#E5E0D8]',
  paper: 'bg-[#FAF8F5] border-[#E5E0D8]',
  muted: 'bg-[#F2EFE9] border-[#E5E0D8]',
};

export function EditorialCard({
  children,
  className = '',
  padding = 'md',
  tone = 'surface',
}: EditorialCardProps) {
  return (
    <div
      className={`rounded-[6px] border ${CARD_TONE[tone]} ${CARD_PADDING[padding]} ${
        tone === 'surface' ? 'shadow-[0_1px_2px_rgba(28,25,23,0.03)]' : ''
      } ${className}`}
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
    'bg-[#8C3B2B] text-[#FFFFFF] border border-[#8C3B2B] hover:bg-[#733022] hover:border-[#733022] disabled:opacity-50',
  secondary:
    'bg-[#FFFFFF] text-[#1C1917] border border-[#E5E0D8] hover:bg-[#F2EFE9] hover:border-[#D6CFC3] disabled:opacity-50',
  ghost:
    'bg-transparent text-[#57534E] border border-transparent hover:bg-[#F2EFE9] hover:text-[#1C1917] disabled:opacity-50',
  danger:
    'bg-[#FFFFFF] text-[#B91C1C] border border-[#FECACA] hover:bg-[#FEE2E2]/60 disabled:opacity-50',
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
  ok: { wrap: 'bg-[#DCFCE7] text-[#15803D]', dot: 'bg-[#15803D]' },
  warn: { wrap: 'bg-[#FEF3C7] text-[#B45309]', dot: 'bg-[#B45309]' },
  info: { wrap: 'bg-[#DBEAFE] text-[#1D4ED8]', dot: 'bg-[#1D4ED8]' },
  neutral: { wrap: 'bg-[#F2EFE9] text-[#57534E]', dot: 'bg-[#57534E]' },
  accent: { wrap: 'bg-[#F5EBE8] text-[#8C3B2B]', dot: 'bg-[#8C3B2B]' },
  danger: { wrap: 'bg-[#FEE2E2] text-[#B91C1C]', dot: 'bg-[#B91C1C]' },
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
      className={`rounded-[6px] border border-[#E5E0D8] bg-[#FAF8F5] overflow-hidden ${className}`}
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
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-[#F2EFE9]/70 cursor-pointer"
        aria-expanded={expanded}
      >
        <div className="flex items-center gap-2 min-w-0">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#57534E]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#57534E]" />
          )}
          <span className="text-[12px] font-medium text-[#1C1917]">{title}</span>
          {isStreaming ? (
            <span className="inline-flex items-center gap-1 text-[12px] text-[#8C3B2B]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#8C3B2B] animate-pulse" />
              推演中
            </span>
          ) : null}
        </div>
        {typeof durationSec === 'number' && durationSec > 0 ? (
          <span className="font-mono-tabular text-[12px] text-[#57534E]">
            {durationSec.toFixed(1)}s
          </span>
        ) : thinking ? (
          <span className="font-mono-tabular text-[12px] text-[#57534E]">
            {thinking.length} 字
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div className="border-t border-[#E5E0D8] px-3 py-2.5 max-h-[260px] overflow-y-auto">
          {thinking ? (
            <p className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[20px] text-[#57534E]">
              {thinking}
              {isStreaming ? <span className="streaming-cursor" aria-hidden="true" /> : null}
            </p>
          ) : (
            <p className="text-[12px] text-[#57534E]/80">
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
      className={`mx-auto flex max-w-[540px] flex-col items-center justify-center rounded-[6px] border border-[#E5E0D8] bg-[#FFFFFF] px-8 py-12 text-center shadow-[0_1px_2px_rgba(28,25,23,0.03)] ${className}`}
    >
      <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-full border border-[#E5E0D8] bg-[#FAF8F5] text-[#8C3B2B]">
        {icon ?? <Sparkles className="h-4 w-4" />}
      </div>
      {eyebrow ? (
        <span className="mb-2 text-[12px] font-medium tracking-[0.06em] text-[#57534E]">
          {eyebrow}
        </span>
      ) : null}
      <h2 className="font-display text-[24px] leading-[34px] font-semibold text-[#1C1917]">
        {title}
      </h2>
      <p className="mt-2 max-w-[420px] text-[14px] leading-[22px] text-[#57534E]">
        {description}
      </p>
      {children ? <div className="mt-6 w-full">{children}</div> : null}
    </div>
  );
}
