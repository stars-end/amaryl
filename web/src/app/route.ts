import { useCallback, useEffect, useState } from 'react'

export type FleetTab = 'activity' | 'usage' | 'evals' | 'speed'
export type IssuesFilter = 'active' | 'focus' | 'triage' | 'all'
export type StrategySection = 'overview' | 'discussions' | 'decisions' | 'research'

export type Route =
  | { name: 'home' }
  | { name: 'needs'; id?: string }
  | { name: 'fleet'; tab?: FleetTab }
  /** `track` is a `<repo>:<track_id>` key: Issues scoped to that track's issues (the All filter). */
  | { name: 'issues'; filter?: IssuesFilter; track?: string }
  /** `repo` narrows the gallery to one repository; `artifactId` is the open artifact (`a`). */
  | { name: 'artifacts'; repo?: string; artifactId?: string }
  /** `artifactId` names one stored `*.review.json` artifact to load (`artifact`). */
  | { name: 'review'; artifactId?: string }
  /** Read-only Strategy destination; a bare `#/strategy` opens Overview. */
  | { name: 'strategy'; section?: StrategySection; topicId?: string }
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
  const track = (params.get('track') || '').trim()
  switch (parts[0]) {
    case 'needs':
    case 'needs-you':
      return parts[1] ? { name: 'needs', id: parts[1] } : { name: 'needs' }
    case 'issues':
      return track
        ? { name: 'issues', filter: 'all', track }
        : { name: 'issues', filter: normalizeIssuesFilter(params.get('filter')) }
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
    case 'artifacts': {
      // The bare path lists every repo. Blank params read as absent, so `?repo=` is not a
      // filter for a repository named "" (which the server would refuse).
      const repo = (params.get('repo') || '').trim()
      const artifactId = (params.get('a') || '').trim()
      return {
        name: 'artifacts',
        ...(repo ? { repo } : {}),
        ...(artifactId ? { artifactId } : {}),
      }
    }
    case 'review': {
      const artifactId = (params.get('artifact') || '').trim()
      return { name: 'review', ...(artifactId ? { artifactId } : {}) }
    }
    case 'strategy': {
      // A bare #/strategy opens Overview; the explicit section paths stay addressable.
      switch (parts[1]) {
        case 'overview':
          return { name: 'strategy', section: 'overview' }
        case 'discussions':
          return parts[2]
            ? { name: 'strategy', section: 'discussions', topicId: parts[2] }
            : { name: 'strategy', section: 'discussions' }
        case 'decisions':
          return { name: 'strategy', section: 'decisions' }
        case 'research':
          return { name: 'strategy', section: 'research' }
        default:
          return { name: 'strategy' }
      }
    }
    default:
      return { name: 'home' }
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
      if (route.track) return `#/issues?track=${encodeURIComponent(route.track)}`
      if (route.filter && route.filter !== 'active') return `#/issues?filter=${encodeURIComponent(route.filter)}`
      return '#/issues'
    case 'session':
      return route.target ? `#/s/${encodeURIComponent(route.target)}` : '#/s'
    case 'artifacts': {
      const query = new URLSearchParams()
      if (route.repo) query.set('repo', route.repo)
      if (route.artifactId) query.set('a', route.artifactId)
      const search = query.toString()
      return search ? `#/artifacts?${search}` : '#/artifacts'
    }
    case 'review':
      return route.artifactId ? `#/review?artifact=${encodeURIComponent(route.artifactId)}` : '#/review'
    case 'strategy': {
      if (route.section === 'discussions')
        return route.topicId
          ? `#/strategy/discussions/${encodeURIComponent(route.topicId)}`
          : '#/strategy/discussions'
      if (route.section === 'decisions') return '#/strategy/decisions'
      if (route.section === 'research') return '#/strategy/research'
      if (route.section === 'overview') return '#/strategy/overview'
      return '#/strategy'
    }
    case 'home':
      return '#/'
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
