import { createElement, type ReactNode } from 'react';
import { motion, type HTMLMotionProps, type Transition, type Variants } from 'motion/react';

/**
 * CineForge Cinema Physics Motion System
 * Grounded in physical filmmaking metaphors:
 * - DIRECTOR_EASE: weighted lens deceleration
 * - PAPER_SPRING: archival folio slide & snap
 * - SEAL_SPRING: vermilion approval stamp impact
 */

export const DIRECTOR_EASE = [0.22, 1, 0.36, 1] as const;

export const PAPER_SPRING: Transition = {
  type: 'spring',
  stiffness: 320,
  damping: 32,
  mass: 0.9,
};

export const SEAL_SPRING: Transition = {
  type: 'spring',
  stiffness: 460,
  damping: 24,
  mass: 0.7,
};

export const QUICK_TRANSITION: Transition = {
  duration: 0.22,
  ease: DIRECTOR_EASE,
};

/** Act 1 -> Act 2: Opening slate unfolds into the Director's Table */
export const SLATE_UNFOLD_VARIANTS: Variants = {
  initial: { opacity: 0, scale: 0.975, filter: 'blur(4px)' },
  animate: {
    opacity: 1,
    scale: 1,
    filter: 'blur(0px)',
    transition: { duration: 0.42, ease: DIRECTOR_EASE },
  },
  exit: {
    opacity: 0,
    scale: 0.97,
    filter: 'blur(4px)',
    transition: { duration: 0.24, ease: DIRECTOR_EASE },
  },
};

/** Screenplay panel opens from center seam */
export const TABLE_LEFT_VARIANTS: Variants = {
  initial: { opacity: 0, x: -18, filter: 'blur(2px)' },
  animate: {
    opacity: 1,
    x: 0,
    filter: 'blur(0px)',
    transition: { duration: 0.46, ease: DIRECTOR_EASE },
  },
};

export const TABLE_RIGHT_VARIANTS: Variants = {
  initial: { opacity: 0, x: 18, filter: 'blur(2px)' },
  animate: {
    opacity: 1,
    x: 0,
    filter: 'blur(0px)',
    transition: { duration: 0.46, delay: 0.05, ease: DIRECTOR_EASE },
  },
};

/** Scene switch: subtle lens rack-focus on manuscript sheet */
export const RACK_FOCUS_VARIANTS: Variants = {
  initial: { opacity: 0, y: 8, filter: 'blur(2.5px)' },
  animate: {
    opacity: 1,
    y: 0,
    filter: 'blur(0px)',
    transition: { duration: 0.34, ease: DIRECTOR_EASE },
  },
  exit: {
    opacity: 0,
    y: -6,
    filter: 'blur(2px)',
    transition: { duration: 0.16, ease: DIRECTOR_EASE },
  },
};

/** Right-side storyboard card stagger */
export const SHOT_LIST_VARIANTS: Variants = {
  initial: {},
  animate: {
    transition: { staggerChildren: 0.045, delayChildren: 0.03 },
  },
};

export const SHOT_ITEM_VARIANTS: Variants = {
  initial: { opacity: 0, y: 12, scale: 0.985 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.36, ease: DIRECTOR_EASE },
  },
  exit: {
    opacity: 0,
    y: -6,
    scale: 0.985,
    transition: { duration: 0.18, ease: DIRECTOR_EASE },
  },
};

/** Top agent filmstrip drop-down */
export const FILMSTRIP_VARIANTS: Variants = {
  initial: { opacity: 0, y: -16, height: 0 },
  animate: {
    opacity: 1,
    y: 0,
    height: 'auto',
    transition: { duration: 0.32, ease: DIRECTOR_EASE },
  },
  exit: {
    opacity: 0,
    y: -12,
    height: 0,
    transition: { duration: 0.2, ease: DIRECTOR_EASE },
  },
};

/** Side-sliding editorial drawers (Script Archive / Visual Bible) */
export const DRAWER_VARIANTS: Variants = {
  initial: { x: '100%', opacity: 0.92 },
  animate: {
    x: 0,
    opacity: 1,
    transition: { type: 'spring', stiffness: 360, damping: 36, mass: 0.9 },
  },
  exit: {
    x: '100%',
    opacity: 0.9,
    transition: { duration: 0.22, ease: DIRECTOR_EASE },
  },
};

/** Frosted modal overlay (Pi Control / Command Palette) */
export const MODAL_VARIANTS: Variants = {
  initial: { opacity: 0, scale: 0.96, y: 8 },
  animate: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { type: 'spring', stiffness: 400, damping: 34, mass: 0.85 },
  },
  exit: {
    opacity: 0,
    scale: 0.97,
    y: 6,
    transition: { duration: 0.16, ease: DIRECTOR_EASE },
  },
};

/**
 * 3-cell film sprocket breathing pulse for Pi thinking / streaming.
 * Replaces generic circular spinners with a calm cinema projector rhythm.
 */
export function FilmSprocketPulse({
  className = '',
  label,
}: {
  className?: string;
  label?: string;
}) {
  return createElement(
    'span',
    {
      className: `inline-flex items-center gap-1 ${className}`.trim(),
      role: 'status',
      'aria-label': label || '生成中',
    },
    [0, 1, 2].map((i) =>
      createElement(motion.span, {
        key: i,
        className: 'inline-block h-[6px] w-[4px] rounded-[1px] bg-[var(--color-accent)]',
        animate: { opacity: [0.22, 1, 0.22], scaleY: [0.75, 1.05, 0.75] },
        transition: {
          duration: 1.05,
          repeat: Infinity,
          ease: 'easeInOut',
          delay: i * 0.18,
        },
      })
    )
  );
}

/**
 * Vermilion Director Approval Stamp ("已准拍").
 * Fires on approval gate sign-off with weighted spring impact and ink ring ripple.
 */
export function DirectorApprovalStamp({
  label = '已准拍',
  sublabel,
  className = '',
}: {
  label?: string;
  sublabel?: string;
  className?: string;
}) {
  return createElement(
    'div',
    { className: `relative inline-flex items-center justify-center ${className}`.trim() },
    createElement(motion.span, {
      'aria-hidden': true,
      className:
        'pointer-events-none absolute inset-0 rounded-[4px] border border-[var(--color-accent)]',
      initial: { scale: 0.85, opacity: 0.65 },
      animate: { scale: 1.75, opacity: 0 },
      transition: { duration: 0.62, ease: DIRECTOR_EASE },
    }),
    createElement(
      motion.div,
      {
        initial: { scale: 1.7, rotate: -16, opacity: 0 },
        animate: { scale: 1, rotate: -4, opacity: 1 },
        transition: SEAL_SPRING,
        className:
          'relative rounded-[3px] border-[1.5px] border-[var(--color-accent)] bg-[var(--color-accent-soft)]/85 px-3 py-1 text-[var(--color-accent)] shadow-sm',
      },
      createElement(
        'span',
        { className: 'block font-display text-[13px] font-bold tracking-[0.18em] leading-none' },
        label
      ),
      sublabel
        ? createElement(
            'span',
            {
              className:
                'mt-0.5 block text-center font-mono-tabular text-[9px] tracking-[0.06em] opacity-80 leading-none',
            },
            sublabel
          )
        : null
    )
  );
}

/**
 * Darkroom Media Frame: freshly generated frames develop from muted blur to sharp color
 * like photographic paper in a darkroom tray. Persisted historical frames render sharp directly.
 */
export function DarkroomMediaFrame({
  isFresh = false,
  className = '',
  children,
  ...rest
}: Omit<HTMLMotionProps<'div'>, 'children'> & {
  isFresh?: boolean;
  children?: ReactNode;
}) {
  return createElement(
    motion.div,
    {
      ...rest,
      className: `relative overflow-hidden ${className}`.trim(),
      initial: isFresh
        ? {
            filter: 'blur(12px) saturate(0.28) brightness(0.92)',
            scale: 1.03,
            opacity: 0.6,
          }
        : { opacity: 1 },
      animate: {
        filter: 'blur(0px) saturate(1) brightness(1)',
        scale: 1,
        opacity: 1,
      },
      transition: isFresh
        ? { duration: 0.72, ease: DIRECTOR_EASE }
        : { duration: 0.2, ease: DIRECTOR_EASE },
    },
    children
  );
}
