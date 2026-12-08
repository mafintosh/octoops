// Slugs can be reused. Address a rename by GitHub's immutable team ID and
// translate only the fields in state that GitHub already moved with that ID.
module.exports = { validateTeamRenames, applyTeamRenames, teamReferences }

function validateTeamRenames(renames) {
  const names = new Set()
  for (const { from, to } of renames) {
    for (const slug of [from, to]) {
      if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slug) || names.has(slug)) {
        throw new Error('Invalid or overlapping team rename slug: ' + slug)
      }
      names.add(slug)
    }
  }
}

function teamReferences(repo, visit) {
  for (const team of repo.teams || []) visit(team, 'name')
  for (const env of repo.environments || []) {
    for (const reviewer of env.reviewers || []) visit(reviewer, 'team')
  }
  for (const ruleset of repo.rulesets || []) {
    for (const actor of ruleset.bypassActors || []) visit(actor, 'team')
    for (const reviewer of ruleset.requirePR?.requiredReviewers || []) visit(reviewer, 'team')
  }
  for (const policy of repo.actionsPolicies || []) {
    for (const actor of policy.allowedActors || []) visit(actor, 'team')
  }
}

async function applyTeamRenames(
  config,
  renames,
  state,
  rosterState,
  dry,
  gh,
  print,
  slugify,
  checkpoint
) {
  const live = new Map()
  const pending = []
  const ids = { ...state.teamRenameIds }
  const moves = []
  const owners = new Map((config.teams || []).map((team) => [slugify(team.name), team.name]))
  const mapping = new Map(renames.map(({ from, to }) => [from, to]))
  function translate(entry, field) {
    if (entry[field] && mapping.has(slugify(entry[field])))
      entry[field] = mapping.get(slugify(entry[field]))
  }
  // Stage this file's state in memory. apply saves it only after all identity
  // checks and patches succeed. A retry can read back a completed PATCH.
  const teams = Array.isArray(state.teams)
    ? Object.fromEntries(state.teams.map((team) => [slugify(team.name), team]))
    : state.teams || {}
  for (const { from, to } of renames) {
    const hadDestination = Object.hasOwn(teams, to)
    if (hadDestination && !owners.has(to)) throw new Error('Missing team declaration for ' + to)
    if (Object.hasOwn(teams, from)) {
      if (!owners.has(to) || hadDestination || slugify(teams[from].name) !== from) {
        throw new Error('Ambiguous team state for rename ' + from + ' -> ' + to)
      }
      moves.push({ from, to })
    }
    const query =
      'query($org:String!,$from:String!,$to:String!){organization(login:$org){databaseId source:team(slug:$from){databaseId slug} target:team(slug:$to){databaseId slug}}}'
    const result = JSON.parse(
      await gh([
        'api',
        'graphql',
        '-f',
        'query=' + query,
        '-f',
        'org=' + config.org,
        '-f',
        'from=' + from,
        '-f',
        'to=' + to
      ])
    )
    const { databaseId, source, target } = result.data.organization
    if (!Number.isSafeInteger(databaseId) || databaseId < 1)
      throw new Error('Missing organization ID for ' + config.org)
    const key = config.org + '/' + from + '/' + to
    const recorded = (owners.has(to) ? state : rosterState).teamRenameIds?.[key]
    // Only the original slug can establish an identity. Seeing the new slug
    // on its own could mean a different team was created under that name.
    const id = recorded === undefined && target === null ? source?.databaseId : recorded
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error('Unknown team identity for ' + from + ' -> ' + to)
    if (
      target &&
      target.databaseId === id &&
      target.slug === to &&
      (!source || (source.databaseId === id && source.slug === to))
    ) {
      live.set(to, { id, slug: to })
      continue
    }
    if (target !== null || hadDestination || source?.databaseId !== id || source.slug !== from)
      throw new Error('Unexpected team identity for ' + from + ' -> ' + to)
    if (!owners.has(to) && !dry)
      throw new Error('Apply the org team rename before its consumers: ' + from)
    if (owners.has(to)) {
      ids[key] = id
      pending.push({ from, to, id, databaseId })
    }
    live.set(to, { id, slug: dry ? from : to })
  }
  if (!dry && pending.length) {
    checkpoint(ids)
    state.teamRenameIds = ids
  }
  for (const { from, to, id, databaseId } of pending) {
    print(dry, 'rename-team', config.org + '/' + from, to + ', id ' + id)
    if (dry) continue
    const updated = JSON.parse(
      await gh(
        ['api', 'organizations/' + databaseId + '/team/' + id, '--method', 'PATCH', '--input', '-'],
        { body: { name: owners.get(to) } }
      )
    )
    if (updated.id !== id || updated.slug !== to)
      throw new Error('Unexpected team returned by rename to ' + to)
  }
  for (const { from, to } of moves) {
    teams[to] = { ...teams[from], name: owners.get(to) }
    delete teams[from]
  }
  if (state.teams) state.teams = teams
  for (const team of Object.values(state.teams || {})) translate(team, 'parent')
  for (const [key, repo] of Object.entries(state)) {
    if (key.startsWith(config.org + '/')) teamReferences(repo, translate)
  }
  return live
}
