import { useEffect } from 'react'

interface ListKeys {
  count: number
  selected: number
  setSelected: (index: number) => void
  onOpen: (index: number) => void
}

/**
 * j / ArrowDown and k / ArrowUp move the selected row; Enter opens it.
 * The handler stays out of the way while the user types in the search box,
 * and while any dialog is open.
 */
export function useListKeys({ count, selected, setSelected, onOpen }: ListKeys) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (document.querySelector('dialog[open]')) return

      if (event.key === 'j' || event.key === 'ArrowDown') {
        if (count === 0) return
        event.preventDefault()
        setSelected(selected < 0 ? 0 : (selected + 1) % count)
      } else if (event.key === 'k' || event.key === 'ArrowUp') {
        if (count === 0) return
        event.preventDefault()
        setSelected(selected < 0 ? count - 1 : (selected - 1 + count) % count)
      } else if (event.key === 'Enter' && selected >= 0 && selected < count) {
        event.preventDefault()
        onOpen(selected)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [count, selected, setSelected, onOpen])

  useEffect(() => {
    if (selected < 0) return
    document
      .querySelector<HTMLElement>('[data-issue-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [selected])
}
