import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import type { ReactNode } from 'react'

const illustrations = {
  folder: (
    <>
      <path className="fill-muted" d="M20 65l-4-43q0-4 4-4h22l7 7h39q4 0 4 4v36Z" />
      <g transform="rotate(-9 58 35)">
        <rect className="fill-card" x="35" y="9" width="47" height="48" rx="3" />
        <path d="M44 19h17m-17 6h28" opacity=".65" />
      </g>
      <path className="fill-muted" d="M24 65q-4 0-3-5l6-23q1-4 5-4h64q4 0 3 4l-7 25q-1 3-5 3Z" />
      <path d="M53 44h14" />
    </>
  ),
  records: (
    <>
      <rect
        className="fill-muted"
        x="34"
        y="12"
        width="48"
        height="49"
        rx="4"
        transform="rotate(9 58 36)"
      />
      <rect className="fill-card" x="28" y="16" width="48" height="49" rx="4" />
      <path d="M38 28h16m-16 9h28m-28 8h28m-28 8h18" />
    </>
  ),
  interrupted: (
    <>
      <path className="fill-muted" d="M33 46l12 4 9-6 11 5 12-5v17q0 4-4 4H37q-4 0-4-4Z" />
      <path d="M43 56h17" />
      <g transform="rotate(-7 55 27)">
        <path className="fill-card" d="M33 38V14q0-4 4-4h28l12 12v14l-12 5-11-5-9 6Z" />
        <path className="fill-muted" d="M65 10v9q0 3 3 3h9" />
        <path d="M43 21h12m-12 8h22" />
      </g>
    </>
  ),
  search: (
    <>
      <circle className="fill-muted" cx="48" cy="34" r="23" />
      <circle className="fill-card" cx="48" cy="34" r="17" />
      <path className="fill-muted" d="M67 47l18 12a3.5 3.5 0 0 1-4 6L63 51Z" />
      <path d="M41 34h14" />
    </>
  ),
  mail: (
    <>
      <rect className="fill-muted" x="22" y="21" width="70" height="44" rx="5" />
      <path d="M24 63l27-22h12l27 22" />
      <path className="fill-card" d="M23 23l30 24q4 3 8 0l30-24q-1-2-4-2H27q-3 0-4 2Z" />
    </>
  ),
}

export type ListIllustration = keyof typeof illustrations

export function ListEmptyState({
  illustration = 'records',
  title,
  className,
  children,
}: {
  readonly illustration?: ListIllustration
  readonly title: string
  readonly className?: string
  readonly children?: ReactNode
}) {
  return (
    <Empty className={className}>
      <EmptyHeader
        role={illustration === 'interrupted' ? 'alert' : 'status'}
        className="text-muted-foreground gap-3"
      >
        <svg
          aria-hidden="true"
          width="114"
          height="76"
          viewBox="0 0 114 76"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="opacity-55"
        >
          <path d="M9 65h95" />
          {illustrations[illustration]}
        </svg>
        <EmptyTitle className="text-sm font-normal tracking-normal">{title}</EmptyTitle>
      </EmptyHeader>
      {children}
    </Empty>
  )
}
