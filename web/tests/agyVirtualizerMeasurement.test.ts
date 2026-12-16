import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Virtualizer } from '@tanstack/virtual-core'

import {
  containerWidthChanged,
  remeasureAllRows,
  remeasureMountedRows,
  remeasureTailRow,
} from '../src/hooks/agyVirtualizerMeasurement.ts'

const ESTIMATE = 120

function makeVirtualizer(count: number) {
  const getItemKey = (index: number) => `m-${index}`
  const options = {
    count,
    getScrollElement: () => null,
    getItemKey,
    estimateSize: () => ESTIMATE,
    initialRect: { width: 800, height: 600 },
    initialOffset: 0,
  }
  const virtualizer = new Virtualizer(options)
  virtualizer.setOptions(options)
  return { virtualizer, options, getItemKey }
}

function seedMeasuredRows(virtualizer: Virtualizer, count: number) {
  for (let i = 0; i < count; i += 1) {
    virtualizer.itemSizeCache.set(`m-${i}`, 180 + (i % 4) * 40)
  }
}

function rowGeometry(virtualizer: Virtualizer, count: number) {
  return virtualizer
    .getMeasurements()
    .slice(0, count)
    .map((item) => ({ key: item.key, size: item.size, start: item.start }))
}

describe('Agy transcript virtualizer cache preservation', () => {
  it('keeps off-screen row sizes and offsets while streaming text and appending messages', () => {
    const { virtualizer, options, getItemKey } = makeVirtualizer(40)
    seedMeasuredRows(virtualizer, 32)

    const offscreenBefore = rowGeometry(virtualizer, 32)
    assert.ok(offscreenBefore.every((row) => row.size > ESTIMATE))

    let fullMeasureCalls = 0
    const originalMeasure = virtualizer.measure
    virtualizer.measure = () => {
      fullMeasureCalls += 1
      originalMeasure()
    }
    const measuredNodes: Array<HTMLElement | null> = []
    virtualizer.measureElement = (node) => {
      measuredNodes.push(node)
    }

    // Streamed text grows the existing tail row (index 39), then a new message appends (index 40).
    const resizeItem = virtualizer as unknown as { resizeItem: (index: number, size: number) => void }
    resizeItem.resizeItem(39, 260)
    virtualizer.setOptions({
      ...options,
      count: 41,
      getItemKey: (index: number) => getItemKey(index),
    })
    const tailRow = { dataIndex: '40' } as unknown as HTMLElement
    const contentEl = {
      querySelector: (selector: string) => (selector === '[data-index="40"]' ? tailRow : null),
      querySelectorAll: () => [],
    } as unknown as HTMLElement

    assert.equal(remeasureTailRow(virtualizer, contentEl, 40), true)
    assert.deepEqual(measuredNodes, [tailRow], 'only the changed tail row is re-measured')
    assert.equal(fullMeasureCalls, 0, 'streaming/appending must never call a full measure()')

    const offscreenAfter = rowGeometry(virtualizer, 32)
    assert.deepEqual(offscreenAfter, offscreenBefore, 'off-screen row sizes and offsets stay intact')
    assert.equal(virtualizer.itemSizeCache.get('m-0'), 180)
    assert.equal(virtualizer.itemSizeCache.get('m-21'), 220)
  })

  it('shows why a full measure() is destructive for a virtualized long transcript', () => {
    const { virtualizer } = makeVirtualizer(40)
    seedMeasuredRows(virtualizer, 32)
    const measuredTotal = virtualizer.getTotalSize()
    assert.ok(measuredTotal > 40 * ESTIMATE)

    virtualizer.measure()

    assert.equal(virtualizer.itemSizeCache.size, 0)
    assert.ok(virtualizer.getTotalSize() < measuredTotal, 'cache wipe collapses the total height to estimates')
  })

  it('allows full re-measure only for real height invalidations and re-measures mounted rows after it', () => {
    assert.equal(containerWidthChanged(null, 800), false)
    assert.equal(containerWidthChanged(800, 800), false)
    assert.equal(containerWidthChanged(800, 0), false)
    assert.equal(containerWidthChanged(800, 640), true)

    const { virtualizer } = makeVirtualizer(40)
    const rows = [{ index: 0 }, { index: 1 }] as unknown as HTMLElement[]
    const contentEl = {
      querySelectorAll: () => rows,
    } as unknown as HTMLElement

    let fullMeasureCalls = 0
    const originalMeasure = virtualizer.measure
    virtualizer.measure = () => {
      fullMeasureCalls += 1
      originalMeasure()
    }
    const measuredNodes: Array<HTMLElement | null> = []
    virtualizer.measureElement = (node) => {
      measuredNodes.push(node)
    }

    assert.equal(remeasureMountedRows(virtualizer, contentEl), 2)
    assert.deepEqual(measuredNodes, rows)
    assert.equal(fullMeasureCalls, 0)

    measuredNodes.length = 0
    assert.equal(remeasureAllRows(virtualizer, contentEl), 2)
    assert.equal(fullMeasureCalls, 1, 'width/session invalidation performs one full measure')
    assert.deepEqual(measuredNodes, rows)
  })
})
