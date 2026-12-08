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
  const statePath = path.join(dir, 'members.state.json')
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

test('separate consumer state follows team grants and reviewers without touching the repository', async (t) => {
  const f = fixture(t)
  f.write(path.join(f.dir, 'members.json'), f.config)
  const roster = { ...f.config }
  delete f.config.teams
  const prior = {
    exists: true,
    teams: [{ name: 'old-team', permission: 'write' }],
    environments: [{ name: 'release', reviewers: [{ team: 'old-team' }] }],
    rulesets: [{ name: 'old-team', bypassActors: [{ team: 'old-team' }, { username: 'old-team' }] }]
  }
  f.config.repos = [
    {
      name: 'project',
      teams: [{ name: 'new-team', permission: 'write' }],
      environments: [{ name: 'release', reviewers: [{ team: 'new-team' }] }],
      rulesets: [
        { name: 'old-team', bypassActors: [{ team: 'new-team' }, { username: 'old-team' }] }
      ]
    }
  ]
  const configPath = path.join(f.dir, 'repos.json')
  f.write(configPath, f.config)
  const repoConfig = loadConfig(configPath)
  assert.equal(repoConfig.teams, undefined)
  assert.deepEqual(lint(configPath), [])
  const repoState = path.join(f.dir, 'repos.state.json')
  const run = () => apply(repoConfig, { statePath: repoState, configPath })
  f.write(repoState, { 'example/project': prior })
  await assert.rejects(run(), /before its consumers/)
  await apply(roster, { statePath: f.statePath, configPath: path.join(f.dir, 'members.json') })
  await run()
  const result = JSON.parse(fs.readFileSync(repoState))['example/project']
  assert.deepEqual(result.teams, f.config.repos[0].teams)
  assert.deepEqual(result.environments, f.config.repos[0].environments)
  assert.deepEqual(result.rulesets, f.config.repos[0].rulesets)
  assert.equal(fs.readFileSync(f.calls, 'utf8'), 'PATCH\n')
})

test('a repository cannot import rename identities from another organization', async (t) => {
  const f = fixture(t)
  const roster = path.join(f.dir, 'members.json')
  f.write(roster, f.config)
  const foreign = {
    org: 'other',
    repos: [{ name: 'repo', teams: [{ name: 'old-team', permission: 'read' }] }]
  }
  const statePath = path.join(f.dir, 'foreign.state.json')
  f.write(statePath, { 'other/repo': { exists: true, teams: foreign.repos[0].teams } })
  await apply(foreign, { configPath: path.join(f.dir, 'repos.json'), statePath })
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
