const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { apply } = require('..')

test('rename a managed team in place and recover a lost PATCH reply', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octoops-'))
  const statePath = path.join(dir, 'engineering.state.json')
  const remote = path.join(dir, 'slug')
  const oldPath = process.env.PATH
  t.after(() => {
    process.env.PATH = oldPath
    fs.rmSync(dir, { recursive: true, force: true })
  })
  // Only these two reads and a single name-only PATCH may reach GitHub.
  fs.writeFileSync(
    path.join(dir, 'gh'),
    '#!' +
      process.execPath +
      '\n' +
      `
    const fs = require('fs')
    const assert = require('assert/strict')
    const file = ${JSON.stringify(remote)}
    const slug = fs.readFileSync(file, 'utf8')
    const args = process.argv.slice(2)
    const team = { id: 123, slug, organization: { id: 7 } }
    if (args.length === 2 && ['orgs/demo/teams/before', 'orgs/demo/teams/after'].includes(args[1])) {
      if (args[1].endsWith('/' + slug)) console.log(JSON.stringify(team))
      else { console.error('HTTP 404'); process.exit(1) }
    } else {
      assert.deepEqual(args, ['api','organizations/7/team/123','--method','PATCH','--input','-'])
      assert.deepEqual(JSON.parse(fs.readFileSync(0)), {name:'after'})
      assert.equal(slug, 'before')
      fs.writeFileSync(file, 'after')
      if (fs.existsSync(file + '.offline')) process.exit(1)
      console.log(JSON.stringify({...team, slug:'after'}))
    }`,
    { mode: 0o700 }
  )
  process.env.PATH = dir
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
