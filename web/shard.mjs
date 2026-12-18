/**
 * Split a list of test steps across parallel CI jobs ("shards").
 *
 *   SHARD=0/2   run the steps whose position is even
 *   SHARD=1/2   run the odd ones
 *   (unset)     run everything: the default for local `npm run smoke` / `npm run e2e`
 *
 * Every step runs in exactly one shard, so the shards together cover the whole
 * suite and nothing runs twice. A shard that would be empty fails loudly instead
 * of reporting a vacuous success.
 */
export function shard(items) {
  const spec = process.env.SHARD || ''
  if (!spec) return items
  const m = /^(\d+)\/(\d+)$/.exec(spec)
  if (!m) {
    console.error(`SHARD must look like 0/2, got ${JSON.stringify(spec)}`)
    process.exit(2)
  }
  const index = Number(m[1])
  const count = Number(m[2])
  if (count < 1 || index >= count) {
    console.error(`SHARD=${spec}: the index must be smaller than the count`)
    process.exit(2)
  }
  const mine = items.filter((_, i) => i % count === index)
  if (!mine.length) {
    console.error(`SHARD=${spec}: no steps in this shard`)
    process.exit(2)
  }
  return mine
}
