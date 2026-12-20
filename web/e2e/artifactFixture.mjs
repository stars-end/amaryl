/**
 * Synthetic fixture for the Visual Artifacts Slice A e2e: a real 1x1 PNG that
 * stands in for an agent-written file under a configured `.amaryl-artifacts`
 * worktree root. Shared by fixture-server.mjs and artifacts.e2e.mjs so the
 * ingest and fetch sides assert the same bytes.
 */
export const ARTIFACT_FIXTURE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC'

export const ARTIFACT_FIXTURE_PNG = Buffer.from(ARTIFACT_FIXTURE_PNG_BASE64, 'base64')

/** Synthetic configured worktree root: `<worktree>/.amaryl-artifacts/fixture-shot.png`. */
export const ARTIFACT_FIXTURE_PATH = 'worktrees/lumen-park/.amaryl-artifacts/fixture-shot.png'
