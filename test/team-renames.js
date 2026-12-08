const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { apply, resync } = require('..')

function fixture(t, handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octoops-'))
  const remote = path.join(dir, 'remote')
  const statePath = path.join(dir, 'state.json')
  const oldPath = process.env.PATH
  t.after(() => {
    process.env.PATH = oldPath
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!${process.execPath}
const fs = require('fs')
const assert = require('assert/strict')
const handle = ${handler}
handle(process.argv.slice(2), ${JSON.stringify(remote)})
`,
    { mode: 0o700 }
  )
  process.env.PATH = dir
  return { dir, remote, statePath }
}

function renameFixture(t) {
  return fixture(t, (args, file) => {
    const slug = fs.readFileSync(file, 'utf8')
    const team = { id: 123, name: slug, slug, organization: { id: 7 } }
    if (args[1] === 'rate_limit')
      console.log(JSON.stringify({ resources: { core: { remaining: 5000 } } }))
    else if (args[1] === 'graphql')
      console.log(
        JSON.stringify({
          data: {
            organization: { team: { members: { edges: [], pageInfo: { hasNextPage: false } } } }
          }
        })
      )
    else if (args[1] === 'orgs/demo/teams/after/memberships/alice') {
      assert.equal(slug, 'after')
      assert.deepEqual(args.slice(2), ['--method', 'DELETE'])
      fs.unlinkSync(file + '.alice')
    } else if (args[1] === 'orgs/demo/teams/' + slug) console.log(JSON.stringify(team))
    else if (['orgs/demo/teams/after', 'orgs/demo/teams/before'].includes(args[1])) {
      console.error('HTTP 404 Not Found')
      process.exit(1)
    } else {
      assert.deepEqual(args, [
        'api',
        'organizations/7/team/123',
        '--method',
        'PATCH',
        '--input',
        '-'
      ])
      assert.deepEqual(JSON.parse(fs.readFileSync(0)), { name: 'after' })
      assert.equal(slug, 'before')
      fs.writeFileSync(file, 'after')
      if (fs.existsSync(file + '.offline')) process.exit(1)
      console.log(JSON.stringify({ ...team, slug: 'after', name: 'after' }))
    }
  })
}

test('rename a managed team in place and recover a lost PATCH reply', async (t) => {
  const { statePath, remote, dir } = renameFixture(t)
  const team = { name: 'before', members: [{ username: 'alice', role: 'maintainer' }] }
  const config = { org: 'demo', teams: [{ ...team, name: 'after', renamedFrom: 'before' }] }
  const before = JSON.stringify({ teams: { before: team } })
  fs.writeFileSync(statePath, before)
  fs.writeFileSync(remote, 'after')
  await assert.rejects(apply(config, { statePath }), /already taken/)
  fs.writeFileSync(remote, 'before')
  await apply(config, { statePath, dry: true })
  assert.equal(fs.readFileSync(remote, 'utf8'), 'before')
  assert.equal(fs.readFileSync(statePath, 'utf8'), before)
  fs.writeFileSync(remote + '.offline', '') // Lose the response after GitHub renames the team.
  await assert.rejects(apply(config, { statePath }))
  assert.equal(fs.readFileSync(remote, 'utf8'), 'after')
  const pending = fs.readFileSync(statePath, 'utf8')
  await assert.rejects(resync(config, { statePath }), /pending team rename/)
  assert.equal(fs.readFileSync(statePath, 'utf8'), pending)
  await apply(config, { statePath })
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath)), { teams: { after: config.teams[0] } })
  fs.unlinkSync(remote + '.offline')
  fs.writeFileSync(remote, 'before')
  fs.writeFileSync(statePath, JSON.stringify({ teams: [team] }))
  await apply(config, { statePath })
  assert.equal(fs.readFileSync(remote, 'utf8'), 'after')
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath)), { teams: { after: config.teams[0] } })
  fs.unlinkSync(path.join(dir, 'gh')) // A completed rename must not run again.
  await apply(config, { statePath })
})

test('grant the child direct access before removing access inherited from its parent', async (t) => {
  const { statePath, remote, dir } = fixture(t, (args, file) => {
    const parent = 'orgs/demo/teams/parent'
    const childGrant = 'orgs/demo/teams/child/repos/demo/project'
    const grants = JSON.parse(fs.readFileSync(file))
    if (args[1] === childGrant && args.includes('PUT')) {
      assert.ok(args.includes('permission=push'))
      assert.deepEqual(grants, ['parent'])
      grants.push('child')
    } else if (args[1] === childGrant) {
      console.log(JSON.stringify({ role_name: 'write' })) // Inherited while parent has access.
      return
    } else if (args[1] === parent) {
      console.log(JSON.stringify({ slug: 'parent', id: 11 }))
      return
    } else {
      assert.deepEqual(args, ['api', parent + '/repos/demo/project', '--method', 'DELETE'])
      grants.splice(grants.indexOf('parent'), 1)
    }
    fs.writeFileSync(file, JSON.stringify(grants))
  })
  const repo = { name: 'project', teams: [{ name: 'child', permission: 'write' }] }
  fs.writeFileSync(remote, JSON.stringify(['parent']))
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      'demo/project': { exists: true, teams: [{ name: 'parent', permission: 'write' }] }
    })
  )
  await apply({ org: 'demo', repos: [repo] }, { statePath })
  assert.deepEqual(JSON.parse(fs.readFileSync(remote)), ['child'])
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath))['demo/project'].teams, repo.teams)
  fs.unlinkSync(path.join(dir, 'gh'))
  await apply({ org: 'demo', repos: [repo] }, { statePath })
})

test('resync preserves a completed rename before the next apply', async (t) => {
  const { statePath, remote, dir } = renameFixture(t)
  const config = { org: 'demo', teams: [{ name: 'after', renamedFrom: 'before' }] }
  fs.writeFileSync(statePath, JSON.stringify({ teams: { before: { name: 'before' } } }))
  fs.writeFileSync(remote, 'before')
  await apply(config, { statePath })
  await resync(config, { statePath })
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath)).teams, { after: config.teams[0] })
  fs.unlinkSync(path.join(dir, 'gh'))
  await apply(config, { statePath })
})

test('resync before rename keeps the managed roster for the next apply', async (t) => {
  const { statePath, remote } = renameFixture(t)
  const source = { name: 'before', members: [{ username: 'alice', role: 'maintainer' }] }
  const team = { name: 'after', renamedFrom: 'before', members: [] }
  const config = { org: 'demo', teams: [team] }
  for (const teams of [{ before: source }, [source]]) {
    fs.writeFileSync(statePath, JSON.stringify({ teams }))
    fs.writeFileSync(remote, 'before')
    fs.writeFileSync(remote + '.alice', '')
    await resync(config, { statePath })
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath)).teams, { before: source })
    await apply(config, { statePath })
    assert.equal(fs.existsSync(remote + '.alice'), false)
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath)).teams, { after: team })
  }
})

test('an incompatible pending rename stops apply before any team reconciliation', async (t) => {
  const { statePath, remote } = fixture(t, (args, file) =>
    fs.appendFileSync(file, JSON.stringify(args))
  )
  const before = JSON.stringify({
    teams: { before: { name: 'before', pendingRename: { to: 'after', id: 123 } } }
  })
  fs.writeFileSync(statePath, before)
  for (const teams of [
    [{ name: 'before' }],
    [{ name: 'other' }, { name: 'elsewhere', renamedFrom: 'before' }],
    []
  ]) {
    await assert.rejects(apply({ org: 'demo', teams }, { statePath }), /pending team rename/)
    assert.equal(fs.existsSync(remote), false)
    assert.equal(fs.readFileSync(statePath, 'utf8'), before)
  }
})

test('reject an ambiguous destination slug before writing state or calling GitHub', async (t) => {
  const { statePath, remote } = fixture(t, (args, file) => {
    fs.appendFileSync(file, JSON.stringify(args))
    throw new Error('Unexpected GitHub call')
  })
  const before = JSON.stringify({ teams: { before: { name: 'before' } } })
  fs.writeFileSync(statePath, before)
  for (const name of ['My TEam Näme', 'ends-', 'two--words']) {
    const config = { org: 'demo', teams: [{ name, renamedFrom: 'before' }] }
    await assert.rejects(apply(config, { statePath }), /Unsupported team rename destination/)
    assert.equal(fs.existsSync(remote), false)
    assert.equal(fs.readFileSync(statePath, 'utf8'), before)
  }
})
