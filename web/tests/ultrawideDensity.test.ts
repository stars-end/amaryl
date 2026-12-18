import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  FLEET_CONTENT_CAP,
  HOME_CONTENT_CAP,
  HOME_HEADER_CAP,
} from '../src/lib/layoutCaps.ts'

const read = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
const smoke = readFileSync(new URL('../smoke/smoke.mjs', import.meta.url), 'utf8')

describe('ultrawide density layout (bd-l0134.2)', () => {
  it('keeps Home and Fleet content caps on the shared wide/ultra variants', () => {
    assert.equal(HOME_CONTENT_CAP, 'max-w-[1224px] min-wide:max-w-[1680px] min-ultra:max-w-[2040px]')
    assert.equal(HOME_HEADER_CAP, 'max-w-[1280px] min-wide:max-w-[1680px] min-ultra:max-w-[2040px]')
    assert.equal(FLEET_CONTENT_CAP, 'max-w-[1440px] min-wide:max-w-[1760px] min-ultra:max-w-[2400px]')
  })

  it('Home uses a 3-column scope grid at wide and keeps Needs you rows at 292px', () => {
    const home = read('views/HomeView.tsx')
    assert.match(home, /HOME_CONTENT_CAP/)
    assert.match(home, /HOME_HEADER_CAP/)
    assert.match(home, /lg:grid-cols-2 min-wide:grid-cols-3!/)
    assert.match(home, /sm:grid-cols-\[minmax\(0,1fr\)_44px_292px\]/)
    assert.doesNotMatch(home, /<aside\b/)
  })

  it('Fleet, Fleet Usage and Fleet Evals share the fleet cap', () => {
    for (const file of ['views/FleetView.tsx', 'views/FleetUsageView.tsx', 'views/FleetEvalsView.tsx']) {
      assert.match(read(file), /FLEET_CONTENT_CAP/, `${file} must use the shared fleet cap`)
    }
  })

  it('Fleet Usage grows the top grid to 3/4 columns and the quotas card to 3', () => {
    const usage = read('views/FleetUsageView.tsx')
    assert.match(usage, /grid-cols-1 gap-3 lg:grid-cols-2 min-wide:grid-cols-3! min-ultra:grid-cols-4!/)
    assert.match(usage, /lg:col-span-2 min-wide:col-span-3! min-ultra:col-span-4!/)
    assert.match(usage, /grid-cols-1 gap-4 pt-3 lg:grid-cols-2 min-wide:grid-cols-3!/)
  })

  it('smoke asserts the ultrawide column counts and full-bleed inbox Home', () => {
    assert.match(smoke, /home-scope-grid/)
    assert.match(smoke, /fleet-usage-grid/)
    assert.match(smoke, /fleet-quotas-grid/)
    assert.match(smoke, /expected 340px inbox list column/)
    assert.match(smoke, /legacy Home scope grid should not render/)
    assert.match(smoke, /inbox should be full-bleed inside main/)
  })
})
