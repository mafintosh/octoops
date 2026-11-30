const test = require('brittle')
const sandbox = require('./helpers/sandbox')

const ORG = { org: 'myorg', admins: ['alice'], members: ['bob', 'carol'] }

test('dry run prints the plan and changes nothing', (t) => {
  const box = sandbox(t)
  box.write('config.json', ORG)
  const res = box.run('apply', '--dry-run', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.plan, [
    '[dry] org-admin myorg (alice)',
    '[dry] org-member myorg (bob)',
    '[dry] org-member myorg (carol)'
  ])
  t.alike(res.writes, [])
  t.absent(box.exists('config.state.json'))
})

test('org members are added, removed, and moved between roles', (t) => {
  const box = sandbox(t)
  box.write('config.json', ORG)
  const first = box.run('apply', 'config.json')
  t.is(first.code, 0, first.err)
  t.alike(first.writes, [
    'gh api orgs/myorg/memberships/alice --method PUT -f role=admin',
    'gh api orgs/myorg/memberships/bob --method PUT -f role=member',
    'gh api orgs/myorg/memberships/carol --method PUT -f role=member'
  ])
  t.alike(box.run('apply', 'config.json').calls, [], 'a second apply asks nothing')

  box.write('config.json', { org: 'myorg', admins: ['bob'], members: ['alice'] })
  const second = box.run('apply', 'config.json')
  t.is(second.code, 0, second.err)
  t.alike(second.writes, [
    'gh api orgs/myorg/memberships/bob --method PUT -f role=admin',
    'gh api orgs/myorg/memberships/alice --method PUT -f role=member',
    'gh api orgs/myorg/memberships/carol --method DELETE'
  ])
})

test('a team is created with its members, and removed when it leaves the config', (t) => {
  const box = sandbox(t)
  const config = {
    ...ORG,
    teams: [{ name: 'backend', members: [{ username: 'bob', role: 'member' }] }]
  }
  box.write('config.json', config)
  box.write('config.state.json', { admins: ORG.admins, members: ORG.members })
  const first = box.run('apply', 'config.json')
  t.is(first.code, 0, first.err)
  t.alike(first.writes, [
    'gh api orgs/myorg/teams --method POST --input -',
    'gh api orgs/myorg/teams/backend/memberships/bob --method PUT -f role=member'
  ])

  box.write('config.json', ORG)
  const second = box.run('apply', 'config.json')
  t.is(second.code, 0, second.err)
  t.alike(second.writes, ['gh api orgs/myorg/teams/backend --method DELETE'])
})

test('team access to a repo follows the config', (t) => {
  const box = sandbox(t)
  const repo = (teams) => ({ org: 'myorg', repos: [{ name: 'api', teams }] })
  box.write(
    'config.json',
    repo([
      { name: 'backend', permission: 'write' },
      { name: 'docs', permission: 'read' }
    ])
  )
  box.write('config.state.json', { 'myorg/api': { exists: true } })
  const first = box.run('apply', 'config.json')
  t.is(first.code, 0, first.err)
  t.alike(first.writes, [
    'gh api orgs/myorg/teams/backend/repos/myorg/api --method PUT -f permission=push',
    'gh api orgs/myorg/teams/docs/repos/myorg/api --method PUT -f permission=pull'
  ])

  box.write('config.json', repo([{ name: 'backend', permission: 'admin' }]))
  const second = box.run('apply', 'config.json')
  t.is(second.code, 0, second.err)
  t.alike(second.writes, [
    'gh api orgs/myorg/teams/backend/repos/myorg/api --method PUT -f permission=admin',
    'gh api orgs/myorg/teams/docs/repos/myorg/api --method DELETE'
  ])
})

test('a command that fails is not recorded, so the next apply tries again', (t) => {
  const box = sandbox(t, { fail: ['memberships/carol'] })
  box.write('config.json', ORG)
  const failed = box.run('apply', 'config.json')
  t.not(failed.code, 0)
  t.absent(box.exists('config.state.json'))

  box.world({})
  const retried = box.run('apply', 'config.json')
  t.is(retried.code, 0, retried.err)
  t.is(retried.writes.length, 3)
})

test('seed records the config, so an apply has nothing to do', (t) => {
  const box = sandbox(t)
  box.write('config.json', {
    ...ORG,
    repos: [{ name: 'api', description: 'the api', topics: ['x'] }]
  })
  const seeded = box.run('seed', 'config.json')
  t.is(seeded.code, 0, seeded.err)
  t.alike(seeded.calls, [])
  t.alike(box.run('apply', 'config.json').writes, [])
})

test('a manifest applies each file in order, with its own state', (t) => {
  const box = sandbox(t)
  box.write('members.json', ORG)
  box.write('team/repos.json', {
    org: 'myorg',
    repos: [{ name: 'api', teams: [{ name: 'backend', permission: 'read' }] }]
  })
  box.write('team/repos.state.json', { 'myorg/api': { exists: true } })
  box.write('manifest.json', { includes: ['members.json', 'team/repos.json'] })
  const res = box.run('apply', 'manifest.json')
  t.is(res.code, 0, res.err)
  t.is(res.writes.length, 4)
  t.ok(res.writes[3].includes('teams/backend/repos/myorg/api'), 'repos come after members')
  t.alike(box.read('members.state.json').members, ORG.members)
  t.ok(box.read('team/repos.state.json')['myorg/api'].teams)
  t.absent(box.exists('manifest.state.json'))
})
