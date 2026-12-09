const test = require('brittle')
const sandbox = require('./helpers/sandbox')

function lint(box, file) {
  const res = box.run('lint', file)
  return { ...res, problems: res.err.split('\n').filter(Boolean) }
}

test('lint passes a config with nothing wrong and exits 0', (t) => {
  const box = sandbox(t)
  box.write('config.json', {
    org: 'myorg',
    members: ['bob'],
    repos: [{ name: 'api', description: 'the api' }]
  })
  const res = lint(box, 'config.json')
  t.is(res.code, 0)
  t.is(res.out.trim(), 'ok')
  t.alike(res.calls, [], 'lint never calls gh or npm')
})

test('lint warns about an unknown property and suggests the nearest one', (t) => {
  const box = sandbox(t)
  box.write('config.json', { org: 'myorg', repos: [{ name: 'api', descripton: 'typo' }] })
  const res = lint(box, 'config.json')
  t.is(res.code, 0, 'a warning does not fail lint')
  t.alike(res.problems, [
    'config.json: warning: unknown property "descripton" on repo "api" — did you mean "description"?'
  ])
})

test('lint fails on an unknown preset and on a team member who is not a member', (t) => {
  const box = sandbox(t)
  box.write('config.json', {
    org: 'myorg',
    presets: { a: 1 },
    repos: [{ name: 'api', topics: '$nope' }]
  })
  const preset = lint(box, 'config.json')
  t.is(preset.code, 1)
  t.ok(preset.problems[0].includes('unknown preset "nope"'), preset.err)

  box.write('config.json', {
    org: 'myorg',
    members: ['bob'],
    teams: [{ name: 'backend', members: [{ username: 'ghost', role: 'member' }] }]
  })
  const team = lint(box, 'config.json')
  t.is(team.code, 1)
  t.ok(team.err.includes('ghost (team "backend")'), team.err)
})

test('lint on a manifest catches an app declared in two files', (t) => {
  const box = sandbox(t)
  box.write('apps.json', { org: 'myorg', apps: [{ name: 'Deploy Bot', repos: ['api'] }] })
  box.write('repos.json', { org: 'myorg', repos: [{ name: 'api', apps: ['Deploy Bot'] }] })
  box.write('manifest.json', { includes: ['apps.json', 'repos.json'] })
  const res = lint(box, 'manifest.json')
  t.is(res.code, 1)
  t.ok(
    res.problems.some((p) => p.startsWith('repos.json: error: app "deploy-bot"')),
    res.err
  )
})
