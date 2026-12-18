import { useCallback, useEffect, useState } from 'react'

export type FleetTab = 'activity' | 'usage' | 'evals' | 'speed'
export type IssuesFilter = 'active' | 'focus' | 'triage' | 'all'

export type Route =
  | { name: 'home'; track?: string }
  | { name: 'needs'; id?: string }
  | { name: 'fleet'; tab?: FleetTab }
  | { name: 'issues'; filter?: IssuesFilter }
  | { name: 'session'; target?: string }

export type RouteName = Route['name']

function normalizeIssuesFilter(raw: string | null): IssuesFilter {
  switch (raw) {
    case 'focus':
      return 'focus'
    case 'triage':
      return 'triage'
    case 'all':
      return 'all'
    default:
      return 'active'
  }
}

export function parseHash(hash: string): Route {
  const [rawPath, rawQuery = ''] = hash.replace(/^#\/?/, '').split('?', 2)
  const parts = rawPath.split('/').filter(Boolean).map(decodeURIComponent)
  const params = new URLSearchParams(rawQuery)
  switch (parts[0]) {
    case 'needs':
    case 'needs-you':
      return parts[1] ? { name: 'needs', id: parts[1] } : { name: 'needs' }
    case 'issues':
      return { name: 'issues', filter: normalizeIssuesFilter(params.get('filter')) }
    case 'work':
      return { name: 'issues', filter: 'active' }
    case 'triage':
      return { name: 'issues', filter: 'triage' }
    case 'all':
      return { name: 'issues', filter: 'all' }
    case 'fleet': {
      const rawTab = params.get('tab')
      const tab: FleetTab =
        rawTab === 'usage' ? 'usage' : rawTab === 'evals' ? 'evals' : rawTab === 'speed' ? 'speed' : 'activity'
      return { name: 'fleet', tab }
    }
    case 's':
      return parts[1] ? { name: 'session', target: parts.slice(1).join('/') } : { name: 'session' }
    default: {
      const track = (params.get('track') || '').trim()
      return track ? { name: 'home', track } : { name: 'home' }
    }
  }
}

export function routeHash(route: Route): string {
  switch (route.name) {
    case 'needs':
      return route.id ? `#/needs/${encodeURIComponent(route.id)}` : '#/needs'
    case 'fleet':
      if (route.tab === 'usage') return '#/fleet?tab=usage'
      if (route.tab === 'evals') return '#/fleet?tab=evals'
      if (route.tab === 'speed') return '#/fleet?tab=speed'
      return '#/fleet'
    case 'issues':
      if (route.filter && route.filter !== 'active') return `#/issues?filter=${encodeURIComponent(route.filter)}`
      return '#/issues'
    case 'session':
      return route.target ? `#/s/${encodeURIComponent(route.target)}` : '#/s'
    case 'home':
      return route.track ? `#/?track=${encodeURIComponent(route.track)}` : '#/'
  }
}

export function useRoute(): [Route, (route: Route, opts?: { replace?: boolean }) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash))

  useEffect(() => {
    const sync = () => setRoute(parseHash(window.location.hash))
    window.addEventListener('hashchange', sync)
    window.addEventListener('popstate', sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('popstate', sync)
    }
  }, [])

  const navigate = useCallback((next: Route, opts?: { replace?: boolean }) => {
    const hash = routeHash(next)
    if (hash !== window.location.hash) {
      if (opts?.replace) window.history.replaceState(null, '', hash)
      else window.history.pushState(null, '', hash)
    }
    setRoute(next)
  }, [])

  return [route, navigate]
}
