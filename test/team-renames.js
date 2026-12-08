const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { apply, loadConfig, lint } = require('..')

// Run the normal apply entry point with an isolated gh executable. The fixture
// rejects every call except an identity lookup and a name-only PATCH by ID.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octoops-team-'))
  const gh = path.join(dir, 'gh')
  const remote = path.join(dir, 'remote.json')
  const calls = path.join(dir, 'calls')
  const statePath = path.join(dir, 'engineering.state.json')
  const ref = { id: 123, from: 'old-team', to: 'new-team' }
  const team = { name: ref.to, privacy: 'closed', members: [{ username: 'alice', role: 'member' }] }
  const config = { org: 'example', teams: [{ ...team, renamedFrom: ref.from }] }
  const previous = { teams: { [ref.from]: { ...team, name: ref.from } } }
  const source = { databaseId: ref.id, slug: ref.from }
  const target = { databaseId: ref.id, slug: ref.to }
  function write(file, obj) {
    fs.writeFileSync(file, JSON.stringify(obj))
  }
  write(statePath, previous)
  write(remote, { source, target: null })
  fs.writeFileSync(calls, '')
  fs.writeFileSync(
    gh,
    '#!' +
      process.execPath +
      '\n' +
      `
    const fs = require('fs')
    const assert = require('assert/strict')
    const file = ${JSON.stringify(remote)}
    const args = process.argv.slice(2)
    const data = JSON.parse(fs.readFileSync(file))
    if (args[0] === 'api' && args[1] === 'graphql' && args.length === 10 &&
        args[3].startsWith('query=query(') && args[5] === 'org=example' &&
        args[7] === 'from=old-team' && args[9] === 'to=new-team') {
      console.log(JSON.stringify({ data: { organization: { databaseId: 7, ...data } } }))
    } else if (args[1] === 'orgs/example/teams/new-team/repos/example/project' && args[2] === '-H') {
      assert.deepEqual(args,['api',args[1],'-H','Accept: application/vnd.github.v3.repository+json'])
      if (data.target) console.log(JSON.stringify({role_name:'write'}))
      else { console.error('HTTP 404: Not Found'); process.exit(1) }
    } else if (args[1] === 'orgs/example/teams/old-team') {
      assert.deepEqual(args,['api',args[1]])
      if (data.source) console.log(JSON.stringify(data.source))
      else { console.error('HTTP 404: Not Found'); process.exit(1) }
    } else if (args[1] === 'repos/example/project/environments/release') {
      assert.deepEqual(args, ['api', 'repos/example/project/environments/release'])
      console.log(JSON.stringify({protection_rules:[{type:'required_reviewers',prevent_self_review:true,
        reviewers:[{type:'Team',reviewer:data.target || data.source}]}]}))
    } else if (data.rejectGrant && args[1] === 'orgs/example/teams/new-team/repos/example/project') {
      assert.deepEqual(args, ['api',args[1],'--method','PUT','-f','permission=push'])
      console.error('HTTP 422: Validation Failed')
      process.exit(1)
    } else {
      assert.deepEqual(args, ['api','organizations/7/team/123','--method','PATCH','--input','-'])
      assert.deepEqual(JSON.parse(fs.readFileSync(0)), {name:'new-team'})
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}))
      assert.equal(state.teamRenameIds['example/old-team/new-team'], 123)
      assert.equal(data.source.databaseId, 123)
      assert.equal(data.target, null)
      fs.writeFileSync(file, JSON.stringify({source:null,target:{slug:'new-team',databaseId:123}}))
      fs.appendFileSync(${JSON.stringify(calls)}, 'PATCH\\n')
      if (data.loseReply) process.exit(1)
      console.log(JSON.stringify({id:123,slug:'new-team'}))
    }`,
    { mode: 0o700 }
  )
  const original = process.env.PATH
  process.env.PATH = dir
  t.after(() => {
    process.env.PATH = original
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    config,
    previous,
    team,
    dir,
    source,
    target,
    statePath,
    calls,
    remote,
    write,
    run: (dry = false) => apply(config, { statePath, dry })
  }
}

test('a dry run preserves state, a lost PATCH response is recovered by ID, and reapply is a no-op', async (t) => {
  const f = fixture(t)
  const before = fs.readFileSync(f.statePath)
  await f.run(true)
  assert.deepEqual(fs.readFileSync(f.statePath), before)
  f.write(f.remote, { source: f.source, target: null, loseReply: true })
  await assert.rejects(f.run())
  const interrupted = JSON.parse(fs.readFileSync(f.statePath))
  assert.deepEqual(interrupted.teams, f.previous.teams)
  assert.equal(interrupted.teamRenameIds['example/old-team/new-team'], 123)
  await f.run()
  await f.run()
  assert.deepEqual(JSON.parse(fs.readFileSync(f.statePath)).teams, { 'new-team': f.team })
  assert.equal(fs.readFileSync(f.calls, 'utf8'), 'PATCH\n')
})

test('member apply accepts legacy state and migrates only after a verified PATCH', async (t) => {
  const f = fixture(t)
  f.write(f.statePath, { teams: Object.values(f.previous.teams) })
  await f.run()
  assert.deepEqual(JSON.parse(fs.readFileSync(f.statePath)).teams, { 'new-team': f.team })
  assert.equal(fs.readFileSync(f.calls, 'utf8'), 'PATCH\n')
})

test('ambiguous identity, overlapping declarations and contradictory state fail before writes', async (t) => {
  const f = fixture(t)
  for (const observation of [
    { source: null, target: null },
    { source: f.source, target: { ...f.target, databaseId: 12 } },
    { source: null, target: f.target }
  ]) {
    f.write(f.remote, observation)
    await assert.rejects(f.run(), /identity/)
  }
  f.config.teams.push({ ...f.config.teams[0], name: 'other-team' })
  await assert.rejects(f.run(), /overlapping/)
  f.config.teams.pop()
  f.previous.teams['new-team'] = f.config.teams[0]
  f.write(f.statePath, f.previous)
  await assert.rejects(f.run(), /Ambiguous team state/)
  assert.equal(fs.readFileSync(f.calls, 'utf8'), '')
  assert.deepEqual(JSON.parse(fs.readFileSync(f.statePath)), f.previous)
})

test('independent files use the native grant and reviewer after a rename', async (t) => {
  const f = fixture(t)
  const rosterPath = path.join(f.dir, 'engineering.json')
  f.write(rosterPath, f.config)
  await apply(loadConfig(rosterPath), { statePath: f.statePath, configPath: rosterPath })
  for (const filename of ['access.json', 'repos.json']) {
    const directory = path.join(f.dir, filename + '-only')
    fs.mkdirSync(directory)
    // A sibling lookup, even for the formerly conventional filename, would fail.
    fs.writeFileSync(path.join(directory, 'members.json'), '{')
    fs.writeFileSync(path.join(directory, 'members.state.json'), '{')
    const repoPath = path.join(directory, filename)
    const statePath = repoPath.replace(/\.json$/, '.state.json')
    const settings = (slug) => ({
      teams: [{ name: slug, permission: 'write' }],
      environments: [{ name: 'release', preventSelfReview: true, reviewers: [{ team: slug }] }]
    })
    f.write(repoPath, {
      org: 'example',
      enterprise: true,
      repos: [{ name: 'project', ...settings('new-team') }]
    })
    f.write(statePath, { 'example/project': { exists: true, ...settings('old-team') } })
    assert.deepEqual(lint(repoPath), [])
    await apply(loadConfig(repoPath), { statePath, configPath: repoPath })
    const recorded = JSON.parse(fs.readFileSync(statePath))['example/project']
    assert.deepEqual(recorded.teams, settings('new-team').teams)
    assert.deepEqual(recorded.environments, settings('new-team').environments)
  }
  assert.equal(fs.readFileSync(f.calls, 'utf8'), 'PATCH\n')
})

test('rejected replacement grants preserve the previously managed grant', async (t) => {
  const f = fixture(t)
  const original = {
    'example/project': { exists: true, teams: [{ name: 'old-team', permission: 'write' }] }
  }
  f.write(f.statePath, original)
  f.write(f.remote, { source: f.source, target: null, rejectGrant: true })
  const repo = { name: 'project', teams: [{ name: 'new-team', permission: 'write' }] }
  await assert.rejects(apply({ org: 'example', repos: [repo] }, { statePath: f.statePath }), /422/)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(f.statePath))['example/project'].teams,
    original['example/project'].teams
  )
  assert.equal(fs.readFileSync(f.calls, 'utf8'), '')
})

test('a replacement at either slug cannot claim a recorded rename', async (t) => {
  const f = fixture(t)
  f.write(f.statePath, { ...f.previous, teamRenameIds: { 'example/old-team/new-team': 123 } })
  for (const remote of [
    { source: { ...f.source, databaseId: 456 }, target: null },
    { source: null, target: { ...f.target, databaseId: 456 } }
  ]) {
    f.write(f.remote, remote)
    await assert.rejects(f.run(), /identity/)
  }
  assert.equal(fs.readFileSync(f.calls, 'utf8'), '')
})

test('a corrupt roster state blocks rename before the GitHub write', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.statePath, '{')
  await assert.rejects(f.run(), SyntaxError)
  assert.equal(fs.readFileSync(f.calls, 'utf8'), '')
  assert.equal(fs.readFileSync(f.statePath, 'utf8'), '{')
})
