const test = require('brittle')
const sandbox = require('./helpers/sandbox')

const PUBLISHER = { workflow: 'publish.yml', environment: 'npm' }
const repo = (npm) => ({ org: 'myorg', repos: [{ name: 'foo', npm }] })
const EXISTS = { 'myorg/foo': { exists: true } }

test('maintainers are added and removed, and the caller is never removed', (t) => {
  const box = sandbox(t, {
    user: 'caller',
    packages: { foo: { maintainers: ['caller <c@example.com>', 'old <o@example.com>'] } }
  })
  box.write('config.json', repo({ maintainers: ['new'] }))
  box.write('config.state.json', EXISTS)
  const res = box.run('apply', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.writes, ['npm owner add new foo', 'npm owner rm old foo'])
  t.ok(res.plan.includes('npm-keep-self foo (caller (would remove but caller))'))
  t.alike(box.run('apply', 'config.json').calls, [], 'a second apply asks nothing')
})

test('a package is deprecated once, and left alone when the registry already agrees', (t) => {
  const box = sandbox(t, { packages: { foo: {} } })
  box.write('config.json', repo({ deprecated: 'use bar' }))
  box.write('config.state.json', EXISTS)
  const res = box.run('apply', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.writes, ['npm deprecate foo use bar'])

  const same = sandbox(t, { packages: { foo: { deprecated: 'use bar' } } })
  same.write('config.json', repo({ deprecated: 'use bar' }))
  same.write('config.state.json', EXISTS)
  t.alike(same.run('apply', 'config.json').writes, [])
})

test('a trusted publisher is set up once, for a package that does not exist yet', (t) => {
  const box = sandbox(t)
  box.write('config.json', repo({ trustedPublishing: PUBLISHER }))
  box.write('config.state.json', EXISTS)
  const res = box.run('apply', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.writes, [
    'npm publish --access public',
    'npm trust github foo --file publish.yml --repository myorg/foo --allow-publish --yes --environment npm'
  ])
  const tracked = box.read('config.state.json')['myorg/foo'].npmTrust.foo
  t.is(tracked.length, 1)
  t.is(tracked[0].id, 'id-1', 'the id npm gave it is kept')
  t.alike(box.run('apply', 'config.json').writes, [], 'a second apply sets nothing up')
})

test('a publisher taken out of the config is revoked, after the new one is added', (t) => {
  const box = sandbox(t, { packages: { foo: {} } })
  box.write('config.json', repo({ trustedPublishing: PUBLISHER }))
  box.write('config.state.json', EXISTS)
  t.is(box.run('apply', 'config.json').code, 0)

  box.write(
    'config.json',
    repo({ trustedPublishing: { workflow: 'release.yml', environment: 'npm' } })
  )
  const res = box.run('apply', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.writes, [
    'npm trust github foo --file release.yml --repository myorg/foo --allow-publish --yes --environment npm',
    'npm trust revoke foo --id id-1'
  ])
})

test('editing one package of a repo leaves its other packages alone', (t) => {
  const box = sandbox(t, {
    packages: { foo: { maintainers: ['caller'] }, 'foo-cli': { maintainers: ['caller'] } }
  })
  const two = (cli) =>
    repo([
      { package: 'foo', maintainers: ['caller'] },
      { package: 'foo-cli', maintainers: cli }
    ])
  box.write('config.json', two(['caller']))
  box.write('config.state.json', EXISTS)
  t.is(box.run('apply', 'config.json').code, 0)

  box.write('config.json', two(['caller', 'dana']))
  const res = box.run('apply', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.writes, ['npm owner add dana foo-cli'])
  t.absent(
    res.calls.some((c) => c.startsWith('npm view foo ')),
    'foo is not even looked at'
  )
})

test('a dry run for a new package says what it would do and does none of it', (t) => {
  const box = sandbox(t)
  box.write('config.json', repo({ trustedPublishing: PUBLISHER }))
  box.write('config.state.json', EXISTS)
  const res = box.run('apply', '--dry-run', 'config.json')
  t.is(res.code, 0, res.err)
  t.alike(res.plan.slice(0, 2), [
    '[dry] npm-publish foo (placeholder 0.0.0)',
    '[dry] npm-trust foo (myorg/foo via publish.yml)'
  ])
  t.alike(res.writes, [])
  t.alike(box.read('config.state.json'), EXISTS)
})
