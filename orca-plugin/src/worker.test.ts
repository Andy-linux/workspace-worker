import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('worker returns seeded check snapshot cleanly without touching external network', async () => {
  const seeded = {
    online: true,
    error: null,
    telemetry: null,
    requests: [],
    workspaces: [],
    pending_workspaces: [],
    slack_channels: [],
    threads: [],
    logs: []
  }
  const host = mockHost({ storage: { __checkSnapshot: seeded } })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('gww.state')
  assert.equal(state.online, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
