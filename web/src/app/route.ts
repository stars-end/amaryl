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
  /** Paired Strategy workspace (#/strategy/*); a bare `#/strategy` opens the paired view. */
  | { name: 'strategy'; section?: StrategySection; topicId?: string }
  /** Directly addressable workspace window (`#/w/execution`, `#/w/strategy`, `#/w/<id>`). */
  | { name: 'workspace'; workspace: string; section?: StrategySection; topicId?: string }
  | { name: 'session'; target?: string }

export type RouteName = Route['name']

/** The workspace id a route belongs to; legacy routes use the execution workspace. */
export const DEFAULT_WORKSPACE = 'execution'
export const STRATEGY_WORKSPACE = 'strategy'
export const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function normalizeWorkspaceId(raw: string | null | undefined): string | null {
  const id = (raw || '').trim().toLowerCase()
  if (!id || !WORKSPACE_ID_RE.test(id)) return null
  return id
}

/** The layout/notification workspace for any route. */
export function workspaceForRoute(route: Route): string {
  if (route.name === 'workspace') return route.workspace
  if (route.name === 'strategy') return STRATEGY_WORKSPACE
  return DEFAULT_WORKSPACE
}

type StrategyRoute =
  | Extract<Route, { name: 'strategy' }>
  | (Extract<Route, { name: 'workspace' }> & { workspace: typeof STRATEGY_WORKSPACE })

/** Both #/strategy/* and #/w/strategy/* render the paired Strategy workspace. */
export function isStrategyRoute(route: Route): route is StrategyRoute {
  if (route.name === 'strategy') return true
  return route.name === 'workspace' && route.workspace === STRATEGY_WORKSPACE
}

function parseStrategySection(parts: string[], offset: number): Pick<Extract<Route, { name: 'strategy' }>, 'section' | 'topicId'> {
  switch (parts[offset]) {
    case 'overview':
      return { section: 'overview' }
    case 'discussions':
      return parts[offset + 1]
        ? { section: 'discussions', topicId: parts[offset + 1] }
        : { section: 'discussions' }
    case 'decisions':
      return { section: 'decisions' }
    case 'research':
      return { section: 'research' }
    default:
      return {}
  }
}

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
      // A bare #/strategy opens the paired Strategy view; explicit sections stay addressable.
      return { name: 'strategy', ...parseStrategySection(parts, 1) }
    }
    case 'w': {
      // Directly addressable workspace windows: #/w/execution, #/w/strategy, #/w/<id>.
      // Unknown/malformed ids fall back to home rather than mounting an arbitrary workspace.
      const workspace = normalizeWorkspaceId(parts[1])
      if (!workspace) return { name: 'home' }
      if (workspace === STRATEGY_WORKSPACE) {
        return { name: 'workspace', workspace, ...parseStrategySection(parts, 2) }
      }
      return { name: 'workspace', workspace }
    }
    default:
      return { name: 'home' }
  }
}

/**
 * Keep Strategy section navigation inside the route family the user arrived on:
 * #/w/strategy/* stays #/w/strategy/*, #/strategy/* stays #/strategy/*.
 */
export function workspaceRouteFor(current: Route, next: Route): Route {
  if (
    current.name === 'workspace' &&
    current.workspace === STRATEGY_WORKSPACE &&
    next.name === 'strategy'
  ) {
    return {
      name: 'workspace',
      workspace: STRATEGY_WORKSPACE,
      ...(next.section ? { section: next.section } : {}),
      ...(next.topicId ? { topicId: next.topicId } : {}),
    }
  }
  return next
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
    case 'workspace': {
      const base = `#/w/${encodeURIComponent(route.workspace)}`
      if (route.workspace !== STRATEGY_WORKSPACE) return base
      if (route.section === 'discussions')
        return route.topicId
          ? `${base}/discussions/${encodeURIComponent(route.topicId)}`
          : `${base}/discussions`
      if (route.section === 'decisions') return `${base}/decisions`
      if (route.section === 'research') return `${base}/research`
      if (route.section === 'overview') return `${base}/overview`
      return base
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
