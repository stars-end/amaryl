/** The Amaryl four-point star (brand mark) and the solid star used for agy panes. */
export function Emblem({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 1L14.8 9.2L23 12L14.8 14.8L12 23L9.2 14.8L1 12L9.2 9.2L12 1ZM12 8.2L10.7 10.7L8.2 12L10.7 13.3L12 15.8L13.3 13.3L15.8 12L13.3 10.7L12 8.2Z" />
    </svg>
  )
}

export function AgyStar({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 1L14.8 9.2L23 12L14.8 14.8L12 23L9.2 14.8L1 12L9.2 9.2L12 1Z" />
    </svg>
  )
}
