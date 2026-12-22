import { test, expect } from 'claude-code/testing'
import { ARTIFACTS_QUEUE, UNPUBLISH_NUDGE, pickNudge } from './unpublish.ts'

const ONE_PAGE = '[{"id":"c/x","title":"X","url":"https://claude.ai/artifact/X","state":"queued"}]'

test('queued pages nudge /daily:unpublish', async () => {
  expect(pickNudge(ONE_PAGE)).toBe(UNPUBLISH_NUDGE)
  expect(pickNudge(` ${ONE_PAGE}\n`)).toBe(UNPUBLISH_NUDGE)
})

test('nothing queued means no nudge', async () => {
  expect(pickNudge('[]')).toBe(null)
  expect(pickNudge(null)).toBe(null)
  expect(pickNudge('artifacts-site: error')).toBe(null)
})

test('the nudge names the command and the queue falls back to []', async () => {
  expect(UNPUBLISH_NUDGE).toContain('/daily:unpublish')
  expect(ARTIFACTS_QUEUE).toContain('queue || echo "[]"')
})
