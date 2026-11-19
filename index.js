const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const PERMISSIONS = {
  read: 'pull',
  write: 'push',
  triage: 'triage',
  maintain: 'maintain',
  admin: 'admin'
}

module.exports = { apply, importOrg, seed, filter, resync, lint, preview, loadConfig, loadPeople, peopleFor, renameRepo, expandIncludes, listNpmTrust }

const MERGE_QUEUE_METHODS = new Set(['MERGE', 'SQUASH', 'REBASE'])
const MERGE_QUEUE_GROUPINGS = new Set(['ALLGREEN', 'HEADGREEN'])

const PERMISSIONS_REVERSE = {
  pull: 'read',
  push: 'write',
  triage: 'triage',
  maintain: 'maintain',
  admin: 'admin'
}

async function importOrg(org, opts = {}) {
  const only = opts.only ? new Set(opts.only) : null
  const config = { org }

  if (!only || only.has('members')) {
    console.log('fetching org members...')
    const admins = JSON.parse(await gh(['api', `orgs/${org}/members?role=admin`, '--paginate']))
      .map((m) => m.login)
      .sort()
    const members = JSON.parse(await gh(['api', `orgs/${org}/members?role=member`, '--paginate']))
      .map((m) => m.login)
      .sort()
    if (admins.length) config.admins = admins
    if (members.length) config.members = members

    try {
      const orgData = JSON.parse(await gh(['api', `orgs/${org}`]))
      const sec = {}
      if (orgData.advanced_security_enabled_for_new_repositories !== undefined) sec.advancedSecurity = orgData.advanced_security_enabled_for_new_repositories
      if (orgData.secret_scanning_enabled_for_new_repositories !== undefined) sec.secretScanning = orgData.secret_scanning_enabled_for_new_repositories
      if (orgData.secret_scanning_push_protection_enabled_for_new_repositories !== undefined) sec.secretScanningPushProtection = orgData.secret_scanning_push_protection_enabled_for_new_repositories
      if (orgData.dependabot_alerts_enabled_for_new_repositories !== undefined) sec.dependabotAlerts = orgData.dependabot_alerts_enabled_for_new_repositories
      if (orgData.dependabot_security_updates_enabled_for_new_repositories !== undefined) sec.dependabotSecurityUpdates = orgData.dependabot_security_updates_enabled_for_new_repositories
      if (Object.keys(sec).length) config.security = sec
    } catch {}
  }

  if (!only || only.has('secrets')) {
    console.log('fetching org secrets...')
    try {
      const orgSecrets = await importOrgSecrets(org)
      if (Object.keys(orgSecrets).length) config.orgSecrets = orgSecrets
    } catch {}
  }

  if (!only || only.has('teams')) {
    console.log('fetching org teams...')
    const orgTeams = await importOrgTeams(org, opts.teams)
    if (orgTeams.length) config.teams = orgTeams
  }

  if (!only || only.has('repos')) {
    let repoNames
    if (opts.repos) {
      repoNames = opts.repos.slice().sort()
    } else {
      console.log('fetching repos...')
      repoNames = JSON.parse(await gh(['api', `orgs/${org}/repos`, '--paginate']))
        .map((r) => r.name)
        .sort()
    }

    config.repos = []
    for (let i = 0; i < repoNames.length; i++) {
      const name = repoNames[i]
      console.log(`importing ${name} (${i + 1}/${repoNames.length})...`)
      await checkRateLimit()
      config.repos.push(await importRepo(org, name))
    }
  }

  return config
}

async function importOrgSecrets(org) {
  const out = {}
  const list = JSON.parse(await gh(['secret', 'list', '--org', org, '--json', 'name,visibility']))
  for (const s of list) {
    const entry = { visibility: s.visibility }
    if (s.visibility === 'selected') entry.repos = await listOrgSecretRepos(org, s.name)
    out[s.name] = entry
  }
  return out
}

async function listSecretNames(args) {
  try {
    return JSON.parse(await gh(['secret', 'list', ...args, '--json', 'name'])).map((s) => s.name).sort()
  } catch {
    return []
  }
}

async function importOrgTeams(org, filterNames) {
  let teams
  if (filterNames && filterNames.length) {
    teams = []
    for (const name of filterNames) {
      try {
        teams.push(await getOrgTeamOrThrow(org, slugify(name)))
      } catch (err) {
        if (!/Not Found/.test(err.message)) throw err
      }
    }
  } else {
    teams = await getOrgTeams(org)
  }
  const result = []

  for (const team of teams) {
    await checkRateLimit()
    const entry = { name: team.name }
    if (team.description) entry.description = team.description
    if (team.privacy) entry.privacy = team.privacy
    if (team.parent) entry.parent = team.parent.name

    const members = await getOrgTeamMembers(org, team.slug)
    if (members.length) {
      entry.members = []
      for (const m of members) {
        entry.members.push({ username: m.login, role: m.role })
      }
    }

    result.push(entry)
  }

  return result
}

async function importRepo(org, name) {
  const repo = JSON.parse(await gh(['api', `repos/${org}/${name}`]))
  const entry = { name }

  if (repo.archived) entry.archived = true
  if (repo.description) entry.description = repo.description
  if (repo.homepage) entry.homepage = repo.homepage
  if (repo.visibility === 'internal') entry.internal = true
  else entry.private = repo.private

  const merging = repoMergingConfig(repo)
  if (merging) entry.merging = merging

  if (repo.has_wiki === false) entry.wiki = false
  if (repo.has_projects === false) entry.projects = false
  if (repo.has_issues === false) entry.issues = false
  if (repo.has_discussions === true) entry.discussions = true
  if (repo.is_template === true) entry.template = true

  try {
    const access = JSON.parse(await gh(['api', `repos/${org}/${name}/actions/permissions/access`]))
    if (access.access_level && access.access_level !== 'none') entry.actionsAccess = access.access_level
  } catch {}

  try {
    entry.pages = pagesConfig(JSON.parse(await gh(['api', `repos/${org}/${name}/pages`])))
  } catch {}

  try {
    const forkPr = JSON.parse(await gh(['api', `repos/${org}/${name}/actions/permissions/fork-pr-contributor-approval`]))
    if (forkPr.approval_policy && forkPr.approval_policy !== 'first_time_contributors_new_to_github') {
      entry.forkPrContributorApproval = forkPr.approval_policy
    }
  } catch {}

  if (repo.security_and_analysis) {
    const sa = repo.security_and_analysis
    const sec = {}
    if (sa.advanced_security) sec.advancedSecurity = sa.advanced_security.status === 'enabled'
    if (sa.secret_scanning) sec.secretScanning = sa.secret_scanning.status === 'enabled'
    if (sa.secret_scanning_push_protection) sec.secretScanningPushProtection = sa.secret_scanning_push_protection.status === 'enabled'
    if (sa.secret_scanning_validity_checks) sec.secretScanningValidityChecks = sa.secret_scanning_validity_checks.status === 'enabled'
    if (sa.dependabot_security_updates) sec.dependabotSecurityUpdates = sa.dependabot_security_updates.status === 'enabled'
    if (Object.keys(sec).length) entry.security = sec
  }

  try {
    const cs = JSON.parse(await gh(['api', `repos/${org}/${name}/code-scanning/default-setup`]))
    if (cs && cs.state === 'configured') {
      entry.security = entry.security || {}
      entry.security.codeScanningDefaultSetup = true
    }
  } catch {}

  const { names: topics } = JSON.parse(await gh(['api', `repos/${org}/${name}/topics`]))
  if (topics.length) entry.topics = topics

  const teams = JSON.parse(await gh(['api', `repos/${org}/${name}/teams`, '--paginate']))
  if (teams.length) {
    entry.teams = teams.map((t) => ({
      name: t.name,
      permission: PERMISSIONS_REVERSE[t.permission] || t.permission
    }))
  }

  const collabs = await getCollaborators(org, name)
  if (collabs.length) {
    entry.collaborators = collabs.map((c) => ({
      username: c.login,
      permission: PERMISSIONS_REVERSE[c.role_name] || c.role_name
    }))
  }

  const deployKeys = await getDeployKeys(org, name)
  if (deployKeys.length) {
    entry.deployKeys = deployKeys.map((k) => {
      const key = { title: k.title, key: k.key }
      if (!k.read_only) key.readOnly = false
      return key
    })
  }

  try {
    const bp = JSON.parse(
      await gh(['api', `repos/${org}/${name}/branches/${repo.default_branch}/protection`])
    )
    const rule = { branch: repo.default_branch }
    if (bp.enforce_admins && bp.enforce_admins.enabled) rule.enforceAdmins = true
    if (bp.required_pull_request_reviews) {
      const pr = bp.required_pull_request_reviews
      rule.requiredReviews = {}
      if (pr.required_approving_review_count !== undefined) {
        rule.requiredReviews.approvals = pr.required_approving_review_count
      }
      if (pr.dismiss_stale_reviews) rule.requiredReviews.dismissStale = true
      if (pr.require_code_owner_reviews) rule.requiredReviews.codeOwners = true
    }
    entry.branchProtection = [rule]
  } catch {}

  try {
    const { environments } = JSON.parse(await gh(['api', `repos/${org}/${name}/environments`]))
    if (environments && environments.length) {
      entry.environments = []
      for (const env of environments) {
        const e = { name: env.name }
        const reviewers = (env.protection_rules || [])
          .flatMap((r) => r.reviewers || [])
          .filter((r) => r.type === 'Team')
          .map((r) => ({ team: r.reviewer.name }))
        if (reviewers.length) e.reviewers = reviewers
        if (env.prevent_self_review) e.preventSelfReview = true
        const policy = env.deployment_branch_policy
        if (policy && policy.protected_branches) e.deploymentBranches = 'protected'
        else if (policy && policy.custom_branch_policies) {
          const patterns = await getDeploymentBranchPolicies(org, name, env.name)
          e.deploymentBranches = patterns.map((p) => (p.type === 'tag' ? { tag: p.name } : p.name))
        }
        const envSecrets = await listSecretNames(['--repo', `${org}/${name}`, '--env', env.name])
        if (envSecrets.length) e.secrets = envSecrets
        entry.environments.push(e)
      }
    }
  } catch {}

  const secrets = await listSecretNames(['--repo', `${org}/${name}`])
  if (secrets.length) entry.secrets = secrets

  try {
    const rulesets = JSON.parse(await gh(['api', `repos/${org}/${name}/rulesets`]))
    if (rulesets.length) {
      entry.rulesets = []
      for (const rs of rulesets) {
        await checkRateLimit()
        const full = JSON.parse(await gh(['api', `repos/${org}/${name}/rulesets/${rs.id}`]))
        const r = { name: full.name }
        if (full.target && full.target !== 'branch') r.target = full.target
        if (full.enforcement && full.enforcement !== 'active') r.enforcement = full.enforcement
        if (full.conditions && full.conditions.ref_name) {
          const ref = full.conditions.ref_name
          if (ref.include && JSON.stringify(ref.include) !== '["~DEFAULT_BRANCH"]') {
            r.include = ref.include
          }
          if (ref.exclude && ref.exclude.length) r.exclude = ref.exclude
        }
        for (const rule of full.rules || []) {
          if (rule.type === 'creation') r.preventCreation = true
          if (rule.type === 'update') r.preventUpdate = true
          if (rule.type === 'deletion') r.preventDeletion = true
          if (rule.type === 'non_fast_forward') r.preventForcePush = true
          if (rule.type === 'required_linear_history') r.requireLinearHistory = true
          if (rule.type === 'required_signatures') r.requireSignedCommits = true
          if (rule.type === 'pull_request' && rule.parameters) {
            r.requirePR = {}
            if (rule.parameters.required_approving_review_count !== undefined) {
              r.requirePR.approvals = rule.parameters.required_approving_review_count
            }
            if (rule.parameters.dismiss_stale_reviews_on_push) r.requirePR.dismissStale = true
            if (rule.parameters.require_code_owner_review) r.requirePR.codeOwners = true
            if (rule.parameters.require_last_push_approval) r.requirePR.lastPushApproval = true
            if (rule.parameters.required_review_thread_resolution) r.requirePR.resolveThreads = true
            if (rule.parameters.required_reviewers && rule.parameters.required_reviewers.length) {
              r.requirePR.requiredReviewers = rule.parameters.required_reviewers.map((rr) => {
                const e = { filePatterns: rr.file_patterns }
                if (rr.minimum_approvals !== undefined) e.minApprovals = rr.minimum_approvals
                if (rr.reviewer && rr.reviewer.name) e.team = rr.reviewer.name
                return e
              })
            }
          }
          if (rule.type === 'file_path_restriction' && rule.parameters) {
            r.filePathRestrictions = rule.parameters.restricted_file_paths
          }
          if (rule.type === 'required_status_checks' && rule.parameters) {
            r.requiredStatusChecks = {
              strict: rule.parameters.strict_required_status_checks_policy || false,
              checks: (rule.parameters.required_status_checks || []).map((c) => c.context)
            }
            if (rule.parameters.do_not_enforce_on_create) {
              r.requiredStatusChecks.doNotEnforceOnCreate = true
            }
          }
          if (rule.type === 'workflows' && rule.parameters) {
            r.requiredWorkflows = (rule.parameters.workflows || []).map((w) => {
              const e = { path: w.path, repositoryId: w.repository_id }
              if (w.ref && w.ref !== 'main') e.ref = w.ref
              return e
            })
            if (rule.parameters.do_not_enforce_on_create) {
              r.doNotEnforceWorkflowsOnCreate = true
            }
          }
          if (rule.type === 'merge_queue' && rule.parameters) {
            r.mergeQueue = {
              mergeMethod: rule.parameters.merge_method,
              groupingStrategy: rule.parameters.grouping_strategy,
              checkResponseTimeout: rule.parameters.check_response_timeout_minutes,
              maxEntriesToBuild: rule.parameters.max_entries_to_build,
              maxEntriesToMerge: rule.parameters.max_entries_to_merge,
              minEntriesToMerge: rule.parameters.min_entries_to_merge,
              minEntriesToMergeWait: rule.parameters.min_entries_to_merge_wait_minutes
            }
          }
        }
        if (full.bypass_actors && full.bypass_actors.length) {
          r.bypassActors = full.bypass_actors.map((a) => ({
            id: a.actor_id,
            type: a.actor_type,
            mode: a.bypass_mode
          }))
        }
        entry.rulesets.push(r)
      }
    }
  } catch {}

  return entry
}

async function checkRateLimit() {
  const data = JSON.parse(await gh(['api', 'rate_limit']))
  const core = data.resources.core
  if (core.remaining > 100) return
  const reset = core.reset * 1000
  const wait = reset - Date.now() + 1000
  if (wait <= 0) return
  console.log(`rate limit low (${core.remaining} remaining), waiting ${Math.ceil(wait / 1000)}s...`)
  await new Promise((resolve) => setTimeout(resolve, wait))
}

let auditStream = null

function filter(config, opts = {}) {
  const out = { ...config }
  const presets = out.presets || {}

  if (opts.repos) {
    const keep = new Set(opts.repos)
    out.repos = (out.repos || []).filter((r) => keep.has(r.name))
  }

  if (opts.pruneTeams && out.teams) {
    const referenced = new Set()
    for (const raw of out.repos || []) {
      const repo = resolve(resolveDefaults(raw, out.defaults), presets)
      if (!Array.isArray(repo.teams)) continue
      for (const t of repo.teams) referenced.add(t.name)
    }
    const byName = new Map(out.teams.map((t) => [t.name, t]))
    const keep = new Set()
    const walk = (name) => {
      if (keep.has(name)) return
      const team = byName.get(name)
      if (!team) return
      keep.add(name)
      if (team.parent) walk(team.parent)
    }
    for (const name of referenced) walk(name)
    out.teams = out.teams.filter((t) => keep.has(t.name))
    if (!out.teams.length) delete out.teams
  }

  if (opts.pruneMembers) {
    const referenced = new Set()
    for (const team of out.teams || []) {
      for (const m of team.members || []) referenced.add(m.username)
    }
    if (out.admins) {
      out.admins = out.admins.filter((u) => referenced.has(u))
      if (!out.admins.length) delete out.admins
    }
    if (out.members) {
      out.members = out.members.filter((u) => referenced.has(u))
      if (!out.members.length) delete out.members
    }
  }

  // a filtered config is written back out, so people go back to how a config
  // spells them
  if (out.people) {
    for (const key of ['admins', 'members']) {
      if (out[key]) out[key] = out[key].map((login) => writtenMember(login, out.people))
    }
    delete out.people
  }

  return out
}

function seed(config, opts = {}) {
  config = deriveNpmOrgs(resolveNpmOrgs(normalizeMembers(config, opts.people)))
  assertNpmResolved(config)
  const state = loadState(opts.statePath)
  const presets = config.presets || {}

  if (config.admins) state.admins = config.admins
  if (config.members) state.members = config.members

  if (config.teams) {
    const teamState = {}
    for (const team of config.teams) teamState[slugify(team.name)] = team
    state.teams = teamState
  }

  for (const raw of config.repos || []) {
    // a deleted repo has no state, seeding one would resurrect it
    if (raw.deleted === true) continue
    const repo = resolve(resolveDefaults(raw, config.defaults), presets)
    const key = config.org + '/' + repo.name
    const entry = {}
    const existing = state[key] || {}
    if (existing.npmTrust) entry.npmTrust = existing.npmTrust
    if (repo.secrets) entry.secrets = normalizeSecretNames(repo.secrets)
    const envSecrets = {}
    for (const env of repo.environments || []) if (env.secrets) envSecrets[env.name] = normalizeSecretNames(env.secrets)
    if (Object.keys(envSecrets).length) entry.envSecrets = envSecrets
    if (raw.renamedFrom) entry.renamedFrom = raw.renamedFrom
    if (repo.archived) entry.archived = true
    if (repo.description !== undefined) entry.description = repo.description
    if (repo.homepage !== undefined) entry.homepage = repo.homepage
    if (repo.private !== undefined) entry.private = repo.private
    if (repo.internal !== undefined) entry.internal = repo.internal
    if (repo.defaultBranch) entry.defaultBranch = repo.defaultBranch
    if (repo.merging) entry.merging = repo.merging
    if (repo.wiki !== undefined) entry.wiki = repo.wiki
    if (repo.projects !== undefined) entry.projects = repo.projects
    if (repo.issues !== undefined) entry.issues = repo.issues
    if (repo.discussions !== undefined) entry.discussions = repo.discussions
    if (typeof repo.template === 'boolean') entry.template = repo.template
    if (repo.actionsAccess !== undefined) entry.actionsAccess = repo.actionsAccess
    if (repo.forkPrContributorApproval !== undefined) entry.forkPrContributorApproval = repo.forkPrContributorApproval
    if (repo.pages !== undefined) entry.pages = repo.pages
    if (repo.security) entry.security = repo.security
    if (repo.topics) entry.topics = repo.topics
    if (repo.teams) entry.teams = repo.teams
    if (repo.collaborators) entry.collaborators = repo.collaborators
    if (repo.deployKeys) entry.deployKeys = repo.deployKeys
    if (repo.apps) entry.apps = repo.apps
    else if (opts.keepApps && existing.apps) entry.apps = existing.apps
    if (repo.branchProtection) entry.branchProtection = repo.branchProtection
    if (repo.environments) entry.environments = repo.environments
    if (repo.rulesets) entry.rulesets = repo.rulesets
    if (repo.npm) entry.npm = repo.npm
    if (repo.pypi) entry.pypi = repo.pypi
    if (repo.crates) entry.crates = repo.crates
    if (repo.nuget) entry.nuget = repo.nuget
    if (repo.pubDev) entry.pubDev = repo.pubDev
    if (repo.githubPackages) entry.githubPackages = repo.githubPackages
    state[key] = entry
  }

  if (config.orgSecrets) state.orgSecrets = normalizeOrgSecrets(config.orgSecrets)
  if (config.npmOrgs) state.npmOrgs = normalizeNpmOrgs(config.npmOrgs)

  if (opts.statePath) saveState(opts.statePath, state)
  console.log('seeded state for ' + (config.teams ? config.teams.length + ' teams and ' : '') + (config.repos || []).length + ' repos')
}

async function renameRepo(configPath, from, to, opts = {}) {
  const resolvedConfigPath = path.resolve(configPath)
  const raw = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf-8'))
  const org = raw.org
  if (!org) throw new Error('config ' + resolvedConfigPath + ' has no "org" field; rename must be run against the file that declares the org and the repo')

  // the config may already carry the new name (someone edited it before running rename)
  const repos = raw.repos || []
  const fromIdx = repos.findIndex((r) => r.name === from)
  const toIdx = repos.findIndex((r) => r.name === to)
  if (fromIdx === -1 && toIdx === -1) {
    throw new Error('neither "' + from + '" nor "' + to + '" found in ' + resolvedConfigPath + ' (rename must run against the file that contains the repo entry)')
  }
  if (fromIdx !== -1 && toIdx !== -1) {
    throw new Error('both "' + from + '" and "' + to + '" exist in ' + resolvedConfigPath + ', keep only one of them')
  }

  const statePath = opts.statePath || resolvedConfigPath.replace(/\.json$/, '.state.json')
  const dry = opts.dry === true

  const result = await githubRename(org, from, to, dry)
  if (result === 'missing') throw new Error('repo ' + org + '/' + from + ' not found on GitHub')
  if (dry) return

  if (fromIdx !== -1) {
    repos[fromIdx].name = to
    fs.writeFileSync(resolvedConfigPath, JSON.stringify(raw, null, 2) + '\n')
  }

  const state = loadState(statePath)
  if (migrateRenameState(state, org, from, to)) saveState(statePath, state)
}

// Moves the state entry to the new key. Returns whether anything moved.
function migrateRenameState(state, org, from, to) {
  const oldKey = org + '/' + from
  if (state[oldKey] === undefined) return false
  state[org + '/' + to] = state[oldKey]
  delete state[oldKey]
  return true
}

async function resync(config, opts = {}) {
  const importOpts = {}
  const only = []
  if (config.admins || config.members) only.push('members')
  if (config.teams) {
    only.push('teams')
    importOpts.teams = config.teams.map((t) => t.name)
  }
  const repos = (config.repos || []).filter((r) => r.deleted !== true)
  if (repos.length) {
    only.push('repos')
    importOpts.repos = repos.map((r) => r.name)
  }
  if (config.orgSecrets) only.push('secrets')
  if (only.length) importOpts.only = only

  const fresh = await importOrg(config.org, importOpts)

  if (config.admins && fresh.admins) fresh.admins = fresh.admins.filter((u) => config.admins.includes(u))
  else if (!config.admins) delete fresh.admins
  if (config.members && fresh.members) fresh.members = fresh.members.filter((u) => config.members.includes(u))
  else if (!config.members) delete fresh.members

  if (config.teams && fresh.teams) {
    const keep = new Set(config.teams.map((t) => t.name))
    fresh.teams = fresh.teams.filter((t) => keep.has(t.name))
  }

  if (config.orgSecrets && fresh.orgSecrets) {
    for (const name of Object.keys(fresh.orgSecrets)) if (!(name in config.orgSecrets)) delete fresh.orgSecrets[name]
  }

  // tombstones for repos still marked deleted survive the resync, GitHub has
  // nothing to import for them and losing one means one more DELETE/404 round.
  // the npm publisher clock lives only in state, nothing on GitHub can rebuild it.
  const kept = {}
  if (opts.statePath) {
    const old = loadState(opts.statePath)
    for (const r of config.repos || []) {
      const key = config.org + '/' + r.name
      const was = old[key] || {}
      if (r.deleted === true && was.deleted === true) kept[key] = was
      else {
        // which apps an apply gave a repo lives only in state too, the
        // installation's repo list cannot be read back with a token
        const keep = {}
        if (was.npmTrust) keep.npmTrust = was.npmTrust
        if (was.apps) keep.apps = was.apps
        if (Object.keys(keep).length) kept[key] = keep
      }
    }
    // npm orgs are not on GitHub either, so what an apply did there stays
    if (old.npmOrgs) kept.npmOrgs = old.npmOrgs
    saveState(opts.statePath, kept)
  }
  seed(fresh, { ...opts, keepApps: true })
}

async function apply(config, opts = {}) {
  config = deriveNpmOrgs(resolveNpmOrgs(normalizeMembers(config, opts.people)))
  const dry = opts.dry === true
  if (config.enterprise) opts = { ...opts, enterprise: true }
  // values are prompted once per name per apply and reused across every target
  opts = { ...opts, secretValues: new Map(), invalidate: new Set(opts.invalidate || []), invalidated: new Set(), installations: new Map() }
  validateConfig(config)
  const state = loadState(opts.statePath)

  if (opts.audit) {
    const dir = path.join(process.cwd(), 'audits')
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const logPath = path.join(dir, stamp + '.log')
    auditStream = fs.createWriteStream(logPath)
    audit('octoops ' + (dry ? '--dry-run ' : '') + 'started at ' + new Date().toISOString())
    audit('config: ' + JSON.stringify(config, null, 2))
  }

  const presets = config.presets || {}

  try {
    const adminsChanged = (config.admins || state.admins) && changed(config.admins, state.admins)
    const membersChanged = (config.members || state.members) && changed(config.members, state.members)

    if (adminsChanged || membersChanged) {
      const allDesired = new Set([...(config.admins || []), ...(config.members || [])])
      await reconcileOrgMembers(config.org, config.admins || [], state.admins, 'admin', allDesired, dry)
      await reconcileOrgMembers(config.org, config.members || [], state.members, 'member', allDesired, dry)
      if (!dry) {
        state.admins = config.admins
        state.members = config.members
        if (opts.statePath) saveState(opts.statePath, state)
      }
    }

    if (config.security && changed(config.security, state.security)) {
      await reconcileOrgSecurity(config.org, config.security, dry)
      if (!dry) {
        state.security = config.security
        if (opts.statePath) saveState(opts.statePath, state)
      }
    }

    if (config.runnerGroups || state.runnerGroups) {
      const desiredNormalized = {}
      for (const n of Object.keys(config.runnerGroups || {})) desiredNormalized[n] = normalizeRunnerGroup(config.runnerGroups[n])
      if (changed(desiredNormalized, state.runnerGroups || {})) {
        const applied = await reconcileRunnerGroups(config.org, config.runnerGroups || {}, state.runnerGroups || {}, dry)
        if (!dry) {
          state.runnerGroups = applied
          if (opts.statePath) saveState(opts.statePath, state)
        }
      }
    }

    if (config.hostedRunners || state.hostedRunners) {
      const desiredNormalized = {}
      for (const n of Object.keys(config.hostedRunners || {})) desiredNormalized[n] = normalizeHostedRunner(config.hostedRunners[n])
      if (changed(desiredNormalized, state.hostedRunners || {})) {
        const applied = await reconcileHostedRunners(config.org, config.hostedRunners || {}, state.hostedRunners || {}, dry)
        if (!dry) {
          state.hostedRunners = applied
          if (opts.statePath) saveState(opts.statePath, state)
        }
      }
    }

    if (config.pruneOfflineRunners) {
      await pruneOfflineRunners(config.org, dry)
    }

    if (config.teams || state.teams) {
      if (Array.isArray(state.teams)) {
        const migrated = {}
        for (const t of state.teams) migrated[slugify(t.name)] = t
        state.teams = migrated
        if (opts.statePath) saveState(opts.statePath, state)
      }
      const teamState = state.teams || {}
      const desiredSlugs = new Set((config.teams || []).map((t) => slugify(t.name)))
      let teamsChanged = false

      for (const team of config.teams || []) {
        const key = slugify(team.name)
        if (changed(team, teamState[key])) {
          await reconcileOrgTeam(config.org, team, teamState[key], dry)
          if (!dry) {
            teamState[key] = team
            teamsChanged = true
          }
        }
      }

      for (const slug of Object.keys(teamState)) {
        if (desiredSlugs.has(slug)) continue
        print(dry, 'remove-team', config.org, slug)
        if (!dry) {
          try {
            await gh(['api', `orgs/${config.org}/teams/${slug}`, '--method', 'DELETE'])
          } catch (err) {
            if (!/Not Found/.test(err.message)) throw err
          }
          delete teamState[slug]
          teamsChanged = true
        }
      }

      if (teamsChanged) {
        state.teams = teamState
        if (opts.statePath) saveState(opts.statePath, state)
      }
    }

    // before repos, a package can only be granted to a team that exists
    if (config.npmOrgs || state.npmOrgs) {
      const desired = normalizeNpmOrgs(config.npmOrgs || {})
      const prevOrgs = state.npmOrgs || {}
      for (const name of new Set([...Object.keys(desired), ...Object.keys(prevOrgs)])) {
        if (!changed(desired[name], prevOrgs[name])) continue
        await reconcileNpmOrg(name, desired[name] || {}, prevOrgs[name] || {}, dry)
        if (dry) continue
        // saved per org, a failure in the next one keeps this one's progress
        const applied = { ...(state.npmOrgs || {}) }
        if (desired[name]) applied[name] = desired[name]
        else delete applied[name]
        state.npmOrgs = applied
        if (opts.statePath) saveState(opts.statePath, state)
      }
    }

    for (const raw of config.repos || []) {
      const key = config.org + '/' + raw.name
      if (raw.deleted === true) {
        if (!raw.name) throw new Error('repo "deleted" requires a "name"')
        // a tombstone records the delete so later applies do not hit GitHub again
        if ((state[key] || {}).deleted === true) continue
        await deleteRepo(config.org, raw.name, dry)
        if (!dry) {
          state[key] = { deleted: true }
          if (opts.statePath) saveState(opts.statePath, state)
        }
        continue
      }

      // the entry lost its deleted flag, so the repo is wanted again. drop the
      // tombstone so the reconcile below sees no state and creates it
      if ((state[key] || {}).deleted === true) delete state[key]

      const repo = resolve(resolveDefaults(raw, config.defaults), presets)
      // a rename is one-shot, state records which renamedFrom it already handled.
      // (not keyed on the entry existing, a mistaken apply may have left one for the new name)
      if (raw.renamedFrom && (state[key] || {}).renamedFrom !== raw.renamedFrom) {
        const result = await githubRename(config.org, raw.renamedFrom, repo.name, dry)
        if (result === 'missing') {
          print(dry, 'skip-rename', key, raw.renamedFrom + ' not found, creating instead')
        } else {
          // the old entry describes the repo we just renamed, so it wins over
          // whatever a mistaken apply recorded for the empty repo under the new name.
          // done in memory on dry runs too so the reconcile below diffs against it
          migrateRenameState(state, config.org, raw.renamedFrom, repo.name)
        }
        // recorded for the missing case too, so a repo later created under the
        // old name is not renamed onto this one
        state[key] = { ...state[key], renamedFrom: raw.renamedFrom }
        if (!dry && opts.statePath) saveState(opts.statePath, state)
      }

      const prev = state[key] || {}
      const done = {}
      try {
        await reconcile(config.org, repo, prev, dry, done, opts)
        await reconcileNpmTrust(config.org, repo, prev, dry, done, opts)
      } catch (err) {
        if (err.message && err.message.includes('archived')) {
          print(dry, 'skip-archived', `${config.org}/${repo.name}`)
          done.archived = true
          continue
        }
        throw err
      } finally {
        if (!dry && Object.keys(done).length) {
          state[key] = Object.assign(prev, done)
          if (opts.statePath) saveState(opts.statePath, state)
        }
      }
    }

    // after repos — an org secret can select a repo created earlier in this apply
    if (config.orgSecrets || state.orgSecrets) {
      const desired = normalizeOrgSecrets(config.orgSecrets || {})
      const prev = state.orgSecrets || {}
      const needs = Object.keys(desired).some((n) => opts.invalidate.has(n))
      if (needs || changed(desired, prev)) {
        const applied = await reconcileOrgSecrets(config.org, desired, prev, dry, opts)
        if (!dry) {
          state.orgSecrets = applied
          if (opts.statePath) saveState(opts.statePath, state)
        }
      }
    }

    for (const name of opts.invalidate) {
      if (!opts.invalidated.has(name)) console.error('warning: --invalidate ' + name + ' matched no secret in this config')
    }

    // after repos — an app can reference a repo created earlier in this apply
    if (config.apps || state.apps) {
      const desiredNormalized = normalizeAppsList(config.apps || [])
      if (changed(desiredNormalized, state.apps || [])) {
        await reconcileApps(config.org, config.apps || [], state.apps || [], dry)
        if (!dry) {
          state.apps = desiredNormalized
          if (opts.statePath) saveState(opts.statePath, state)
        }
      }
    }
  } finally {
    if (auditStream) {
      audit('finished at ' + new Date().toISOString())
      auditStream.end()
      auditStream = null
    }
  }
}

function loadState(statePath) {
  if (!statePath) return {}
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf-8'))
  } catch {
    return {}
  }
}

function saveState(statePath, state) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n')
}

const PRESET_REF = /^\$([\w.-]+)$/

// Object fields that are always a single actor. An object in an array with one
// of these set to a $ref that resolves to an array fans out into one copy per
// element, so { team: "$publishers" } becomes one reviewer entry per team.
const FANOUT_KEYS = new Set(['team', 'username', 'app'])

// The general way to use a preset: any string of the form "$name" anywhere in
// the config resolves to presets.name, however deeply nested. A ref sitting in
// an array spreads if it resolves to an array. Presets can reference other
// presets. "$$foo" escapes to a literal "$foo".
//
// A repo entry can carry its own `presets` map. Those are only visible inside
// that entry, shadow the root presets of the same name, and may reference
// root presets. The map is stripped from the entry once expanded.
//
// Scoping is dynamic: a ref is resolved against the scope it is *reached*
// from, not the one its preset was declared in. So a shared ruleset preset
// that reads $review picks up a repo's local review override, including when
// it arrives through a defaults entry. That is why defaults are merged here,
// in the repo's scope, rather than after expansion.
function expandPresets(config) {
  const repos = Array.isArray(config.repos) ? config.repos : null
  const hasLocal = repos !== null && repos.some((r) => r && typeof r === 'object' && r.presets)
  if (!config.presets && !hasLocal) return config

  const root = createScope(config.presets || {}, null, 'presets')
  const defaults = expand(config.defaults, 'defaults', root, new Set())
  const out = {}

  for (const key of Object.keys(config)) {
    if (key === 'presets') {
      const map = {}
      for (const name of Object.keys(root.presets)) map[name] = lookup(name, root, new Set())
      out.presets = map
    } else if (key === 'defaults') {
      out.defaults = defaults
    } else if (key === 'repos' && repos) {
      out.repos = repos.map((raw, i) => expandRepo(raw, 'repos[' + i + ']'))
    } else {
      out[key] = expand(config[key], key, root, new Set())
    }
  }

  return out

  function createScope(presets, parent, at) {
    return { presets, parent, at, cache: new Map() }
  }

  function expandRepo(raw, at) {
    if (!raw || typeof raw !== 'object') return expand(raw, at, root, new Set())
    if (!raw.presets) return resolveDefaults(expand(raw, at, root, new Set()), defaults)
    const local = createScope(raw.presets, root, at + '.presets')
    const { presets, ...rest } = raw
    return resolveDefaults(expand(rest, at, local, new Set()), expand(config.defaults, 'defaults', local, new Set()))
  }

  function has(name, scope) {
    for (let s = scope; s; s = s.parent) if (name in s.presets) return true
    return false
  }

  function names(scope) {
    const all = new Set()
    for (let s = scope; s; s = s.parent) for (const name of Object.keys(s.presets)) all.add(name)
    return all
  }

  function lookup(name, scope, seen) {
    if (scope.cache.has(name)) return scope.cache.get(name)
    let owner = scope
    while (!(name in owner.presets)) owner = owner.parent
    const at = owner.at + '.' + name
    if (seen.has(at)) throw new Error('preset cycle at "' + name + '"')
    const path = new Set(seen)
    path.add(at)
    const value = expand(owner.presets[name], at, scope, path)
    scope.cache.set(name, value)
    return value
  }

  function expand(value, at, scope, seen) {
    if (typeof value === 'string') {
      if (value.startsWith('$$')) return value.slice(1)
      const match = value.match(PRESET_REF)
      if (!match) return value
      const name = match[1]
      if (!has(name, scope)) {
        throw new Error('unknown preset "' + name + '" at ' + at + suggest(name, names(scope), null))
      }
      return lookup(name, scope, seen)
    }

    if (Array.isArray(value)) {
      const list = []
      for (let i = 0; i < value.length; i++) {
        const item = expand(value[i], at + '[' + i + ']', scope, seen)
        const spread = typeof value[i] === 'string' && PRESET_REF.test(value[i]) && Array.isArray(item)
        if (spread) list.push(...item)
        else list.push(...fanout(value[i], item, at + '[' + i + ']'))
      }
      return list
    }

    if (value && typeof value === 'object') {
      const obj = {}
      for (const key of Object.keys(value)) obj[key] = expand(value[key], at + '.' + key, scope, seen)
      return obj
    }

    return value
  }

  function fanout(raw, item, at) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [item]

    let key = null
    for (const k of Object.keys(raw)) {
      if (!FANOUT_KEYS.has(k)) continue
      if (typeof raw[k] !== 'string' || !PRESET_REF.test(raw[k]) || !Array.isArray(item[k])) continue
      if (key) throw new Error('multiple fan-out fields "' + key + '" and "' + k + '" at ' + at)
      key = k
    }
    if (!key) return [item]

    return item[key].map((v) => ({ ...item, [key]: v }))
  }
}

// Older style: a bare string in one of these repo fields is a preset name. Kept
// for compat, prefer "$name" refs which work on any field.
const PRESET_FIELDS = [
  'merging',
  'teams',
  'topics',
  'branchProtection',
  'environments',
  'rulesets',
  'npm',
  'pypi'
]

function resolve(repo, presets) {
  const out = { ...repo }
  for (const field of PRESET_FIELDS) {
    const val = out[field]
    if (typeof val === 'string') {
      if (!presets || !(val in presets)) throw new Error('unknown preset "' + val + '"')
      out[field] = presets[val]
    } else if (Array.isArray(val) && field !== 'topics') {
      out[field] = val.flatMap((item) => {
        if (typeof item !== 'string') return [item]
        if (!presets || !(item in presets)) throw new Error('unknown preset "' + item + '"')
        const resolved = presets[item]
        return Array.isArray(resolved) ? resolved : [resolved]
      })
    }
  }
  return mirrorNpmTeams(out)
}

// GitHub team names are free text, npm team names are not
function npmTeamName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

// a package with mirrorTeams is readable by the npm teams named after the
// GitHub teams on its repo. whatever a team may do to the repo, on the
// package it reads: publishing is a grant someone has to write down. needs
// only the repo entry, so it works on a file applied on its own
function mirrorNpmTeams(repo) {
  const block = repo.npm
  if (!block || typeof block !== 'object') return repo
  if (!(Array.isArray(block) ? block : [block]).some((n) => n && n.mirrorTeams === true)) return repo

  const derive = (npm) => {
    if (!npm || npm.mirrorTeams !== true) return npm
    const pkg = npmPackageName(npm, repo.name)
    const scope = npmScope(pkg)
    if (!scope) throw new Error('npm package "' + pkg + '" on repo "' + repo.name + '" is unscoped, mirrorTeams needs the npm org of a scoped package')
    const teams = (Array.isArray(npm.teams) ? npm.teams : []).slice()
    const named = new Set(teams.map((g) => g && g.team))
    for (const t of Array.isArray(repo.teams) ? repo.teams : []) {
      const team = scope + ':' + npmTeamName(t.name)
      if (named.has(team)) continue
      named.add(team)
      teams.push({ team, permission: 'read-only' })
    }
    return { ...npm, teams }
  }

  return { ...repo, npm: Array.isArray(block) ? block.map(derive) : derive(block) }
}

// the GitHub logins on a team and on every team below it. npm teams have no
// parents, so what GitHub hands down has to be written out
function teamLogins(team, teams) {
  const logins = new Set()
  const seen = new Set()
  const walk = (t) => {
    const key = npmTeamName(t.name)
    if (seen.has(key)) return
    seen.add(key)
    for (const m of t.members || []) logins.add(m.username)
    for (const child of teams) if (child.parent && npmTeamName(child.parent) === key) walk(child)
  }
  walk(team)
  return [...logins]
}

const derivedNpmOrgs = new WeakSet()

// turns "mirror" into the teams and seats it stands for, so that apply, lint
// and seed only ever see npm teams spelled out. a member without an npm
// username is left off. so is a login that is not a member at all, which
// validateNpmMirror reports. without the member list there is nothing to
// turn it into, and the config is left as it is for assertNpmResolved
function deriveNpmOrgs(config) {
  const npmOrgs = config.npmOrgs
  if (derivedNpmOrgs.has(config) || !npmOrgs || typeof npmOrgs !== 'object' || Array.isArray(npmOrgs)) return config
  if (!Object.values(npmOrgs).some((e) => e && typeof e === 'object' && e.mirror !== undefined)) return config
  if (!config.people) return config
  if (Object.values(npmOrgs).some((e) => e && typeof e === 'object' && e.seats !== undefined && e.mirror !== undefined)) return config

  const lookup = (login) => config.people[String(login).toLowerCase()]
  const ghTeams = Array.isArray(config.teams) ? config.teams : []
  const byName = new Map(ghTeams.map((t) => [npmTeamName(t.name), t]))
  const out = {}

  for (const org of Object.keys(npmOrgs)) {
    const entry = npmOrgs[org]
    if (!entry || typeof entry !== 'object' || entry.mirror === undefined) {
      out[org] = entry
      continue
    }
    const where = 'npmOrgs "' + org + '"'
    if (entry.seats !== undefined) throw new Error('seats of ' + where + ' is derived from mirror, do not write it')
    if (!Array.isArray(entry.mirror) || entry.mirror.some((n) => typeof n !== 'string' || !n)) throw new Error('mirror of ' + where + ' must be a list of team names')

    const explicit = new Set((Array.isArray(entry.members) ? entry.members : []).map((m) => m && m.username))
    const teams = (Array.isArray(entry.teams) ? entry.teams : []).slice()
    const seats = new Set()

    for (const name of entry.mirror) {
      const key = npmTeamName(name)
      const team = byName.get(key)
      if (!team) throw new Error('mirror of ' + where + ' names team "' + name + '", which this file does not declare')
      if (team.parent && !byName.has(npmTeamName(team.parent))) {
        throw new Error('team "' + name + '" is mirrored to ' + where + ' but its parent "' + team.parent + '" is declared in another file, keep a mirrored team and its parents in one file')
      }
      if (teams.some((t) => t && t.name === key)) throw new Error('team "' + key + '" of ' + where + ' is both mirrored and listed under teams')
      const members = [...new Set(teamLogins(team, ghTeams).map(lookup).filter(Boolean))].sort()
      teams.push({ name: key, members })
      for (const u of members) if (!explicit.has(u)) seats.add(u)
    }

    out[org] = { ...entry, teams, seats: [...seats].sort() }
  }

  const derived = { ...config, npmOrgs: out }
  derivedNpmOrgs.add(derived)
  return derived
}

function resolveDefaults(repo, defaults) {
  if (!repo.defaults || !defaults) return repo
  const names = Array.isArray(repo.defaults) ? repo.defaults : [repo.defaults]
  let merged = {}
  for (const name of names) {
    merged = deepMerge(merged, resolveDefaultsEntry(name, defaults, new Set()))
  }
  delete merged.extends
  const out = deepMerge(merged, repo)
  delete out.defaults
  return out
}

function resolveDefaultsEntry(name, defaults, seen) {
  if (seen.has(name)) throw new Error('defaults cycle at "' + name + '"')
  const entry = defaults[name]
  if (!entry) throw new Error('unknown defaults "' + name + '"')
  const path = new Set(seen)
  path.add(name)

  let merged = {}
  if (entry.extends) {
    const parents = Array.isArray(entry.extends) ? entry.extends : [entry.extends]
    for (const parent of parents) {
      merged = deepMerge(merged, resolveDefaultsEntry(parent, defaults, path))
    }
  }
  return deepMerge(merged, entry)
}

const ROOT_KEYS = new Set([
  'org', 'enterprise', 'extends', 'includes',
  'presets', 'defaults',
  'repos', 'teams', 'admins', 'members',
  'security', 'runnerGroups', 'hostedRunners', 'pruneOfflineRunners',
  'apps', 'orgSecrets', 'npmOrgs',
  // made by normalizeMembers, never written
  'people'
])

// seats is derived from mirror on load, never written
const NPM_ORG_KEYS = new Set(['members', 'teams', 'mirror', 'seats'])
const NPM_ROLES = new Set(['developer', 'admin', 'owner'])
const NPM_BLOCK_KEYS = new Set(['package', 'name', 'scope', 'trustedPublishing', 'maintainers', 'deprecated', 'access', 'teams', 'mirrorTeams'])
const NPM_ACCESS = new Set(['public', 'private'])
const NPM_PERMISSIONS = new Set(['read-only', 'read-write'])
// reconciled one key at a time, a change to one of these leaves the rest of
// the block (publishers, maintainers, deprecation) alone
const NPM_ACCESS_KEYS = ['access', 'teams']
// every npm org has this team and every member is on it
const NPM_DEFAULT_TEAM = 'developers'

const SECRET_VISIBILITY = new Set(['all', 'private', 'selected'])

const REPO_KEYS = new Set([
  'name', 'description', 'homepage',
  'private', 'internal',
  'defaultBranch', 'wiki', 'projects', 'issues', 'discussions', 'archived', 'deleted', 'init', 'template',
  'merging', 'topics',
  'teams', 'collaborators', 'deployKeys', 'apps',
  'branchProtection', 'environments', 'rulesets',
  'npm', 'pypi', 'crates', 'nuget', 'pubDev', 'secrets', 'security',
  'actionsAccess', 'forkPrContributorApproval', 'githubPackages', 'pages',
  'defaults', 'presets', 'renamedFrom'
])

// renamedFrom names one specific repo, so it makes no sense on a defaults pack, nor does deleted
const DEFAULTS_KEYS = new Set([...REPO_KEYS, 'extends'].filter((k) => k !== 'renamedFrom' && k !== 'deleted'))

const REPO_ALIASES = { extends: 'defaults', inherits: 'defaults', delete: 'deleted' }

function warnStderr(msg) {
  console.error('warning: ' + msg)
}

const MERGING_KEYS = new Set(['squashOnly', 'deleteBranchOnMerge', 'squashMessage'])

// fail takes what lint calls an error and apply only warns about: the apply
// still does everything else the file asks for
function validateConfig(config, warn = warnStderr, fail = warn) {
  if ((config.admins || config.members) && config.teams) {
    const allowed = new Set([
      ...(config.admins || []).map((u) => u.toLowerCase()),
      ...(config.members || []).map((u) => u.toLowerCase())
    ])
    const missing = []
    for (const team of config.teams) {
      for (const m of team.members || []) {
        if (!allowed.has(m.username.toLowerCase())) {
          missing.push(`${m.username} (team "${team.name}")`)
        }
      }
    }
    if (missing.length) {
      throw new Error(
        'team members not declared in admins/members:\n  - ' + missing.join('\n  - ') +
        '\nadd them to admins/members (extend a shared file if the canonical list lives elsewhere)'
      )
    }
  }

  const rootApps = new Set((config.apps || []).filter((a) => a && a.name).map((a) => slugify(a.name)))

  for (const k of Object.keys(config)) {
    if (!ROOT_KEYS.has(k)) warn('unknown property "' + k + '" at config root' + suggest(k, ROOT_KEYS, null))
  }
  validateNpmOrgs(config, warn)
  validateNpmMirror(config, warn, fail)
  for (const raw of config.repos || []) {
    for (const k of Object.keys(raw)) {
      if (!REPO_KEYS.has(k)) warn('unknown property "' + k + '" on repo "' + (raw.name || '?') + '"' + suggest(k, REPO_KEYS, REPO_ALIASES))
    }
    validateMerging(raw.merging, 'repo "' + (raw.name || '?') + '"', warn)
    if (raw.renamedFrom !== undefined && raw.renamedFrom === raw.name) {
      warn('"renamedFrom" on repo "' + raw.name + '" equals its name and is ignored')
    }
    validateSecretNames(raw.secrets, 'repo "' + (raw.name || '?') + '"')
    if (raw.deleted !== true) validateNpmBlock(raw, config, warn)
    if (raw.deleted !== true) {
      // apps can arrive through a defaults pack, so check the merged entry
      const where = 'repo "' + (raw.name || '?') + '"'
      for (const slug of normalizeRepoApps(resolveDefaults(raw, config.defaults).apps, where)) {
        if (rootApps.has(slug)) throw new Error('app "' + slug + '" is declared both in the root "apps" list and on ' + where + ', pick one place or they undo each other')
      }
    }
    for (const env of raw.environments || []) {
      const where = 'environment "' + env.name + '" on repo "' + (raw.name || '?') + '"'
      validateSecretNames(env.secrets, where)
      try {
        deploymentPolicy(env.deploymentBranches)
      } catch (err) {
        throw new Error(err.message + ' on ' + where)
      }
    }
  }
  for (const name of Object.keys(config.orgSecrets || {})) {
    const s = config.orgSecrets[name]
    if (!s || typeof s !== 'object') throw new Error('orgSecrets "' + name + '" must be an object like { "visibility": "selected", "repos": [...] }')
    if (s.visibility !== undefined && !SECRET_VISIBILITY.has(s.visibility)) throw new Error('orgSecrets "' + name + '" visibility must be one of all, private, selected')
    if (s.visibility === 'selected' && !(Array.isArray(s.repos) && s.repos.length)) throw new Error('orgSecrets "' + name + '" with visibility "selected" needs a non-empty "repos" list')
    if (s.visibility !== 'selected' && s.repos) warn('orgSecrets "' + name + '" lists repos but visibility is not "selected", ignored')
  }
  for (const name of Object.keys(config.defaults || {})) {
    const entry = config.defaults[name]
    for (const k of Object.keys(entry || {})) {
      if (k === 'deleted') {
        warn('"deleted" on defaults "' + name + '" is ignored — set it on the repo entry')
        continue
      }
      if (!DEFAULTS_KEYS.has(k)) warn('unknown property "' + k + '" on defaults "' + name + '"' + suggest(k, DEFAULTS_KEYS, null))
    }
    validateMerging(entry && entry.merging, 'defaults "' + name + '"', warn)
  }
}

function validateNpmOrgs(config, warn = warnStderr) {
  const npmOrgs = config.npmOrgs
  if (npmOrgs === undefined) return
  assertNpmResolved(config)
  if (!npmOrgs || typeof npmOrgs !== 'object' || Array.isArray(npmOrgs)) throw new Error('npmOrgs must be an object keyed by npm org name')

  for (const org of Object.keys(npmOrgs)) {
    const where = 'npmOrgs "' + org + '"'
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(org)) throw new Error(where + ' is not an npm org name, write it without the "@"')
    const entry = npmOrgs[org]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(where + ' must be an object like { "members": [...], "teams": [...] }')
    for (const k of Object.keys(entry)) {
      if (!NPM_ORG_KEYS.has(k)) warn('unknown property "' + k + '" in ' + where + suggest(k, NPM_ORG_KEYS, null))
    }

    if (entry.seats !== undefined && entry.mirror === undefined) throw new Error('seats of ' + where + ' is derived from mirror, do not write it')
    const roster = new Set(Array.isArray(entry.seats) ? entry.seats : [])
    if (entry.members !== undefined) {
      if (!Array.isArray(entry.members)) throw new Error('members of ' + where + ' must be a list like [{ "username": "alice", "role": "owner" }]')
      for (const m of entry.members) {
        if (!m || typeof m !== 'object' || typeof m.username !== 'string' || !m.username) throw new Error('members of ' + where + ' must be objects with a "username"')
        if (!NPM_ROLES.has(m.role)) throw new Error('member "' + m.username + '" of ' + where + ' needs a "role" of developer, admin or owner')
        if (roster.has(m.username)) throw new Error('member "' + m.username + '" is listed twice in ' + where)
        roster.add(m.username)
      }
    }

    if (entry.teams === undefined) continue
    if (!Array.isArray(entry.teams)) throw new Error('teams of ' + where + ' must be a list like [{ "name": "sdk", "members": ["alice"] }]')
    const seen = new Set()
    const missing = []
    for (const t of entry.teams) {
      if (!t || typeof t !== 'object' || typeof t.name !== 'string') throw new Error('teams of ' + where + ' must be objects with a "name"')
      if (!/^[a-z0-9][a-z0-9-]*$/.test(t.name)) throw new Error('team "' + t.name + '" of ' + where + ' is not an npm team name (lowercase letters, digits and hyphens)')
      if (seen.has(t.name)) throw new Error('team "' + t.name + '" is listed twice in ' + where)
      seen.add(t.name)
      for (const k of Object.keys(t)) {
        if (k !== 'name' && k !== 'members') warn('unknown property "' + k + '" on team "' + t.name + '" of ' + where)
      }
      if (t.members !== undefined && (!Array.isArray(t.members) || t.members.some((u) => typeof u !== 'string' || !u))) {
        throw new Error('members of team "' + t.name + '" of ' + where + ' must be a list of npm usernames')
      }
      // a file that holds teams but no roster is a slice of the org, the
      // roster lives elsewhere and cannot be checked from here
      if (entry.members === undefined) continue
      for (const u of t.members || []) if (!roster.has(u)) missing.push(u + ' (team "' + t.name + '")')
    }
    if (missing.length) throw new Error('team members not declared in members of ' + where + ':\n  - ' + missing.join('\n  - '))
  }
}

function validateNpmMirror(config, warn = warnStderr, fail = warn) {
  const npmOrgs = config.npmOrgs
  if (!npmOrgs || typeof npmOrgs !== 'object') return
  const people = config.people || {}
  const ghTeams = Array.isArray(config.teams) ? config.teams : []
  const byName = new Map(ghTeams.map((t) => [npmTeamName(t.name), t]))

  for (const org of Object.keys(npmOrgs)) {
    const entry = npmOrgs[org]
    if (!entry || !Array.isArray(entry.mirror)) continue
    // someone on a mirrored team who is no member of the org is a typo or a
    // leaver. a member without an npm username is neither, they have none.
    // one line per person, however many mirrored teams they are on
    const unknown = new Map()
    for (const name of entry.mirror) {
      const team = byName.get(npmTeamName(name))
      if (!team) continue
      for (const login of teamLogins(team, ghTeams)) {
        if (people[String(login).toLowerCase()] !== undefined) continue
        if (!unknown.has(login)) unknown.set(login, [])
        unknown.get(login).push(name)
      }
    }
    for (const [login, teams] of unknown) {
      fail('"' + login + '" (team "' + teams.join('", "') + '") is not in the members of the org, they get no access to npm org "' + org + '"')
    }
  }
}

// the block as apply will see it: defaults merged, and a legacy bare preset
// name looked up. "$ref"s are resolved before this runs
function validateNpmBlock(raw, config, warn = warnStderr) {
  let block = resolveDefaults(raw, config.defaults).npm
  if (typeof block === 'string') block = (config.presets || {})[block]
  if (!block || typeof block !== 'object') return

  for (const npm of Array.isArray(block) ? block : [block]) {
    if (!npm || typeof npm !== 'object') continue
    const pkg = npmPackageName(npm, raw.name || '?')
    const where = 'npm package "' + pkg + '" on repo "' + (raw.name || '?') + '"'
    for (const k of Object.keys(npm)) {
      if (!NPM_BLOCK_KEYS.has(k)) warn('unknown property "' + k + '" in ' + where + suggest(k, NPM_BLOCK_KEYS, null))
    }
    if (npm.access !== undefined && !NPM_ACCESS.has(npm.access)) throw new Error('access of ' + where + ' must be "public" or "private"')
    const scope = npmScope(pkg)
    if (npm.access === 'private' && !scope) throw new Error(where + ' is unscoped, only a scoped package can be private')
    if (npm.mirrorTeams !== undefined && typeof npm.mirrorTeams !== 'boolean') throw new Error('mirrorTeams of ' + where + ' must be true or false')
    if (npm.mirrorTeams === true && npm.access !== 'private') throw new Error(where + ' has mirrorTeams but is not "access": "private", anyone can read a public package')

    if (npm.teams === undefined) continue
    if (!Array.isArray(npm.teams)) throw new Error('teams of ' + where + ' must be a list like [{ "team": "scope:team", "permission": "read-only" }]')
    const seen = new Set()
    for (const g of npm.teams) {
      if (!g || typeof g !== 'object' || typeof g.team !== 'string' || !/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9-]*$/.test(g.team)) {
        throw new Error('teams of ' + where + ' must name each team as "scope:team"')
      }
      if (!NPM_PERMISSIONS.has(g.permission)) throw new Error('team "' + g.team + '" on ' + where + ' needs a "permission" of read-only or read-write')
      if (seen.has(g.team)) throw new Error('team "' + g.team + '" is granted twice on ' + where)
      seen.add(g.team)
      if (scope && g.team.split(':')[0] !== scope) throw new Error('team "' + g.team + '" belongs to another npm org than ' + where)
    }
  }
}

// "$ref"s are already resolved here. A legacy bare preset name ("merging": "name")
// is still a string and resolves later, so it goes unchecked
function validateMerging(merging, where, warn = warnStderr) {
  if (!merging || typeof merging !== 'object') return
  for (const k of Object.keys(merging)) {
    if (MERGING_KEYS.has(k)) continue
    warn('unknown property "' + k + '" in merging on ' + where + suggest(k, MERGING_KEYS, null))
  }
}

// everything that can be said about a config without asking GitHub. takes a
// config or a manifest, a manifest also gets the checks that span its files
function lint(configPath, opts = {}) {
  const problems = []
  const loaded = []
  const files = expandIncludes(configPath)
  let people = null
  try {
    people = peopleFor(files, opts.members)
  } catch (err) {
    problems.push({ file: path.resolve(configPath), level: 'error', message: err.message })
  }

  for (const file of files) {
    try {
      const config = loadConfig(file, { people })
      validateConfig(config, (message) => problems.push({ file, level: 'warning', message }), (message) => problems.push({ file, level: 'error', message }))
      // unknown defaults and old-style preset names only surface on resolve
      for (const raw of config.repos || []) {
        if (raw.deleted !== true) resolve(resolveDefaults(raw, config.defaults), config.presets || {})
      }
      loaded.push({ file, config })
    } catch (err) {
      problems.push({ file, level: 'error', message: err.message })
    }
  }

  // an installation's repo list is one org-wide thing, a root "apps" entry in
  // one file and the same app on a repo entry in another would fight over it
  const rootApps = new Map()
  for (const { file, config } of loaded) {
    for (const a of config.apps || []) {
      if (a && a.name) rootApps.set(config.org + '/' + slugify(a.name), file)
    }
  }
  for (const { file, config } of loaded) {
    const seen = new Set()
    for (const raw of config.repos || []) {
      if (raw.deleted === true) continue
      for (const slug of normalizeRepoApps(resolveDefaults(raw, config.defaults).apps, 'repo "' + raw.name + '"')) {
        const other = rootApps.get(config.org + '/' + slug)
        if (!other || other === file || seen.has(slug)) continue
        seen.add(slug)
        problems.push({ file, level: 'error', message: 'app "' + slug + '" is on repo entries here and in the root "apps" list of ' + path.relative(process.cwd(), other) + ', pick one place' })
      }
    }
  }

  lintNpmOrgs(loaded, problems)

  return problems
}

// an npm org can be sliced over several files, the way a GitHub org is. two
// files that both hold the same team, or the same roster, would each undo
// what the other applied, and a grant to a team nobody declares fails on apply
function lintNpmOrgs(loaded, problems) {
  const rel = (file) => path.relative(process.cwd(), file)
  const rosters = new Map()
  const teams = new Map()
  const orgs = new Set()

  for (const { file, config } of loaded) {
    for (const org of Object.keys(config.npmOrgs || {})) {
      const entry = config.npmOrgs[org] || {}
      orgs.add(org)
      if (entry.members) {
        if (rosters.has(org)) problems.push({ file, level: 'error', message: 'members of npm org "' + org + '" are also declared in ' + rel(rosters.get(org)) + ', keep the roster in one file' })
        else rosters.set(org, file)
      }
      for (const t of entry.teams || []) {
        const key = org + ':' + t.name
        if (teams.has(key)) problems.push({ file, level: 'error', message: 'npm team "' + key + '" is also declared in ' + rel(teams.get(key)) + ', keep it in one file' })
        else teams.set(key, file)
      }
    }
  }

  // GitHub hands a child team its parent's access. the mirror writes that out
  // from the teams of one file, a child declared in another would be left out
  const mirrored = new Map()
  for (const { file, config } of loaded) {
    for (const org of Object.keys(config.npmOrgs || {})) {
      const entry = config.npmOrgs[org] || {}
      for (const name of Array.isArray(entry.mirror) ? entry.mirror : []) mirrored.set(config.org + '/' + npmTeamName(name), file)
    }
  }
  for (const { file, config } of loaded) {
    for (const t of Array.isArray(config.teams) ? config.teams : []) {
      if (!t || !t.parent) continue
      const other = mirrored.get(config.org + '/' + npmTeamName(t.parent))
      if (!other || other === file) continue
      problems.push({ file, level: 'error', message: 'team "' + t.name + '" has parent "' + t.parent + '", which ' + rel(other) + ' mirrors to npm, keep a mirrored team and its children in one file' })
    }
  }

  for (const { file, config } of loaded) {
    const missing = new Set()
    for (const raw of config.repos || []) {
      if (raw.deleted === true) continue
      let repo
      try {
        repo = resolve(resolveDefaults(raw, config.defaults), config.presets || {})
      } catch {
        continue // reported above
      }
      const block = repo.npm
      for (const npm of Array.isArray(block) ? block : block ? [block] : []) {
        if (!npm || typeof npm !== 'object') continue
        const pkg = npmPackageName(npm, repo.name)
        // things an apply does not need to repeat every time it runs
        if (npm.mirrorTeams === true && Array.isArray(repo.collaborators) && repo.collaborators.length) {
          problems.push({ file, level: 'warning', message: 'collaborators of repo "' + repo.name + '" are not mirrored, they cannot install ' + pkg + ' unless a team has them' })
        }
        // the repo is closed and its package is not: the code is public
        // after all. that may be meant, and "access": "public" says so.
        // archiving the repo takes nothing off the registry
        if (repo.private === true && npm.access === undefined) {
          problems.push({ file, level: 'error', message: 'repo "' + repo.name + '" is private but publishes ' + pkg + ' as a public package, set "access" to say which is meant' })
        }
        for (const g of (npm && npm.teams) || []) {
          if (!g || typeof g.team !== 'string') continue
          const [org, name] = g.team.split(':')
          if (name === NPM_DEFAULT_TEAM || teams.has(g.team)) continue
          // a single file linted on its own cannot see the teams of an org
          // that is declared elsewhere
          if (!orgs.has(org) && loaded.length === 1) continue
          missing.add(g.team)
        }
      }
    }
    for (const team of missing) problems.push({ file, level: 'error', message: 'npm team "' + team + '" is granted on a package here but declared in none of the linted files' })
  }
}

// the repo entries exactly as apply sees them, with extends, defaults and
// presets all folded in. name is "repo" or "org/repo", without one every
// repo is returned. takes a config or a manifest
function preview(configPath, name, opts = {}) {
  const slash = name ? name.indexOf('/') : -1
  const org = slash === -1 ? null : name.slice(0, slash)
  const repoName = name ? name.slice(slash + 1) : null
  const out = []

  const files = expandIncludes(configPath)
  const people = peopleFor(files, opts.members)
  for (const file of files) {
    const config = loadConfig(file, { people })
    if (org && (config.org || '').toLowerCase() !== org.toLowerCase()) continue
    for (const raw of config.repos || []) {
      if (repoName && (raw.name || '').toLowerCase() !== repoName.toLowerCase()) continue
      const repo = raw.deleted === true ? raw : resolve(resolveDefaults(raw, config.defaults), config.presets || {})
      // name first, the defaults merge leaves it wherever it fell
      out.push({ file, org: config.org, repo: { name: repo.name, ...repo } })
    }
  }

  return out
}

function validateSecretNames(secrets, where) {
  if (secrets === undefined) return
  if (typeof secrets === 'string') throw new Error('secrets on ' + where + ' is a file path, it must now be a list of names like ["NPM_TOKEN"] (values are prompted for on apply)')
  if (!Array.isArray(secrets) || secrets.some((s) => typeof s !== 'string' || !s)) throw new Error('secrets on ' + where + ' must be a list of names')
}

function normalizeSecretNames(names) {
  return [...new Set(names)].sort()
}

function normalizeOrgSecrets(orgSecrets) {
  const out = {}
  for (const name of Object.keys(orgSecrets)) {
    const s = orgSecrets[name]
    const entry = { visibility: s.visibility || 'private' }
    if (entry.visibility === 'selected') entry.repos = normalizeSecretNames(s.repos)
    out[name] = entry
  }
  return out
}

function suggest(unknown, allowed, aliases) {
  if (aliases && aliases[unknown]) return ' — did you mean "' + aliases[unknown] + '"?'
  let best = null
  let bestDist = Infinity
  for (const k of allowed) {
    const d = editDistance(unknown, k)
    if (d < bestDist) { bestDist = d; best = k }
  }
  if (best && bestDist <= Math.max(2, Math.floor(unknown.length / 3))) return ' — did you mean "' + best + '"?'
  return ''
}

function editDistance(a, b) {
  const m = a.length, n = b.length
  if (!m) return n
  if (!n) return m
  const prev = new Array(n + 1)
  const curr = new Array(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]
  }
  return prev[n]
}

// opts.people is the people of other files, from loadPeople
function loadConfig(configPath, opts = {}) {
  const raw = loadConfigInner(path.resolve(configPath), new Set())
  if (raw.people !== undefined) throw new Error('people is derived from admins and members, do not write it')
  return deriveNpmOrgs(resolveNpmOrgs(normalizeMembers(expandPresets(raw), opts.people)))
}

// the people of several config files as one index. an npm org names its
// members by GitHub login, who they are on npm is on the org's member list,
// which usually lives in another file
function loadPeople(configPaths) {
  let people = null
  for (const configPath of configPaths) {
    const raw = loadConfigInner(path.resolve(configPath), new Set())
    for (const key of ['admins', 'members']) {
      if (!Array.isArray(raw[key])) continue
      people = people || {}
      for (const entry of raw[key]) addPerson(people, memberRecord(entry, key + ' of ' + configPath), configPath)
    }
  }
  return people
}

// the member lists a set of files can see: their own when they are applied
// together as a manifest, and that of a file named with --members
function peopleFor(files, members) {
  const from = members ? [members] : []
  if (files.length > 1) from.push(...files)
  return from.length ? loadPeople(from) : null
}

// an npm org names people the way everything else in a config does, by
// GitHub login. this swaps each for the npm username on their member record,
// so that apply, state and lint only ever see npm usernames. someone the
// member list does not know, or knows without an npm username, cannot be put
// in an npm org, and saying so beats leaving them out quietly
const NPM_RESOLVED = Symbol('npm usernames resolved')

function resolveNpmOrgs(config) {
  const npmOrgs = config.npmOrgs
  if (!npmOrgs || typeof npmOrgs !== 'object' || Array.isArray(npmOrgs)) return config
  if (config[NPM_RESOLVED] || !config.people) return config

  const npmName = (login, where) => {
    if (typeof login !== 'string') return login
    const npm = config.people[login.toLowerCase()]
    if (npm === undefined) throw new Error('"' + login + '" in ' + where + ' is not in the members of the org')
    if (npm === null) throw new Error('"' + login + '" in ' + where + ' has no npm username on their member record')
    return npm
  }

  const out = {}
  for (const org of Object.keys(npmOrgs)) {
    const entry = npmOrgs[org]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      out[org] = entry
      continue
    }
    const where = 'npmOrgs "' + org + '"'
    out[org] = { ...entry }
    if (Array.isArray(entry.members)) {
      out[org].members = entry.members.map((m) => (m && typeof m === 'object' ? { ...m, username: npmName(m.username, 'members of ' + where) } : m))
    }
    if (Array.isArray(entry.teams)) {
      out[org].teams = entry.teams.map((t) => {
        if (!t || typeof t !== 'object' || !Array.isArray(t.members)) return t
        return { ...t, members: t.members.map((u) => npmName(u, 'team "' + t.name + '" of ' + where)) }
      })
    }
  }
  return { ...config, npmOrgs: out, [NPM_RESOLVED]: true }
}

// without the member list a login cannot be turned into an npm username,
// and applying the names as they stand would address the wrong accounts
function assertNpmResolved(config) {
  const npmOrgs = config.npmOrgs
  if (!npmOrgs || typeof npmOrgs !== 'object' || config[NPM_RESOLVED]) return
  for (const org of Object.keys(npmOrgs)) {
    const entry = npmOrgs[org]
    if (!entry || typeof entry !== 'object' || (!entry.members && !entry.teams && entry.mirror === undefined)) continue
    throw new Error('npmOrgs "' + org + '" names people, and this file does not list the members of the org. Apply it through a manifest that includes the file that does, or name that file with --members')
  }
}

const NPM_USERNAME = /^[a-z0-9][a-z0-9._-]*$/
const MEMBER_KEYS = new Set(['github', 'npm', 'role'])
const MEMBER_ROLES = new Set(['admin', 'member'])

// one person of the org. a string is someone whose npm username is their
// GitHub login, the record is for when they differ, or when there is no npm
// account at all. everywhere else a config names a person, it is by their
// GitHub login
function memberRecord(entry, where) {
  // npm usernames are lower case, GitHub logins keep the case they were typed in
  if (typeof entry === 'string' && entry) return { github: entry, npm: entry.toLowerCase() }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.github !== 'string' || !entry.github) {
    throw new Error(where + ' must list GitHub logins, or records like { "github": "login", "npm": "username" }')
  }
  for (const k of Object.keys(entry)) {
    if (!MEMBER_KEYS.has(k)) throw new Error('unknown property "' + k + '" on member "' + entry.github + '" in ' + where + suggest(k, MEMBER_KEYS, null))
  }
  if (entry.npm !== undefined && (typeof entry.npm !== 'string' || !NPM_USERNAME.test(entry.npm))) {
    throw new Error('npm of member "' + entry.github + '" in ' + where + ' must be an npm username (lowercase), leave it out for someone without one')
  }
  if (entry.role !== undefined && !MEMBER_ROLES.has(entry.role)) {
    throw new Error('role of member "' + entry.github + '" in ' + where + ' must be "admin" or "member"')
  }
  return { github: entry.github, npm: entry.npm === undefined ? null : entry.npm, role: entry.role }
}

function addPerson(people, record, where) {
  const key = record.github.toLowerCase()
  if (people[key] !== undefined && people[key] !== record.npm) {
    const names = [people[key], record.npm].map((n) => (n === null ? 'none' : '"' + n + '"'))
    throw new Error('member "' + record.github + '" has two npm usernames, ' + names.join(' and ') + ' (' + where + ')')
  }
  people[key] = record.npm
}

// the shortest way to write a person: the login alone when npm has the same
// name, a record otherwise
function writtenMember(login, people) {
  const npm = people[login.toLowerCase()]
  if (npm === login.toLowerCase()) return login
  return npm ? { github: login, npm } : { github: login }
}

// folds member records down to what the rest of octoops has always worked
// with, lists of GitHub logins, and keeps who is who elsewhere next to them
// as "people": GitHub login in lower case to npm username, null for none.
// given holds the people of other files, see loadPeople
function normalizeMembers(config, given) {
  // people is only ever made here, a config that has it has been through
  if (config.people !== undefined) return config
  if (config.admins === undefined && config.members === undefined && !given) return config

  const people = { ...(given || {}) }
  const out = { ...config }
  // a record can say its own role, so one list can hold everybody. the two
  // lists of logins are still what the rest of octoops reads, and what state
  // holds, so a config moved from "admins" to records reads the same state.
  // a list that names no admin leaves the admins unmanaged, as before
  const lists = { admins: [], members: [] }
  const said = new Map()
  for (const key of ['admins', 'members']) {
    if (config[key] === undefined) continue
    if (!Array.isArray(config[key])) throw new Error(key + ' must be a list')
    const implied = key === 'admins' ? 'admin' : 'member'
    for (const entry of config[key]) {
      const r = memberRecord(entry, key)
      addPerson(people, r, key)
      const role = r.role || implied
      const id = r.github.toLowerCase()
      // someone in both plain lists is as old as the two lists. a record
      // that says a role is a statement, and two of those cannot disagree
      const before = said.get(id)
      const clash = before && before.role !== role && (before.explicit || r.role !== undefined)
      if (clash || (key === 'admins' && r.role === 'member')) {
        throw new Error('"' + r.github + '" is an admin in one place and a member in another')
      }
      said.set(id, { role, explicit: r.role !== undefined || !!(before && before.explicit) })
      lists[role === 'admin' ? 'admins' : 'members'].push(r.github)
    }
  }
  if (config.members !== undefined) out.members = lists.members
  if (config.admins !== undefined || lists.admins.length) out.admins = lists.admins
  out.people = people
  return out
}

function expandIncludes(configPath) {
  return expandIncludesInner(path.resolve(configPath), new Set())
}

function expandIncludesInner(configPath, seen) {
  if (seen.has(configPath)) throw new Error('includes cycle at ' + configPath)
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
  if (!raw.includes) return [configPath]

  const FORBIDDEN = ['org', 'repos', 'teams', 'admins', 'members', 'security', 'runnerGroups', 'hostedRunners', 'pruneOfflineRunners', 'enterprise', 'extends', 'presets', 'defaults', 'npmOrgs']
  for (const k of FORBIDDEN) {
    if (k in raw) throw new Error('manifest ' + configPath + ' has both "includes" and "' + k + '" — manifests are orchestration-only')
  }

  const next = new Set(seen)
  next.add(configPath)
  const dir = path.dirname(configPath)
  const out = []
  for (const ref of raw.includes) {
    out.push(...expandIncludesInner(path.resolve(dir, ref), next))
  }
  return out
}

function loadConfigInner(configPath, seen) {
  if (seen.has(configPath)) throw new Error('extends cycle at ' + configPath)
  const path2 = new Set(seen)
  path2.add(configPath)
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
  if (!config.extends) return config
  const refs = Array.isArray(config.extends) ? config.extends : [config.extends]
  const dir = path.dirname(configPath)
  let merged = {}
  for (const ref of refs) {
    const subPath = path.resolve(dir, ref)
    merged = joinConfigs(merged, loadConfigInner(subPath, path2))
  }
  delete config.extends
  return joinConfigs(merged, config)
}

// Combine two configs across an `extends` boundary. Everything deep-merges
// (overlay wins), except the `presets` and `defaults` maps, which join at the
// key level: the inner file's value for a given name replaces the parent's
// wholesale, so an inner preset never inherits stale fields from the parent.
function joinConfigs(base, overlay) {
  const out = deepMerge(base, overlay)
  for (const key of ['presets', 'defaults']) {
    if (base[key] || overlay[key]) out[key] = { ...base[key], ...overlay[key] }
  }
  return out
}

function deepMerge(base, overlay) {
  if (Array.isArray(overlay) || overlay === null || typeof overlay !== 'object') return overlay
  if (Array.isArray(base) || base === null || typeof base !== 'object') return { ...overlay }
  const out = { ...base }
  for (const key of Object.keys(overlay)) {
    const ov = overlay[key]
    if (ov && typeof ov === 'object' && !Array.isArray(ov) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], ov)
    } else {
      out[key] = ov
    }
  }
  return out
}

function changed(a, b) {
  return JSON.stringify(a) !== JSON.stringify(b)
}

function secretsChanged(names, prevNames, opts) {
  if (changed(normalizeSecretNames(names), prevNames || [])) return true
  return names.some((n) => opts.invalidate.has(n))
}

function repoChanged(repo, prev, opts) {
  if (repo.archived && !prev.archived) return true
  if (repo.archived) {
    // Archived repos are frozen on GitHub, but npm lives on the registry —
    // still reconcile it (e.g. deprecation) when the block changed vs state.
    if ((repo.npm || prev.npm) && changed(repo.npm, prev.npm)) return true
    return false
  }
  if (prev.archived && !repo.archived) return true
  const settings = {}
  const prevSettings = {}
  for (const k of ['description', 'homepage', 'private', 'internal', 'defaultBranch', 'merging', 'wiki', 'projects', 'issues', 'discussions', 'security', 'template']) {
    if (repo[k] === undefined) continue
    if (k === 'template' && typeof repo[k] !== 'boolean') continue
    settings[k] = repo[k]
    prevSettings[k] = prev[k]
  }
  if (changed(settings, prevSettings)) return true
  if ((repo.topics || prev.topics) && changed(repo.topics, prev.topics)) return true
  if ((repo.teams || prev.teams) && changed(repo.teams, prev.teams)) return true
  if ((repo.collaborators || prev.collaborators) && changed(repo.collaborators, prev.collaborators)) return true
  if ((repo.deployKeys || prev.deployKeys) && changed(repo.deployKeys, prev.deployKeys)) return true
  if ((repo.apps || prev.apps) && changed(repo.apps, prev.apps)) return true
  if (changed(repo.branchProtection, prev.branchProtection)) return true
  if (changed(repo.environments, prev.environments)) return true
  if ((repo.rulesets || prev.rulesets) && changed(repo.rulesets, prev.rulesets)) return true
  if ((repo.npm || prev.npm) && changed(repo.npm, prev.npm)) return true
  if ((repo.pypi || prev.pypi) && changed(repo.pypi, prev.pypi)) return true
  if ((repo.crates || prev.crates) && changed(repo.crates, prev.crates)) return true
  if ((repo.nuget || prev.nuget) && changed(repo.nuget, prev.nuget)) return true
  if ((repo.pubDev || prev.pubDev) && changed(repo.pubDev, prev.pubDev)) return true
  if ((repo.githubPackages || prev.githubPackages) && changed(repo.githubPackages, prev.githubPackages)) return true
  if (repo.actionsAccess !== undefined && repo.actionsAccess !== prev.actionsAccess) return true
  if (repo.forkPrContributorApproval !== undefined && repo.forkPrContributorApproval !== prev.forkPrContributorApproval) return true
  if (repo.pages !== undefined && changed(repo.pages, prev.pages)) return true
  if ((repo.secrets || prev.secrets) && secretsChanged(repo.secrets || [], prev.secrets, opts)) return true
  if (repo.environments && repo.environments.some((e) => (e.secrets || (prev.envSecrets || {})[e.name]) && secretsChanged(e.secrets || [], (prev.envSecrets || {})[e.name], opts))) return true
  if (prev.envSecrets && !repo.environments) return true
  if (repo.init && !prev.initialized) return true
  return false
}

async function reconcile(org, repo, prev, dry, done, opts) {
  if (!repoChanged(repo, prev, opts)) return

  if (repo.archived) {
    // npm/registry state is independent of GitHub's archive flag, so reconcile
    // it even here; everything else on an archived repo is read-only, skip it.
    await reconcileNpmBlock(org, repo, prev, dry, done)
    if (!prev.archived) {
      // an archived repo is frozen, so a repo that does not exist yet has to be
      // created and initialized before the flag is flipped
      await ensureRepo(org, repo, prev, dry, done)
      print(dry, 'archive', `${org}/${repo.name}`)
      if (!dry)
        await gh(['api', `repos/${org}/${repo.name}`, '--method', 'PATCH', '--input', '-'], {
          body: { archived: true }
        })
    }
    done.archived = true
    return
  }

  if (!repo.archived && prev.archived) {
    print(dry, 'unarchive', `${org}/${repo.name}`)
    if (!dry)
      await gh(['api', `repos/${org}/${repo.name}`, '--method', 'PATCH', '--input', '-'], {
        body: { archived: false }
      })
    done.archived = false
    delete prev.archived
  }

  await ensureRepo(org, repo, prev, dry, done)

  const settings = {}
  const prevSettings = {}
  for (const k of ['description', 'homepage', 'private', 'internal', 'defaultBranch', 'merging', 'wiki', 'projects', 'issues', 'discussions', 'security', 'template']) {
    if (repo[k] === undefined) continue
    if (k === 'template' && typeof repo[k] !== 'boolean') continue
    settings[k] = repo[k]
    prevSettings[k] = prev[k]
  }

  if (changed(settings, prevSettings)) {
    await reconcileSettings(org, repo, dry, prev)
  }
  if (repo.description !== undefined) done.description = repo.description
  if (repo.homepage !== undefined) done.homepage = repo.homepage
  if (repo.private !== undefined) done.private = repo.private
  if (repo.internal !== undefined) done.internal = repo.internal
  if (repo.defaultBranch) done.defaultBranch = repo.defaultBranch
  if (repo.merging) done.merging = repo.merging
  if (repo.wiki !== undefined) done.wiki = repo.wiki
  if (repo.projects !== undefined) done.projects = repo.projects
  if (repo.issues !== undefined) done.issues = repo.issues
  if (repo.discussions !== undefined) done.discussions = repo.discussions
  if (typeof repo.template === 'boolean') done.template = repo.template
  if (repo.security) done.security = repo.security

  if (repo.security && repo.security.codeScanningDefaultSetup !== undefined) {
    const prevCs = prev.security && prev.security.codeScanningDefaultSetup
    if (prevCs !== repo.security.codeScanningDefaultSetup) {
      await reconcileCodeScanning(org, repo.name, repo.security.codeScanningDefaultSetup, dry)
    }
  }

  if (repo.actionsAccess !== undefined && repo.actionsAccess !== prev.actionsAccess) {
    await reconcileActionsAccess(org, repo.name, repo.actionsAccess, dry)
  }
  if (repo.actionsAccess !== undefined) done.actionsAccess = repo.actionsAccess

  if (repo.forkPrContributorApproval !== undefined && repo.forkPrContributorApproval !== prev.forkPrContributorApproval) {
    await reconcileForkPrContributorApproval(org, repo.name, repo.forkPrContributorApproval, dry)
  }
  if (repo.forkPrContributorApproval !== undefined) done.forkPrContributorApproval = repo.forkPrContributorApproval

  if (repo.pages !== undefined && changed(repo.pages, prev.pages)) {
    await reconcilePages(org, repo.name, repo.pages, dry, opts)
  }
  if (repo.pages !== undefined) done.pages = repo.pages

  if ((repo.topics || prev.topics) && changed(repo.topics, prev.topics)) {
    await reconcileTopics(org, repo.name, repo.topics || [], dry)
  }
  done.topics = repo.topics

  if ((repo.teams || prev.teams) && changed(repo.teams, prev.teams)) {
    done.teams = await reconcileTeams(org, repo.name, repo.teams || [], prev.teams, dry)
  } else {
    done.teams = repo.teams
  }

  if ((repo.collaborators || prev.collaborators) && changed(repo.collaborators, prev.collaborators)) {
    done.collaborators = await reconcileCollaborators(org, repo.name, repo.collaborators || [], prev.collaborators, dry)
  } else {
    done.collaborators = repo.collaborators
  }

  if ((repo.deployKeys || prev.deployKeys) && changed(repo.deployKeys, prev.deployKeys)) {
    done.deployKeys = await reconcileDeployKeys(org, repo.name, repo.deployKeys, prev.deployKeys, dry)
  } else {
    done.deployKeys = repo.deployKeys
  }

  if ((repo.apps || prev.apps) && changed(repo.apps, prev.apps)) {
    await reconcileRepoApps(org, repo.name, repo.apps, prev.apps, dry, opts)
  }
  done.apps = repo.apps

  if (changed(repo.branchProtection, prev.branchProtection)) {
    for (const rule of repo.branchProtection || []) {
      await reconcileBranchProtection(org, repo.name, rule, dry)
    }
    const prevBranches = new Set((prev.branchProtection || []).map((r) => r.branch || 'main'))
    const desiredBranches = new Set((repo.branchProtection || []).map((r) => r.branch || 'main'))
    for (const branch of prevBranches) {
      if (desiredBranches.has(branch)) continue
      print(dry, 'remove-branch-protection', `${org}/${repo.name}`, branch)
      if (!dry) {
        try {
          await gh(['api', `repos/${org}/${repo.name}/branches/${branch}/protection`, '--method', 'DELETE'])
        } catch (err) {
          if (!/Branch not protected|Not Found/.test(err.message)) throw err
        }
      }
    }
  }
  done.branchProtection = repo.branchProtection

  if (changed(repo.environments, prev.environments)) {
    const hasReviewers = (repo.environments || []).some((e) => e.reviewers && e.reviewers.length)
    const skip = hasReviewers && repo.private !== false && !opts.enterprise

    // deleting takes its secrets and branch policies with it on GitHub
    const desiredEnvs = new Set((repo.environments || []).map((e) => e.name))
    for (const env of prev.environments || []) {
      if (desiredEnvs.has(env.name)) continue
      print(dry, 'remove-environment', `${org}/${repo.name}`, env.name)
      if (!dry) await ghIgnoreNotFound(['api', `repos/${org}/${repo.name}/environments/${env.name}`, '--method', 'DELETE'])
    }

    if (skip) {
      print(dry, 'skip-environments', `${org}/${repo.name}`, 'requires enterprise for private repos with reviewers')
    } else {
      for (const env of repo.environments || []) {
        await reconcileEnvironment(org, repo.name, env, dry)
      }
      done.environments = repo.environments
    }
  }

  if ((repo.rulesets || prev.rulesets) && changed(repo.rulesets, prev.rulesets)) {
    done.rulesets = await reconcileRulesets(org, repo.name, repo.rulesets || [], prev.rulesets, dry)
  } else {
    done.rulesets = repo.rulesets
  }

  await reconcileNpmBlock(org, repo, prev, dry, done)

  if (repo.pypi && changed(repo.pypi, prev.pypi)) {
    const pypis = Array.isArray(repo.pypi) ? repo.pypi : [repo.pypi]
    for (const pypi of pypis) await reconcilePypi(org, repo.name, pypi, dry)
  }
  if (repo.pypi) done.pypi = repo.pypi

  await reconcileCratesBlock(org, repo, prev, dry, done)

  if (repo.nuget && changed(repo.nuget, prev.nuget)) {
    const nugets = Array.isArray(repo.nuget) ? repo.nuget : [repo.nuget]
    for (const nuget of nugets) await reconcileNuget(org, repo.name, nuget, dry)
  }
  if (repo.nuget) done.nuget = repo.nuget

  if (repo.pubDev && changed(repo.pubDev, prev.pubDev)) {
    const pubDevs = Array.isArray(repo.pubDev) ? repo.pubDev : [repo.pubDev]
    for (const pubDev of pubDevs) await reconcilePubDev(org, repo.name, pubDev, dry)
  }
  if (repo.pubDev) done.pubDev = repo.pubDev

  if (repo.githubPackages && changed(repo.githubPackages, prev.githubPackages)) {
    await reconcileGithubPackages(org, repo.name, repo.githubPackages, dry)
  }
  if (repo.githubPackages) done.githubPackages = repo.githubPackages

  if (repo.secrets || prev.secrets) {
    const next = await reconcileSecrets(org, repo.name, repo.secrets || [], prev.secrets, dry, null, opts)
    done.secrets = repo.secrets ? next : undefined
  }

  if (repo.environments || prev.envSecrets) {
    const envSecrets = prev.envSecrets || {}
    const newEnvSecrets = {}
    const desiredEnvNames = new Set((repo.environments || []).map((e) => e.name))
    for (const env of repo.environments || []) {
      if (!env.secrets && !envSecrets[env.name]) continue
      newEnvSecrets[env.name] = await reconcileSecrets(org, repo.name, env.secrets || [], envSecrets[env.name], dry, env.name, opts)
      if (!env.secrets) delete newEnvSecrets[env.name]
    }
    // a removed environment took its secrets with it. secrets state knows for
    // an environment it never recorded are deleted one by one
    const wasEnv = new Set((prev.environments || []).map((e) => e.name))
    for (const envName of Object.keys(envSecrets)) {
      if (desiredEnvNames.has(envName) || wasEnv.has(envName)) continue
      await reconcileSecrets(org, repo.name, [], envSecrets[envName], dry, envName, opts)
    }
    done.envSecrets = Object.keys(newEnvSecrets).length ? newEnvSecrets : undefined
  }
}

// The four "Allow squash merging" choices in Settings → General → Pull Requests,
// each a fixed pair of the API's squash_merge_commit_title / _message
const SQUASH_MESSAGES = {
  default: { title: 'COMMIT_OR_PR_TITLE', message: 'COMMIT_MESSAGES' },
  'pr-title': { title: 'PR_TITLE', message: 'BLANK' },
  'pr-title-commits': { title: 'PR_TITLE', message: 'COMMIT_MESSAGES' },
  'pr-title-description': { title: 'PR_TITLE', message: 'PR_BODY' }
}

// Config merging → repo PATCH fields
function repoMergingBody(merging, where) {
  const body = {}
  if (merging.squashOnly !== undefined) {
    body.allow_squash_merge = !!merging.squashOnly
    body.allow_merge_commit = !merging.squashOnly
    body.allow_rebase_merge = !merging.squashOnly
  }
  if (merging.deleteBranchOnMerge !== undefined) {
    body.delete_branch_on_merge = merging.deleteBranchOnMerge
  }
  if (merging.squashMessage !== undefined) {
    const s = Object.hasOwn(SQUASH_MESSAGES, merging.squashMessage)
      ? SQUASH_MESSAGES[merging.squashMessage]
      : null
    if (!s) {
      throw new Error(
        'invalid merging.squashMessage "' +
          merging.squashMessage +
          '" for ' +
          where +
          ' (expected ' +
          Object.keys(SQUASH_MESSAGES).join('|') +
          ')'
      )
    }
    // squashOnly: false disables squash merging, which leaves no squash message to set
    if (merging.squashOnly === false) {
      throw new Error(
        'merging.squashMessage needs squash merging, but merging.squashOnly: false ' +
          'disables it for ' +
          where
      )
    }
    // Like the UI, where the message is a sub-option of "Allow squash merging":
    // setting it allows squash merging and leaves the other merge methods as they are
    body.allow_squash_merge = true
    body.squash_merge_commit_title = s.title
    body.squash_merge_commit_message = s.message
  }
  return body
}

// Repo API fields → config merging, or null when there is nothing to record
function repoMergingConfig(repo) {
  const merging = {}
  if (!repo.allow_merge_commit && !repo.allow_rebase_merge && repo.allow_squash_merge) {
    merging.squashOnly = true
  }
  if (repo.delete_branch_on_merge) merging.deleteBranchOnMerge = true
  // only recorded while squash merging is allowed (applying it allows squash merging),
  // and not for the default
  if (repo.allow_squash_merge) {
    const squashMessage = Object.keys(SQUASH_MESSAGES).find((k) => {
      const s = SQUASH_MESSAGES[k]
      return (
        s.title === repo.squash_merge_commit_title && s.message === repo.squash_merge_commit_message
      )
    })
    if (squashMessage && squashMessage !== 'default') merging.squashMessage = squashMessage
  }
  return Object.keys(merging).length ? merging : null
}

async function reconcileSettings(org, repo, dry, prev = {}) {
  const patch = {}

  if (repo.description !== undefined) patch.description = repo.description
  if (repo.homepage !== undefined) patch.homepage = repo.homepage
  if (repo.internal === true) patch.visibility = 'internal'
  else if (repo.private !== undefined) patch.private = repo.private
  if (repo.defaultBranch) patch.default_branch = repo.defaultBranch
  if (repo.wiki !== undefined) patch.has_wiki = repo.wiki
  if (repo.projects !== undefined) patch.has_projects = repo.projects
  if (repo.issues !== undefined) patch.has_issues = repo.issues
  if (repo.discussions !== undefined) patch.has_discussions = repo.discussions
  if (typeof repo.template === 'boolean') patch.is_template = repo.template
  if (repo.merging) Object.assign(patch, repoMergingBody(repo.merging, org + '/' + repo.name))

  if (repo.security) {
    const sa = {}
    const s = repo.security
    const isPublic = repo.private === false || repo.internal === true || (repo.private === undefined && prev.private === false)
    if (s.advancedSecurity !== undefined && !isPublic) sa.advanced_security = { status: s.advancedSecurity ? 'enabled' : 'disabled' }
    if (s.secretScanning !== undefined) sa.secret_scanning = { status: s.secretScanning ? 'enabled' : 'disabled' }
    if (s.secretScanningPushProtection !== undefined) sa.secret_scanning_push_protection = { status: s.secretScanningPushProtection ? 'enabled' : 'disabled' }
    if (s.secretScanningValidityChecks !== undefined) sa.secret_scanning_validity_checks = { status: s.secretScanningValidityChecks ? 'enabled' : 'disabled' }
    if (s.dependabotSecurityUpdates !== undefined) sa.dependabot_security_updates = { status: s.dependabotSecurityUpdates ? 'enabled' : 'disabled' }
    if (Object.keys(sa).length) patch.security_and_analysis = sa
  }

  if (patch.default_branch && !dry) {
    let branches = []
    try {
      branches = JSON.parse(await gh(['api', `repos/${org}/${repo.name}/branches`]))
    } catch {}
    if (branches.length === 0) {
      print(dry, 'skip-default-branch', `${org}/${repo.name}`, 'repo is empty, ' + patch.default_branch + ' will be created on first commit')
      delete patch.default_branch
    } else if (!branches.some((b) => b.name === patch.default_branch)) {
      print(dry, 'skip-default-branch', `${org}/${repo.name}`, patch.default_branch + ' branch does not exist on this repo')
      delete patch.default_branch
    }
  }

  if (!Object.keys(patch).length) return

  print(dry, 'update', `${org}/${repo.name}`, Object.keys(patch).join(', '))
  if (!dry) {
    try {
      await gh(['api', `repos/${org}/${repo.name}`, '--method', 'PATCH', '--input', '-'], {
        body: patch
      })
    } catch (err) {
      const is422 = /Validation Failed|HTTP 422/i.test(err.message)
      if (!is422) throw err

      const isAdvancedSecurityPublic = /Advanced security is always available for public repos/i.test(err.message)
      const isSecurityEnforced = /enforced security configuration prevented modifying/i.test(err.message)
      const isSecurityIssue = isAdvancedSecurityPublic || isSecurityEnforced
      const isVisibilityIssue = patch.private !== undefined || patch.visibility !== undefined

      const retry = { ...patch }
      const reasons = []

      if (isSecurityIssue && retry.security_and_analysis) {
        delete retry.security_and_analysis
        reasons.push(isSecurityEnforced ? 'security enforced by org policy' : 'advanced security always on for public repos')
      }
      if (isVisibilityIssue) {
        delete retry.private
        delete retry.visibility
        reasons.push('visibility rejected (likely a fork)')
        // On a fork of a public repo we can't set advanced_security either; drop preemptively so the retry doesn't 422 again
        if (retry.security_and_analysis && retry.security_and_analysis.advanced_security) {
          const sa = { ...retry.security_and_analysis }
          delete sa.advanced_security
          if (Object.keys(sa).length) retry.security_and_analysis = sa
          else delete retry.security_and_analysis
          reasons.push('dropped advanced_security (public fork)')
        }
      }

      if (!reasons.length) throw err

      if (!Object.keys(retry).length) {
        print(dry, 'skip-update', `${org}/${repo.name}`, reasons.join('; ') + ' and no other fields')
        return
      }

      print(dry, 'update-retry', `${org}/${repo.name}`, reasons.join('; '))
      await gh(['api', `repos/${org}/${repo.name}`, '--method', 'PATCH', '--input', '-'], {
        body: retry
      })
    }
  }
}

async function reconcileActionsAccess(org, name, level, dry) {
  if (!['none', 'organization', 'enterprise'].includes(level)) {
    throw new Error('invalid actionsAccess "' + level + '" for ' + org + '/' + name + ' (expected none|organization|enterprise)')
  }
  print(dry, 'actions-access', `${org}/${name}`, level)
  if (!dry) {
    await gh(['api', `repos/${org}/${name}/actions/permissions/access`, '--method', 'PUT', '--input', '-'], {
      body: { access_level: level }
    })
  }
}

const FORK_PR_APPROVAL_POLICIES = [
  'all_external_contributors',
  'first_time_contributors',
  'first_time_contributors_new_to_github'
]

async function reconcileForkPrContributorApproval(org, name, policy, dry) {
  if (!FORK_PR_APPROVAL_POLICIES.includes(policy)) {
    throw new Error('invalid forkPrContributorApproval "' + policy + '" for ' + org + '/' + name + ' (expected ' + FORK_PR_APPROVAL_POLICIES.join('|') + ')')
  }
  print(dry, 'fork-pr-approval', `${org}/${name}`, policy)
  if (!dry) {
    await gh(['api', `repos/${org}/${name}/actions/permissions/fork-pr-contributor-approval`, '--method', 'PUT', '--input', '-'], {
      body: { approval_policy: policy }
    })
  }
}

async function reconcileCodeScanning(org, name, enabled, dry) {
  let current = null
  try {
    current = JSON.parse(await gh(['api', `repos/${org}/${name}/code-scanning/default-setup`]))
  } catch {}
  const desired = enabled ? 'configured' : 'not-configured'
  if (current && current.state === desired) return
  print(dry, 'code-scanning', `${org}/${name}`, desired)
  if (dry) return
  try {
    await gh(
      ['api', `repos/${org}/${name}/code-scanning/default-setup`, '--method', 'PATCH', '--input', '-'],
      { body: { state: desired } }
    )
  } catch (err) {
    if (/Advanced Security|not available|HTTP 403|HTTP 422/i.test(err.message)) {
      print(dry, 'skip-code-scanning', `${org}/${name}`, err.message.split('\n')[0].slice(0, 200))
      return
    }
    throw err
  }
}

// GitHub's Pages API shape -> the config shape (`pages` on a repo)
function pagesConfig(site) {
  const pages = { build: site.build_type === 'workflow' ? 'workflow' : 'branch' }
  if (pages.build === 'branch' && site.source) {
    pages.branch = site.source.branch
    if (site.source.path && site.source.path !== '/') pages.path = site.source.path
  }
  if (site.public === false) pages.private = true
  return pages
}

function pagesBody(pages) {
  const body = { build_type: pages.build === 'branch' ? 'legacy' : 'workflow' }
  if (pages.build === 'branch') body.source = { branch: pages.branch, path: pages.path || '/' }
  return body
}

function describePages(pages) {
  const parts = [pages.build === 'branch' ? 'branch ' + pages.branch + ' ' + (pages.path || '/') : 'workflow']
  if (pages.private !== undefined) parts.push(pages.private ? 'private' : 'public')
  return parts.join(', ')
}

async function reconcilePages(org, name, pages, dry, opts) {
  let current = null
  try {
    current = JSON.parse(await gh(['api', `repos/${org}/${name}/pages`]))
  } catch (err) {
    if (!/Not Found|HTTP 404/.test(err.message)) throw err
  }

  if (pages === false) {
    if (!current) return
    print(dry, 'remove-pages', `${org}/${name}`)
    if (!dry) await gh(['api', `repos/${org}/${name}/pages`, '--method', 'DELETE'])
    return
  }

  const build = pages.build || 'workflow'
  if (!['workflow', 'branch'].includes(build)) {
    throw new Error('invalid pages.build "' + build + '" for ' + org + '/' + name + ' (expected workflow|branch)')
  }
  if (build === 'branch' && !pages.branch) throw new Error('pages.build "branch" needs pages.branch for ' + org + '/' + name)
  pages = { ...pages, build }

  // visibility is an Enterprise feature; elsewhere the site is always public
  const visibility = pages.private !== undefined && opts.enterprise ? { public: !pages.private } : {}
  if (pages.private && !opts.enterprise) {
    print(dry, 'skip-pages-private', `${org}/${name}`, 'private Pages requires enterprise')
  }

  const body = pagesBody(pages)
  if (!current) {
    // a new site is public until the PUT below lands; nothing is deployed yet, so nothing is exposed
    print(dry, 'create-pages', `${org}/${name}`, describePages(pages))
    if (!dry) await gh(['api', `repos/${org}/${name}/pages`, '--method', 'POST', '--input', '-'], { body })
    current = { ...body, public: true }
  }

  const same =
    current.build_type === body.build_type &&
    (!body.source || (current.source && current.source.branch === body.source.branch && (current.source.path || '/') === body.source.path)) &&
    (visibility.public === undefined || current.public === visibility.public)
  if (same) return

  print(dry, 'pages', `${org}/${name}`, describePages(pages))
  if (dry) return
  await gh(['api', `repos/${org}/${name}/pages`, '--method', 'PUT', '--input', '-'], { body: { ...body, ...visibility } })
}

async function reconcileOrgSecurity(org, security, dry) {
  const patch = {}
  if (security.advancedSecurity !== undefined) patch.advanced_security_enabled_for_new_repositories = !!security.advancedSecurity
  if (security.secretScanning !== undefined) patch.secret_scanning_enabled_for_new_repositories = !!security.secretScanning
  if (security.secretScanningPushProtection !== undefined) patch.secret_scanning_push_protection_enabled_for_new_repositories = !!security.secretScanningPushProtection
  if (security.dependabotAlerts !== undefined) patch.dependabot_alerts_enabled_for_new_repositories = !!security.dependabotAlerts
  if (security.dependabotSecurityUpdates !== undefined) patch.dependabot_security_updates_enabled_for_new_repositories = !!security.dependabotSecurityUpdates
  if (!Object.keys(patch).length) return
  print(dry, 'org-security', org, Object.keys(patch).join(', '))
  if (!dry) await gh(['api', `orgs/${org}`, '--method', 'PATCH', '--input', '-'], { body: patch })
}

async function reconcileRunnerGroups(org, desired, prev, dry) {
  const existing = await listRunnerGroups(org)
  const byName = new Map(existing.map((g) => [g.name, g]))
  const applied = {}

  for (const name of Object.keys(desired)) {
    const cfg = desired[name]
    const want = normalizeRunnerGroup(cfg)
    const current = byName.get(name)
    const prevCfg = prev[name]

    if (!current) {
      print(dry, 'create-runner-group', org, name)
      if (!dry) {
        const body = await buildRunnerGroupBody(org, name, want)
        const created = JSON.parse(await gh(['api', `orgs/${org}/actions/runner-groups`, '--method', 'POST', '--input', '-'], { body }))
        if (want.visibility === 'selected' && want.repos) {
          await setRunnerGroupRepos(org, created.id, want.repos, dry)
        }
      }
    } else if (changed(want, prevCfg) || !runnerGroupMatches(current, want)) {
      print(dry, 'update-runner-group', org, name)
      if (!dry) {
        const body = await buildRunnerGroupBody(org, name, want)
        await gh(['api', `orgs/${org}/actions/runner-groups/${current.id}`, '--method', 'PATCH', '--input', '-'], { body })
        if (want.visibility === 'selected' && want.repos) {
          await setRunnerGroupRepos(org, current.id, want.repos, dry)
        }
      }
    }

    applied[name] = want
  }

  for (const name of Object.keys(prev)) {
    if (name in desired) continue
    const current = byName.get(name)
    if (!current) continue
    if (current.default) continue
    print(dry, 'remove-runner-group', org, name)
    if (!dry) {
      try {
        await gh(['api', `orgs/${org}/actions/runner-groups/${current.id}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found/.test(err.message)) throw err
      }
    }
  }

  return applied
}

function normalizeRunnerGroup(cfg) {
  const out = { visibility: cfg.visibility || 'all' }
  if (cfg.allowsPublicRepositories !== undefined) out.allowsPublicRepositories = !!cfg.allowsPublicRepositories
  if (cfg.restrictedToWorkflows) out.restrictedToWorkflows = cfg.restrictedToWorkflows
  if (cfg.repos) out.repos = cfg.repos.slice().sort()
  return out
}

async function buildRunnerGroupBody(org, name, cfg) {
  const body = { name, visibility: cfg.visibility }
  if (cfg.allowsPublicRepositories !== undefined) body.allows_public_repositories = cfg.allowsPublicRepositories
  if (cfg.restrictedToWorkflows) {
    body.restricted_to_workflows = true
    body.selected_workflows = cfg.restrictedToWorkflows
  }
  return body
}

function runnerGroupMatches(current, want) {
  if (current.visibility !== want.visibility) return false
  if (want.allowsPublicRepositories !== undefined && current.allows_public_repositories !== want.allowsPublicRepositories) return false
  if (want.restrictedToWorkflows) {
    if (!current.restricted_to_workflows) return false
    if (JSON.stringify((current.selected_workflows || []).sort()) !== JSON.stringify(want.restrictedToWorkflows.slice().sort())) return false
  } else if (current.restricted_to_workflows) {
    return false
  }
  return true
}

async function setRunnerGroupRepos(org, groupId, repoNames, dry) {
  const ids = []
  for (const name of repoNames) {
    const repo = JSON.parse(await gh(['api', `repos/${org}/${name}`]))
    ids.push(repo.id)
  }
  print(dry, 'runner-group-repos', org, repoNames.join(','))
  if (!dry) {
    await gh(['api', `orgs/${org}/actions/runner-groups/${groupId}/repositories`, '--method', 'PUT', '--input', '-'], {
      body: { selected_repository_ids: ids }
    })
  }
}

async function listRunnerGroups(org) {
  const data = JSON.parse(await gh(['api', `orgs/${org}/actions/runner-groups`, '--paginate']))
  return data.runner_groups || []
}

async function reconcileHostedRunners(org, desired, prev, dry) {
  const existing = await listHostedRunners(org)
  const byName = new Map(existing.map((r) => [r.name, r]))
  const applied = {}
  let imageCatalog = null
  let groupCatalog = null

  for (const name of Object.keys(desired)) {
    const cfg = desired[name]
    const want = normalizeHostedRunner(cfg)
    const current = byName.get(name)
    const prevCfg = prev[name]

    if (!current) {
      print(dry, 'create-hosted-runner', org, name + ' (' + want.size + ', ' + want.image + ')')
      if (!dry) {
        if (!imageCatalog) imageCatalog = await listHostedRunnerImages(org)
        if (!groupCatalog) groupCatalog = await listRunnerGroups(org)
        const body = buildHostedRunnerBody(name, want, imageCatalog, groupCatalog)
        await gh(['api', `orgs/${org}/actions/hosted-runners`, '--method', 'POST', '--input', '-'], { body })
      }
    } else if (changed(want, prevCfg) || !hostedRunnerMatches(current, want)) {
      print(dry, 'update-hosted-runner', org, name)
      if (!dry) {
        if (!imageCatalog) imageCatalog = await listHostedRunnerImages(org)
        if (!groupCatalog) groupCatalog = await listRunnerGroups(org)
        const body = buildHostedRunnerBody(name, want, imageCatalog, groupCatalog)
        delete body.name // name not updatable via PATCH
        await gh(['api', `orgs/${org}/actions/hosted-runners/${current.id}`, '--method', 'PATCH', '--input', '-'], { body })
      }
    }

    applied[name] = want
  }

  for (const name of Object.keys(prev)) {
    if (name in desired) continue
    const current = byName.get(name)
    if (!current) continue
    print(dry, 'remove-hosted-runner', org, name)
    if (!dry) {
      try {
        await gh(['api', `orgs/${org}/actions/hosted-runners/${current.id}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found/.test(err.message)) throw err
      }
    }
  }

  return applied
}

function normalizeHostedRunner(cfg) {
  const out = { size: cfg.size, image: cfg.image, runnerGroup: cfg.runnerGroup }
  if (cfg.maximumRunners !== undefined) out.maximumRunners = cfg.maximumRunners
  if (cfg.enableStaticIp !== undefined) out.enableStaticIp = !!cfg.enableStaticIp
  return out
}

function buildHostedRunnerBody(name, want, imageCatalog, groupCatalog) {
  const image = imageCatalog.find((i) => i.id === want.image || i.display_name === want.image)
  if (!image) throw new Error('unknown hosted runner image "' + want.image + '"')
  const group = groupCatalog.find((g) => g.name === want.runnerGroup)
  if (!group) throw new Error('unknown runner group "' + want.runnerGroup + '"')
  const body = {
    name,
    image: { id: image.id, source: image.source },
    size: want.size,
    runner_group_id: group.id
  }
  if (want.maximumRunners !== undefined) body.maximum_runners = want.maximumRunners
  if (want.enableStaticIp !== undefined) body.enable_static_ip = want.enableStaticIp
  return body
}

function hostedRunnerMatches(current, want) {
  if (current.size !== want.size) return false
  if (current.image_details && current.image_details.id !== want.image && current.image_details.display_name !== want.image) return false
  if (want.maximumRunners !== undefined && current.maximum_runners !== want.maximumRunners) return false
  return true
}

async function listHostedRunners(org) {
  try {
    const data = JSON.parse(await gh(['api', `orgs/${org}/actions/hosted-runners`, '--paginate']))
    return data.runners || []
  } catch {
    return []
  }
}

async function listHostedRunnerImages(org) {
  const github = JSON.parse(await gh(['api', `orgs/${org}/actions/hosted-runners/images/github-owned`]))
  const partner = JSON.parse(await gh(['api', `orgs/${org}/actions/hosted-runners/images/partner`]))
  return [...(github.images || []), ...(partner.images || [])]
}

const PACKAGE_TYPES = ['npm', 'container', 'docker', 'maven', 'rubygems', 'nuget']

// on a 404, probe the other package types so we can tell the user which one to
// set (e.g. a docker image lives under "container", not the default "npm")
async function findPackageTypes(org, encoded, skip) {
  const found = []
  for (const t of PACKAGE_TYPES) {
    if (t === skip) continue
    try {
      await gh(['api', `orgs/${org}/packages/${t}/${encoded}`])
      found.push(t)
    } catch {}
  }
  return found
}

async function reconcileGithubPackages(org, repoName, desired, dry) {
  const entries = Array.isArray(desired) ? desired : [desired]
  for (const entry of entries) {
    const type = entry.type || 'npm'
    const name = entry.name || repoName
    if (!entry.visibility) throw new Error('githubPackages entry "' + name + '" missing visibility')
    if (!['public', 'private', 'internal'].includes(entry.visibility)) {
      throw new Error('githubPackages entry "' + name + '" has invalid visibility: ' + entry.visibility)
    }
    const encoded = encodeURIComponent(name)
    let current
    try {
      current = JSON.parse(await gh(['api', `orgs/${org}/packages/${type}/${encoded}`]))
    } catch (err) {
      if (/Not Found|HTTP 404/i.test(err.message)) {
        const others = await findPackageTypes(org, encoded, type)
        if (others.length) {
          throw new Error('package ' + name + ' is published as "' + others.join('", "') + '" on org ' + org + ', not "' + type + '" — set "type": "' + others[0] + '" in the githubPackages entry')
        }
        throw new Error('package ' + name + ' (' + type + ') not published on GitHub Packages for org ' + org + ' — publish it before setting visibility')
      }
      throw err
    }
    if (current.visibility === entry.visibility) continue
    // GitHub has no REST API to change package visibility — it's web-UI only,
    // so print the exact setting to flip instead of a doomed PATCH.
    print(dry, 'package-visibility-manual', `${org}/${name}`, current.visibility + ' -> ' + entry.visibility)
    const hint = '    Set it in the UI: https://github.com/orgs/' + org + '/packages/' + type + '/' + encoded + '/settings (Danger Zone → Change visibility)'
    console.log(hint)
    audit(hint)
  }
}

function normalizeAppsList(apps) {
  return apps.map((a) => {
    const out = { name: a.name }
    if (a.allRepos === true) out.allRepos = true
    else if (Array.isArray(a.repos)) out.repos = a.repos.slice().sort()
    return out
  })
}

async function reconcileApps(org, desired, prev, dry) {
  for (const entry of desired) {
    if (!entry.name) throw new Error('apps entry missing name')
    const hasAll = entry.allRepos === true
    const hasSelected = Array.isArray(entry.repos)
    if (hasAll && hasSelected) throw new Error('app "' + entry.name + '" has both allRepos and repos — pick one')
    if (!hasAll && !hasSelected) throw new Error('app "' + entry.name + '" needs either allRepos: true or repos: [...]')
    if (entry.allRepos === false) throw new Error('app "' + entry.name + '" has allRepos: false — use repos: [...] for selected access')
  }

  const installations = JSON.parse(await gh(['api', `orgs/${org}/installations`, '--paginate']))
  const bySlug = new Map((installations.installations || installations).map((i) => [i.app_slug, i]))

  for (const entry of desired) {
    const slug = slugify(entry.name)
    const install = bySlug.get(slug)
    if (!install) throw new Error('app "' + entry.name + '" (slug "' + slug + '") is not installed on ' + org + ' — install it via the UI first')

    const wantsAll = entry.allRepos === true
    const currentIsAll = install.repository_selection === 'all'

    if (wantsAll !== currentIsAll) {
      throw new Error(
        'app "' + entry.name + '" scope mismatch: config wants ' + (wantsAll ? '"all"' : '"selected"') +
        ' but installation is "' + install.repository_selection + '" — toggle it in the UI first ' +
        '(github.com/organizations/' + org + '/settings/installations/' + install.id + ')'
      )
    }

    if (wantsAll) continue

    // "selected" — state-only reconcile (the list endpoint requires an OAuth user-access-token, not a PAT)
    const prevEntry = (prev || []).find((p) => p.name === entry.name)
    const prevRepos = new Set(prevEntry && Array.isArray(prevEntry.repos) ? prevEntry.repos : [])
    const desiredSet = new Set(entry.repos)

    for (const name of entry.repos) {
      if (prevRepos.has(name)) continue
      print(dry, 'app-add-repo', `${org}/${entry.name}`, name)
      if (!dry) {
        const repo = JSON.parse(await gh(['api', `repos/${org}/${name}`]))
        await gh(['api', `user/installations/${install.id}/repositories/${repo.id}`, '--method', 'PUT'])
      }
    }

    for (const name of prevRepos) {
      if (desiredSet.has(name)) continue
      print(dry, 'app-remove-repo', `${org}/${entry.name}`, name)
      if (!dry) {
        const repo = JSON.parse(await gh(['api', `repos/${org}/${name}`]))
        try {
          await gh(['api', `user/installations/${install.id}/repositories/${repo.id}`, '--method', 'DELETE'])
        } catch (err) {
          if (!/Not Found/.test(err.message)) throw err
        }
      }
    }
  }

  // an app gone from the config loses the repos an apply gave it. all-repos
  // access is a UI toggle, there is nothing to take back from here
  const desiredNames = new Set(desired.map((e) => e.name))
  for (const entry of prev || []) {
    if (desiredNames.has(entry.name)) continue
    if (!Array.isArray(entry.repos)) {
      print(dry, 'skip-app', `${org}/${entry.name}`, 'all-repos access can only be changed in the UI')
      continue
    }
    const install = bySlug.get(slugify(entry.name))
    if (!install) {
      print(dry, 'skip-app', `${org}/${entry.name}`, 'no longer installed')
      continue
    }
    for (const name of entry.repos) {
      print(dry, 'app-remove-repo', `${org}/${entry.name}`, name)
      if (!dry) {
        let repo
        try {
          repo = JSON.parse(await gh(['api', `repos/${org}/${name}`]))
        } catch (err) {
          if (!/Not Found/.test(err.message)) throw err
          continue
        }
        await ghIgnoreNotFound(['api', `user/installations/${install.id}/repositories/${repo.id}`, '--method', 'DELETE'])
      }
    }
  }
}

// an entry is an app slug, or { name } to leave room for more fields. a
// display name works too, like on the root apps list
function normalizeRepoApps(apps, where) {
  if (apps === undefined || apps === null) return []
  if (!Array.isArray(apps)) throw new Error('apps on ' + where + ' must be a list of app slugs')
  const slugs = new Set()
  for (const a of apps) {
    const name = typeof a === 'string' ? a : a && a.name
    if (typeof name !== 'string' || !name) throw new Error('apps on ' + where + ' must be a list of app slugs')
    slugs.add(slugify(name))
  }
  return [...slugs].sort()
}

// one list per org, fetched the first time a repo needs it in this apply
async function orgInstallations(org, opts) {
  if (!opts.installations) opts.installations = new Map()
  if (!opts.installations.has(org)) {
    const pages = JSON.parse(await gh(['api', `orgs/${org}/installations`, '--paginate', '--slurp']))
    opts.installations.set(org, new Map(pages.flatMap((p) => p.installations).map((i) => [i.app_slug, i])))
  }
  return opts.installations.get(org)
}

// the apps side of a repo entry: put this repo on, or take it off, the
// selected-repos list of an org installation. state-only like the root apps
// list, so an app someone gave the repo in the UI is never taken away
async function reconcileRepoApps(org, name, desired, prev, dry, opts) {
  const target = `${org}/${name}`
  const want = normalizeRepoApps(desired, target)
  const had = normalizeRepoApps(prev, target)
  const added = want.filter((slug) => !had.includes(slug))
  const removed = had.filter((slug) => !want.includes(slug))
  if (!added.length && !removed.length) return

  const installs = await orgInstallations(org, opts)
  for (const slug of added) {
    if (!installs.has(slug)) throw new Error('app "' + slug + '" on ' + target + ' is not installed on ' + org + ' — install it via the UI first')
  }

  let repoId = null
  const id = async () => repoId || (repoId = JSON.parse(await gh(['api', `repos/${org}/${name}`])).id)

  for (const slug of added) {
    const install = installs.get(slug)
    // nothing to add, and the declaration holds if the scope is narrowed later
    if (install.repository_selection === 'all') {
      print(dry, 'skip-app', target, slug + ' already has all-repos access')
      continue
    }
    print(dry, 'add-app', target, slug)
    if (dry) continue
    try {
      await gh(['api', `user/installations/${install.id}/repositories/${await id()}`, '--method', 'PUT'])
    } catch (err) {
      throw appAccessError(err, slug, target)
    }
  }

  for (const slug of removed) {
    const install = installs.get(slug)
    if (!install) {
      print(dry, 'skip-app', target, slug + ' is no longer installed')
      continue
    }
    if (install.repository_selection === 'all') {
      print(dry, 'skip-app', target, slug + ' has all-repos access, that can only be changed in the UI')
      continue
    }
    print(dry, 'remove-app', target, slug)
    if (dry) continue
    try {
      await gh(['api', `user/installations/${install.id}/repositories/${await id()}`, '--method', 'DELETE'])
    } catch (err) {
      if (/Not Found/.test(err.message)) continue
      throw appAccessError(err, slug, target)
    }
  }
}

// the default gh token cannot touch another app's installation, and github
// answers that with a bare 403 or 404
function appAccessError(err, slug, target) {
  if (!/Not Found|Forbidden|403|not accessible/i.test(err.message)) return err
  return new Error(
    'could not change access of app "' + slug + '" to ' + target + ': ' + err.message.trim() +
    '\nthis needs a classic personal access token from the org owner who installed the app, passed as GH_TOKEN. see "GitHub Apps installation scope" in the README'
  )
}

async function pruneOfflineRunners(org, dry) {
  const data = JSON.parse(await gh(['api', `orgs/${org}/actions/runners`, '--paginate']))
  const runners = data.runners || []
  for (const r of runners) {
    if (r.status === 'online') continue
    print(dry, 'remove-offline-runner', org, r.name + ' (' + r.status + ')')
    if (!dry) {
      try {
        await gh(['api', `orgs/${org}/actions/runners/${r.id}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found/.test(err.message)) throw err
      }
    }
  }
}

async function reconcileTopics(org, name, topics, dry) {
  print(dry, 'topics', `${org}/${name}`, topics.join(', '))
  if (!dry)
    await gh(['api', `repos/${org}/${name}/topics`, '--method', 'PUT', '--input', '-'], {
      body: { names: topics }
    })
}

async function reconcileTeams(org, name, desired, prev, dry) {
  const prevMap = new Map((prev || []).map((t) => [slugify(t.name), PERMISSIONS[t.permission] || t.permission]))
  const desiredMap = new Map(
    desired.map((t) => [slugify(t.name), PERMISSIONS[t.permission] || t.permission])
  )

  const appliedSlugs = new Set()

  for (const [slug, perm] of desiredMap) {
    if (prevMap.get(slug) === perm) {
      appliedSlugs.add(slug)
      continue
    }
    print(dry, 'team', `${org}/${name}`, `${slug} -> ${perm}`)
    if (!dry) {
      try {
        await gh([
          'api',
          `orgs/${org}/teams/${slug}/repos/${org}/${name}`,
          '--method',
          'PUT',
          '-f',
          `permission=${perm}`
        ])
        appliedSlugs.add(slug)
      } catch (err) {
        if (/Validation Failed|HTTP 422/i.test(err.message)) {
          print(dry, 'warn-team', `${org}/${name}`, `${slug} -> ${perm} rejected (unknown permission / custom role?)`)
        } else {
          throw err
        }
      }
    } else {
      appliedSlugs.add(slug)
    }
  }

  for (const [slug] of prevMap) {
    if (desiredMap.has(slug)) continue
    print(dry, 'remove-team', `${org}/${name}`, slug)
    if (!dry) {
      try {
        await gh(['api', `orgs/${org}/teams/${slug}/repos/${org}/${name}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found/.test(err.message)) throw err
      }
    }
  }

  return desired.filter((t) => appliedSlugs.has(slugify(t.name)))
}

async function reconcileCollaborators(org, name, desired, prev, dry) {
  const prevMap = new Map((prev || []).map((c) => [c.username, PERMISSIONS[c.permission] || c.permission]))
  const desiredMap = new Map(
    desired.map((c) => [c.username, PERMISSIONS[c.permission] || c.permission])
  )

  const appliedUsernames = new Set()

  for (const [username, perm] of desiredMap) {
    if (prevMap.get(username) === perm) {
      appliedUsernames.add(username)
      continue
    }
    print(dry, 'collaborator', `${org}/${name}`, `${username} -> ${perm}`)
    if (!dry) {
      try {
        await gh(
          [
            'api',
            `repos/${org}/${name}/collaborators/${username}`,
            '--method',
            'PUT',
            '--input',
            '-'
          ],
          { body: { permission: perm } }
        )
        appliedUsernames.add(username)
      } catch (err) {
        if (/Repository has been locked|HTTP 403/i.test(err.message)) {
          print(dry, 'warn-collaborator', `${org}/${name}`, `${username} -> ${perm} rejected (repo locked or forbidden)`)
        } else {
          throw err
        }
      }
    } else {
      appliedUsernames.add(username)
    }
  }

  for (const [username] of prevMap) {
    if (desiredMap.has(username)) continue
    print(dry, 'remove-collaborator', `${org}/${name}`, username)
    if (!dry) {
      try {
        await gh(['api', `repos/${org}/${name}/collaborators/${username}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found/.test(err.message)) throw err
      }
    }
  }

  return desired.filter((c) => appliedUsernames.has(c.username))
}

async function getCollaborators(org, name) {
  try {
    return JSON.parse(
      await gh(['api', `repos/${org}/${name}/collaborators?affiliation=direct`, '--paginate'])
    )
  } catch {
    return []
  }
}

// a deploy key is create/list/delete only on github, its title, key and
// read-only flag are fixed once made, so a changed one is deleted and made
// again. the title is the identity, like username on collaborators
async function reconcileDeployKeys(org, name, desired, prev, dry) {
  const keys = Array.isArray(desired) ? desired : desired ? [desired] : []
  const prevs = Array.isArray(prev) ? prev : prev ? [prev] : []

  for (const k of keys) {
    if (!k.title) throw new Error('deployKeys[].title is required for ' + org + '/' + name)
    if (!k.key) throw new Error('deployKeys[].key is required for ' + org + '/' + name + ' (' + k.title + ')')
  }

  const desiredMap = new Map(keys.map((k) => [k.title, k]))
  const prevMap = new Map(prevs.map((k) => [k.title, k]))

  // dry runs diff config against state only, like crates
  const live = dry ? [] : await getDeployKeys(org, name)
  const liveMap = new Map(live.map((k) => [k.title, k]))

  const applied = []

  for (const [title, k] of desiredMap) {
    const was = prevMap.get(title)
    const current = liveMap.get(title)
    const readOnly = k.readOnly !== false
    const mode = readOnly ? 'read-only' : 'read-write'

    if (dry) {
      if (!was) print(dry, 'deploy-key', `${org}/${name}`, `${title} ${mode}`)
      else if (!sameDeployKey(k, was)) print(dry, 'deploy-key', `${org}/${name}`, `${title} ${mode}, replaced`)
      applied.push(k)
      continue
    }

    if (current && sameDeployKey(k, current)) {
      applied.push(k)
      continue
    }

    if (current) {
      print(dry, 'deploy-key', `${org}/${name}`, `${title} ${mode}, replaced`)
      await gh(['api', `repos/${org}/${name}/keys/${current.id}`, '--method', 'DELETE'])
    } else {
      print(dry, 'deploy-key', `${org}/${name}`, `${title} ${mode}`)
    }

    try {
      await gh(['api', `repos/${org}/${name}/keys`, '--method', 'POST', '--input', '-'], {
        body: { title, key: k.key.trim(), read_only: readOnly }
      })
    } catch (err) {
      if (/key is already in use/i.test(err.message)) {
        throw new Error('deploy key "' + title + '" for ' + org + '/' + name + ' is already attached to another repo, github allows a key on one repo only')
      }
      throw err
    }
    applied.push(k)
  }

  // keys octoops made and the config no longer declares go, keys it never
  // recorded are left alone, like direct collaborators vs implicit access
  for (const [title] of prevMap) {
    if (desiredMap.has(title)) continue
    print(dry, 'remove-deploy-key', `${org}/${name}`, title)
    if (dry) continue
    const current = liveMap.get(title)
    if (!current) continue
    try {
      await gh(['api', `repos/${org}/${name}/keys/${current.id}`, '--method', 'DELETE'])
    } catch (err) {
      if (!/Not Found/.test(err.message)) throw err
    }
  }

  if (desired === undefined) return undefined
  return Array.isArray(desired) ? applied : applied[0]
}

// github keeps the type and base64 of a key and drops the comment, so only
// those two are compared or every apply would see drift
function sameDeployKey(a, b) {
  const aReadOnly = a.readOnly !== false
  const bReadOnly = b.read_only !== undefined ? b.read_only : b.readOnly !== false
  return aReadOnly === bReadOnly && keyMaterial(a.key) === keyMaterial(b.key)
}

function keyMaterial(key) {
  return (key || '').trim().split(/\s+/).slice(0, 2).join(' ')
}

async function getDeployKeys(org, name) {
  try {
    return JSON.parse(await gh(['api', `repos/${org}/${name}/keys`, '--paginate']))
  } catch {
    return []
  }
}

async function reconcileOrgMembers(org, desired, prev, role, allDesired, dry) {
  const prevSet = new Set(prev || [])
  const desiredSet = new Set(desired)

  for (const username of desiredSet) {
    if (prevSet.has(username)) continue
    print(dry, 'org-' + role, org, username)
    if (!dry)
      await gh([
        'api',
        `orgs/${org}/memberships/${username}`,
        '--method',
        'PUT',
        '-f',
        `role=${role}`
      ])
  }

  for (const username of prevSet) {
    if (desiredSet.has(username)) continue
    if (allDesired.has(username)) continue // moving between admin/member, not removing
    print(dry, 'remove-org-member', org, username)
    if (!dry) {
      try {
        await gh(['api', `orgs/${org}/memberships/${username}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found|Cannot find/.test(err.message)) throw err
      }
    }
  }
}

async function reconcileOrgTeam(org, team, prevTeam, dry) {
  const slug = slugify(team.name)
  const existing = await getOrgTeam(org, slug)

  if (!existing) {
    print(dry, 'create-team', org, team.name)
    if (!dry) {
      const body = { name: team.name, privacy: team.privacy || 'closed' }
      if (team.description) body.description = team.description
      if (team.parent) {
        const parent = await getOrgTeam(org, slugify(team.parent))
        if (parent) body.parent_team_id = parent.id
      }
      await gh(['api', `orgs/${org}/teams`, '--method', 'POST', '--input', '-'], { body })
      // the new team slug can 404 on immediately-following calls, give it a moment
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  } else {
    const patch = {}
    if (team.description !== undefined && team.description !== existing.description) {
      patch.description = team.description
    }
    if (team.privacy && team.privacy !== existing.privacy) {
      patch.privacy = team.privacy
    }
    if (team.parent) {
      const parent = await getOrgTeam(org, slugify(team.parent))
      if (parent && (!existing.parent || existing.parent.id !== parent.id)) {
        patch.parent_team_id = parent.id
      }
    }
    if (Object.keys(patch).length) {
      print(dry, 'update-team', org, team.name)
      if (!dry)
        await gh(['api', `orgs/${org}/teams/${slug}`, '--method', 'PATCH', '--input', '-'], {
          body: patch
        })
    }
  }

  if (!team.members || !changed(team.members, prevTeam && prevTeam.members)) return

  const prevMap = new Map((prevTeam && prevTeam.members || []).map((m) => [m.username, m.role || 'member']))
  const desiredMap = new Map(team.members.map((m) => [m.username, m.role || 'member']))

  for (const [username, role] of desiredMap) {
    if (prevMap.get(username) === role) continue
    print(dry, 'team-member', `${org}/${slug}`, `${username} -> ${role}`)
    if (!dry)
      await gh([
        'api',
        `orgs/${org}/teams/${slug}/memberships/${username}`,
        '--method',
        'PUT',
        '-f',
        `role=${role}`
      ])
  }

  for (const [username] of prevMap) {
    if (desiredMap.has(username)) continue
    print(dry, 'remove-team-member', `${org}/${slug}`, username)
    if (!dry) {
      try {
        await gh(['api', `orgs/${org}/teams/${slug}/memberships/${username}`, '--method', 'DELETE'])
      } catch (err) {
        if (!/Not Found|Cannot find/.test(err.message)) throw err
      }
    }
  }
}

async function getOrgTeams(org) {
  try {
    return JSON.parse(await gh(['api', `orgs/${org}/teams`, '--paginate']))
  } catch {
    return []
  }
}

async function getOrgTeamOrThrow(org, slug) {
  return JSON.parse(await gh(['api', `orgs/${org}/teams/${slug}`]))
}

async function getOrgTeam(org, slug) {
  try {
    return await getOrgTeamOrThrow(org, slug)
  } catch {
    return null
  }
}

async function getOrgTeamMembers(org, slug) {
  try {
    return await getDirectTeamMembers(org, slug)
  } catch {
    return []
  }
}

async function getDirectTeamMembers(org, slug) {
  const query = 'query($org: String!, $slug: String!, $cursor: String) { organization(login: $org) { team(slug: $slug) { members(membership: IMMEDIATE, first: 100, after: $cursor) { edges { role node { login } } pageInfo { hasNextPage endCursor } } } } }'
  const result = []
  let cursor = null
  while (true) {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-F', `org=${org}`, '-F', `slug=${slug}`]
    if (cursor) args.push('-F', `cursor=${cursor}`)
    const out = await gh(args)
    const data = JSON.parse(out)
    const team = data && data.data && data.data.organization && data.data.organization.team
    if (!team) return result
    for (const edge of team.members.edges) {
      result.push({ login: edge.node.login, role: (edge.role || 'member').toLowerCase() })
    }
    if (!team.members.pageInfo.hasNextPage) break
    cursor = team.members.pageInfo.endCursor
  }
  return result
}

async function reconcileBranchProtection(org, name, rule, dry) {
  const { branch = 'main', enforceAdmins = false, requiredReviews } = rule

  const body = {
    required_status_checks: null,
    enforce_admins: enforceAdmins,
    required_pull_request_reviews: requiredReviews
      ? {
          required_approving_review_count: requiredReviews.approvals ?? 1,
          dismiss_stale_reviews: requiredReviews.dismissStale || false,
          require_code_owner_reviews: requiredReviews.codeOwners || false
        }
      : null,
    restrictions: null
  }

  print(dry, 'branch-protection', `${org}/${name}`, branch)
  if (!dry)
    await gh(
      [
        'api',
        `repos/${org}/${name}/branches/${branch}/protection`,
        '--method',
        'PUT',
        '--input',
        '-'
      ],
      { body }
    )
}

// deploymentBranches on an environment. Omitted means any branch may deploy,
// "protected" limits it to protected branches, a list limits it to the given
// branch name patterns (a string or { branch }) and { tag } patterns.
function deploymentPolicy(value) {
  if (value === undefined || value === null) return { policy: null, patterns: null }
  if (value === 'protected') return { policy: { protected_branches: true, custom_branch_policies: false }, patterns: null }
  if (!Array.isArray(value)) throw new Error('deploymentBranches must be "protected" or a list of patterns')
  const patterns = value.map((p) => {
    if (typeof p === 'string') return { name: p, type: 'branch' }
    if (p && typeof p.branch === 'string') return { name: p.branch, type: 'branch' }
    if (p && typeof p.tag === 'string') return { name: p.tag, type: 'tag' }
    throw new Error('deploymentBranches entries must be a string, { "branch": "..." } or { "tag": "..." }')
  })
  return { policy: { protected_branches: false, custom_branch_policies: true }, patterns }
}

function patternKey(p) {
  return (p.type || 'branch') + ':' + p.name
}

async function reconcileEnvironment(org, repoName, env, dry) {
  const current = await getEnvironment(org, repoName, env.name)

  const desiredReviewerSlugs = (env.reviewers || []).map((r) => slugify(r.team))
  const desiredPreventSelfReview = env.preventSelfReview === true
  const { policy, patterns } = deploymentPolicy(env.deploymentBranches)
  const desiredKeys = patterns ? patterns.map(patternKey).sort() : null
  let currentPatterns = null

  if (current) {
    const currentSlugs = (current.protection_rules || [])
      .flatMap((r) => r.reviewers || [])
      .filter((r) => r.type === 'Team' && r.reviewer)
      .map((r) => r.reviewer.slug)
      .sort()

    const currentPreventSelfReview = current.prevent_self_review === true
    const currentPolicy = current.deployment_branch_policy
      ? {
          protected_branches: current.deployment_branch_policy.protected_branches === true,
          custom_branch_policies: current.deployment_branch_policy.custom_branch_policies === true
        }
      : null

    if (patterns && currentPolicy && currentPolicy.custom_branch_policies) {
      currentPatterns = await getDeploymentBranchPolicies(org, repoName, env.name)
    }
    const currentKeys = currentPatterns ? currentPatterns.map(patternKey).sort() : null

    if (
      JSON.stringify(currentSlugs) === JSON.stringify([...desiredReviewerSlugs].sort()) &&
      currentPreventSelfReview === desiredPreventSelfReview &&
      !changed(currentPolicy, policy) &&
      !changed(currentKeys, desiredKeys)
    ) return
  }

  const branches = patterns
    ? patterns.map((p) => (p.type === 'tag' ? 'tag:' + p.name : p.name)).join(',')
    : policy ? 'protected' : 'all'

  print(
    dry,
    'environment',
    `${org}/${repoName}`,
    `${env.name} reviewers=${desiredReviewerSlugs.join(',')} preventSelfReview=${desiredPreventSelfReview} branches=${branches}`
  )
  if (dry) return

  const reviewers = []
  for (const slug of desiredReviewerSlugs) {
    const team = JSON.parse(await gh(['api', `orgs/${org}/teams/${slug}`]))
    reviewers.push({ type: 'Team', id: team.id })
  }

  await gh(
    ['api', `repos/${org}/${repoName}/environments/${env.name}`, '--method', 'PUT', '--input', '-'],
    {
      body: { reviewers, prevent_self_review: desiredPreventSelfReview, deployment_branch_policy: policy }
    }
  )

  if (!patterns) return

  // custom policies can only be listed and created once the PUT above enabled them
  const existing = currentPatterns || (await getDeploymentBranchPolicies(org, repoName, env.name))
  const have = new Set(existing.map(patternKey))
  const want = new Set(desiredKeys)
  const base = `repos/${org}/${repoName}/environments/${env.name}/deployment-branch-policies`

  for (const p of existing) {
    if (!want.has(patternKey(p))) await gh(['api', `${base}/${p.id}`, '--method', 'DELETE'])
  }
  for (const p of patterns) {
    if (!have.has(patternKey(p))) await gh(['api', base, '--method', 'POST', '--input', '-'], { body: { name: p.name, type: p.type } })
  }
}

async function reconcileRulesets(org, repoName, desired, prev, dry) {
  const desiredNames = new Set(desired.map((r) => r.name))
  const prevNames = (prev || []).filter((r) => !desiredNames.has(r.name))
  const appliedNames = new Set()

  if (prevNames.length) {
    const current = await getRulesets(org, repoName)
    const currentByName = new Map(current.map((r) => [r.name, r]))
    for (const removed of prevNames) {
      const existing = currentByName.get(removed.name)
      if (!existing) continue
      print(dry, 'remove-ruleset', `${org}/${repoName}`, removed.name)
      if (!dry) {
        try {
          await gh(['api', `repos/${org}/${repoName}/rulesets/${existing.id}`, '--method', 'DELETE'])
        } catch (err) {
          if (rulesetUnavailable(err)) {
            print(dry, 'skip-ruleset', `${org}/${repoName}`, removed.name + ' (' + rulesetSkipReason(err) + ')')
            continue
          }
          throw err
        }
      }
    }
  }

  for (const ruleset of desired) {
    const body = await buildRulesetBody(org, ruleset)
    const prevRuleset = (prev || []).find((r) => r.name === ruleset.name)
    if (prevRuleset && !changed(ruleset, prevRuleset)) {
      appliedNames.add(ruleset.name)
      continue
    }

    const current = await getRulesets(org, repoName)
    const existing = current.find((r) => r.name === ruleset.name)

    try {
      if (existing) {
        const full = JSON.parse(await gh(['api', `repos/${org}/${repoName}/rulesets/${existing.id}`]))
        if (rulesetMatches(full, body)) {
          appliedNames.add(ruleset.name)
          continue
        }
        print(dry, 'update-ruleset', `${org}/${repoName}`, ruleset.name)
        if (!dry)
          await gh(
            [
              'api',
              `repos/${org}/${repoName}/rulesets/${existing.id}`,
              '--method',
              'PUT',
              '--input',
              '-'
            ],
            { body }
          )
      } else {
        print(dry, 'create-ruleset', `${org}/${repoName}`, ruleset.name)
        if (!dry)
          await gh(['api', `repos/${org}/${repoName}/rulesets`, '--method', 'POST', '--input', '-'], {
            body
          })
      }
      appliedNames.add(ruleset.name)
    } catch (err) {
      if (rulesetUnavailable(err)) {
        print(dry, 'skip-ruleset', `${org}/${repoName}`, ruleset.name + ' (' + rulesetSkipReason(err) + ')')
        continue
      }
      throw err
    }
  }

  return desired.filter((r) => appliedNames.has(r.name))
}

function rulesetUnavailable(err) {
  const msg = err.message || ''
  if (/Upgrade to GitHub|make this repository public/i.test(msg)) return true
  if (/Validation Failed|HTTP 422/i.test(msg)) return true
  return false
}

function rulesetSkipReason(err) {
  const msg = err.message || ''
  if (/Upgrade to GitHub|make this repository public/i.test(msg)) return 'plan upgrade required'
  if (/Validation Failed|HTTP 422/i.test(msg)) {
    const detail = msg.replace(/^.*?Validation Failed[:\-\s]*/i, '').replace(/\s+/g, ' ').trim()
    return detail ? '422: ' + detail.slice(0, 200) : '422 validation failed'
  }
  return 'unsupported'
}

async function buildRulesetBody(org, ruleset) {
  const rules = []

  if (ruleset.preventCreation) {
    rules.push({ type: 'creation' })
  }

  if (ruleset.preventUpdate) {
    rules.push({ type: 'update' })
  }

  if (ruleset.preventDeletion) {
    rules.push({ type: 'deletion' })
  }

  if (ruleset.preventForcePush) {
    rules.push({ type: 'non_fast_forward' })
  }

  if (ruleset.requireLinearHistory) {
    rules.push({ type: 'required_linear_history' })
  }

  if (ruleset.requireSignedCommits) {
    rules.push({ type: 'required_signatures' })
  }

  if (ruleset.requirePR) {
    const pr = ruleset.requirePR
    const parameters = {
      required_approving_review_count: pr.approvals ?? 1,
      dismiss_stale_reviews_on_push: pr.dismissStale || false,
      require_code_owner_review: pr.codeOwners || false,
      require_last_push_approval: pr.lastPushApproval || false,
      required_review_thread_resolution: pr.resolveThreads || false
    }
    if (pr.requiredReviewers && pr.requiredReviewers.length) {
      const required_reviewers = []
      for (const r of pr.requiredReviewers) {
        const team = JSON.parse(await gh(['api', `orgs/${org}/teams/${slugify(r.team)}`]))
        required_reviewers.push({
          file_patterns: r.filePatterns,
          minimum_approvals: r.minApprovals !== undefined ? r.minApprovals : 1,
          reviewer: { id: team.id, type: 'Team' }
        })
      }
      parameters.required_reviewers = required_reviewers
    }
    rules.push({ type: 'pull_request', parameters })
  }

  if (ruleset.requiredStatusChecks) {
    rules.push({
      type: 'required_status_checks',
      parameters: {
        do_not_enforce_on_create: ruleset.requiredStatusChecks.doNotEnforceOnCreate || false,
        strict_required_status_checks_policy: ruleset.requiredStatusChecks.strict || false,
        required_status_checks: ruleset.requiredStatusChecks.checks.map((c) => {
          if (typeof c === 'string') return { context: c }
          return { context: c.context, integration_id: c.integrationId }
        })
      }
    })
  }

  if (ruleset.filePathRestrictions) {
    rules.push({
      type: 'file_path_restriction',
      parameters: {
        restricted_file_paths: ruleset.filePathRestrictions
      }
    })
  }

  if (ruleset.requiredWorkflows) {
    rules.push({
      type: 'workflows',
      parameters: {
        do_not_enforce_on_create: ruleset.doNotEnforceWorkflowsOnCreate || false,
        workflows: ruleset.requiredWorkflows.map((w) => ({
          path: w.path,
          repository_id: w.repositoryId,
          ref: w.ref || 'main'
        }))
      }
    })
  }

  if (ruleset.mergeQueue) {
    const mq = ruleset.mergeQueue === true ? {} : ruleset.mergeQueue
    const mergeMethod = mq.mergeMethod || 'MERGE'
    const groupingStrategy = mq.groupingStrategy || 'ALLGREEN'

    if (!MERGE_QUEUE_METHODS.has(mergeMethod)) {
      throw new Error(
        'ruleset "' + ruleset.name + '": mergeQueue.mergeMethod must be one of ' +
          [...MERGE_QUEUE_METHODS].join(', ') + ' (got "' + mergeMethod + '")'
      )
    }
    if (!MERGE_QUEUE_GROUPINGS.has(groupingStrategy)) {
      throw new Error(
        'ruleset "' + ruleset.name + '": mergeQueue.groupingStrategy must be one of ' +
          [...MERGE_QUEUE_GROUPINGS].join(', ') + ' (got "' + groupingStrategy + '")'
      )
    }
    if ((ruleset.target || 'branch') !== 'branch') {
      throw new Error('ruleset "' + ruleset.name + '": mergeQueue is only valid on branch rulesets')
    }

    // Every parameter is required by the API, so unset ones get GitHub's own
    // defaults rather than being omitted.
    rules.push({
      type: 'merge_queue',
      parameters: {
        merge_method: mergeMethod,
        grouping_strategy: groupingStrategy,
        check_response_timeout_minutes: mq.checkResponseTimeout || 60,
        max_entries_to_build: mq.maxEntriesToBuild || 5,
        max_entries_to_merge: mq.maxEntriesToMerge || 5,
        min_entries_to_merge: mq.minEntriesToMerge || 1,
        min_entries_to_merge_wait_minutes: mq.minEntriesToMergeWait || 5
      }
    })
  }

  const body = {
    name: ruleset.name,
    target: ruleset.target || 'branch',
    enforcement: ruleset.enforcement || 'active',
    conditions: {
      ref_name: {
        include: ruleset.include || ['~DEFAULT_BRANCH'],
        exclude: ruleset.exclude || []
      }
    },
    rules
  }

  if (ruleset.bypassActors) {
    body.bypass_actors = []
    for (const a of ruleset.bypassActors) {
      let id = a.id || null
      let type = a.type || (a.team ? 'Team' : a.username ? 'User' : a.app ? 'Integration' : null)
      if (a.team) {
        const team = JSON.parse(await gh(['api', `orgs/${org}/teams/${slugify(a.team)}`]))
        id = team.id
      }
      if (a.username) {
        const user = JSON.parse(await gh(['api', `users/${a.username}`]))
        id = user.id
      }
      if (a.app) {
        const app = JSON.parse(await gh(['api', `apps/${a.app}`]))
        id = app.id
        type = 'Integration'
      }
      body.bypass_actors.push({
        actor_id: id,
        actor_type: type,
        bypass_mode: a.mode || 'always'
      })
    }
  }

  return body
}

function rulesetMatches(current, desired) {
  if (current.name !== desired.name) return false
  if (current.target !== desired.target) return false
  if (current.enforcement !== desired.enforcement) return false
  if (JSON.stringify(current.conditions) !== JSON.stringify(desired.conditions)) return false

  // compare rules by type — ignore extra fields github adds (id, created_at, etc.)
  const currentRules = (current.rules || []).map((r) => r.type).sort()
  const desiredRules = (desired.rules || []).map((r) => r.type).sort()
  if (JSON.stringify(currentRules) !== JSON.stringify(desiredRules)) return false

  for (const dr of desired.rules || []) {
    const cr = (current.rules || []).find((r) => r.type === dr.type)
    if (!cr) return false
    if (dr.parameters) {
      for (const k of Object.keys(dr.parameters)) {
        if (JSON.stringify(dr.parameters[k]) !== JSON.stringify((cr.parameters || {})[k])) return false
      }
    }
  }

  // compare bypass actors by actor_id + actor_type + bypass_mode
  const normBypass = (actors) =>
    (actors || []).map((a) => a.actor_id + ':' + a.actor_type + ':' + a.bypass_mode).sort()
  if (
    JSON.stringify(normBypass(current.bypass_actors)) !==
    JSON.stringify(normBypass(desired.bypass_actors))
  )
    return false

  return true
}

async function getRulesets(org, name) {
  try {
    return JSON.parse(await gh(['api', `repos/${org}/${name}/rulesets`]))
  } catch {
    return []
  }
}

async function getEnvironment(org, name, env) {
  try {
    return JSON.parse(await gh(['api', `repos/${org}/${name}/environments/${env}`]))
  } catch {
    return null
  }
}

async function getDeploymentBranchPolicies(org, name, env) {
  const res = JSON.parse(await gh(['api', `repos/${org}/${name}/environments/${env}/deployment-branch-policies?per_page=100`]))
  return res.branch_policies || []
}

async function ensureNpmPackage(pkg, dry, access) {
  // a private package answers nobody but its readers, without a login it
  // looks missing and the placeholder below would be published over it
  const restricted = access === 'private'
  const blind = restricted && dry && !(await npmUser())
  if (restricted && !dry) await ensureNpmLogin()

  const res = await npm(['view', pkg, 'name'], { allowFailure: true })
  if (res.code === 0 && res.stdout && res.stdout.trim() === pkg) return

  print(dry, 'npm-publish', pkg, 'placeholder 0.0.0' + (restricted ? ', restricted' : '') + (blind ? ', unless it exists (not logged in to npm, cannot tell)' : ''))
  if (dry) return

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octoops-'))
  try {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ name: pkg, version: '0.0.0' })
    )
    await run('npm', ['publish', '--access', restricted ? 'restricted' : 'public'], { cwd: tmp, interactive: true })
  } finally {
    fs.rmSync(tmp, { recursive: true })
  }
}

async function reconcileNpmBlock(org, repo, prev, dry, done) {
  if (!repo.npm && !prev.npm) return
  const trust = { ...(prev.npmTrust || {}) }
  if (changed(repo.npm, prev.npm)) {
    const npms = Array.isArray(repo.npm) ? repo.npm : repo.npm ? [repo.npm] : []
    const prevs = Array.isArray(prev.npm) ? prev.npm : prev.npm ? [prev.npm] : []
    // each package is its own unit of change: editing one entry of the list
    // must not drag every other package through npm auth, maintainers and
    // trust again
    for (const npm of npms) {
      const pkg = npmPackageName(npm, repo.name)
      const was = prevs.find((p) => npmPackageName(p, repo.name) === pkg)
      if (was && !changed(npm, was)) continue
      await reconcileNpm(org, repo.name, npm, was, dry, trust)
    }
    // a package gone from the config keeps nothing an apply set up for it.
    // maintainers and deprecation stay, a package needs an owner and the
    // deprecation was meant for its users, but publishers are revoked.
    // access and team grants stay as well, it still needs its readers
    const desired = new Set(npms.map((n) => npmPackageName(n, repo.name)))
    for (const was of prevs) {
      const pkg = npmPackageName(was, repo.name)
      if (desired.has(pkg) || trust[pkg] === undefined) continue
      await dropTrustedPublishers(pkg, `${org}/${repo.name}`, trust, dry)
    }
  }
  // record only after the work succeeded — if reconcileNpm threw (e.g. npm
  // publish failed because not logged in) we leave state unchanged so the
  // next apply retries instead of assuming it's done
  done.npm = repo.npm
  if (!dry && changed(trust, prev.npmTrust || {})) done.npmTrust = trust
}

function npmPackageName(npm, repoName) {
  return npm.package || npm.name || (npm.scope ? (npm.scope.startsWith('@') ? npm.scope : '@' + npm.scope) + '/' + repoName : repoName)
}

function desiredTrustedPublishers(org, repoName, tp, registry = 'npm') {
  const repository = `${org}/${repoName}`
  const seen = new Set()
  const desired = []

  for (const e of Array.isArray(tp) ? tp : [tp]) {
    if (!e.workflow) {
      throw new Error(registry + '.trustedPublishing.workflow is required for ' + repository)
    }
    const entry = { repository, file: e.workflow, environment: e.environment || null }
    // declaring the same triple twice would make the second trust call fail
    if (seen.has(trustKey(entry))) continue
    seen.add(trustKey(entry))
    desired.push(entry)
  }

  return desired
}

// access and team grants are each diffed against state on their own.
// the rest of the block is one unit, as it always was: a change to any of it
// reconciles publishers, maintainers and deprecation together
async function reconcileNpm(org, repoName, npm, was, dry, trust) {
  const pkg = npmPackageName(npm, repoName)
  let ensured = false
  const ensure = async () => {
    if (ensured) return
    ensured = true
    await ensureNpmPackage(pkg, dry, npm.access)
  }

  // access first: a placeholder published for a private package is readable
  // by the whole org until its grants are set, so nothing goes in between
  await reconcileNpmAccess(pkg, npm, was || {}, dry, ensure)
  if (was && !changed(npmWithoutAccess(npm), npmWithoutAccess(was))) return true
  return reconcileNpmPackage(org, repoName, npm, dry, trust, ensure)
}

function npmWithoutAccess(npm) {
  const out = {}
  for (const k of Object.keys(npm)) if (!NPM_ACCESS_KEYS.includes(k)) out[k] = npm[k]
  return out
}

async function reconcileNpmPackage(org, repoName, npm, dry, trust, ensure) {
  const pkg = npmPackageName(npm, repoName)
  const tp = npm.trustedPublishing
  // publishers still in state were set up by an earlier apply. the entry no
  // longer declaring them means they are to go, not to be forgotten
  const dropping = !tp && trust[pkg] !== undefined

  if (!tp && !npm.maintainers && npm.deprecated === undefined && !dropping) return true

  // a package that only loses its publishers exists already, no need to look
  if (!dropping || npm.maintainers || npm.deprecated !== undefined) await ensure()

  let ok = true
  if (npm.maintainers) {
    ok = await reconcileNpmMaintainers(pkg, npm.maintainers, dry)
  }

  if (npm.deprecated !== undefined) {
    await reconcileNpmDeprecation(pkg, npm.deprecated, dry)
  }

  if (dropping) await dropTrustedPublishers(pkg, `${org}/${repoName}`, trust, dry)
  if (!tp) return ok

  const desired = desiredTrustedPublishers(org, repoName, tp)

  if (dry) {
    for (const d of desired) print(dry, 'npm-trust', pkg, `${d.repository} via ${d.file}`)
    return ok
  }

  const { current, created } = await syncTrustedPublishers(pkg, `${org}/${repoName}`, desired, new Set())
  // a new publisher starts npm's publish-or-expire clock, see reconcileNpmTrust
  trust[pkg] = trackPublishers(current, trust[pkg], created)

  return ok
}

function npmScope(pkg) {
  return pkg[0] === '@' && pkg.includes('/') ? pkg.slice(1, pkg.indexOf('/')) : null
}

function npmGrants(teams) {
  return new Map((teams || []).map((g) => [g.team, g.permission]))
}

// who may read and publish a package.
// state decides what changed, nothing is read back from the registry. a key
// taken out of the config leaves the registry as it is, except team grants:
// an apply made those, so one no longer listed is revoked
async function reconcileNpmAccess(pkg, npm, was, dry, ensure) {
  const accessChanged = npm.access !== undefined && npm.access !== was.access
  const grants = npmGrants(npm.teams)
  const prevGrants = npmGrants(was.teams)
  const grantsChanged = changed([...grants].sort(), [...prevGrants].sort())
  // an unscoped package is public and cannot be anything else, npm has no
  // status to set on it
  const statusChanged = accessChanged && npmScope(pkg) !== null
  if (!statusChanged && !grantsChanged) return

  await ensure()

  if (statusChanged) {
    print(dry, 'npm-access', pkg, npm.access)
    if (!dry) await run('npm', ['access', 'set', 'status=' + npm.access, pkg], { interactive: true })

    // npm grants its built-in team on every new package of the org. a private
    // package is for the teams the config names, so that grant goes first,
    // before anyone else is let in
    const everyone = npmScope(pkg) + ':' + NPM_DEFAULT_TEAM
    if (npm.access === 'private' && !grants.has(everyone)) {
      print(dry, 'npm-revoke', pkg, everyone)
      if (!dry) {
        const res = await run('npm', ['access', 'revoke', everyone, pkg], { interactive: true, allowFailure: true })
        if (res.code !== 0) print(dry, 'warn-npm-access', pkg, 'npm access revoke ' + everyone + ' failed - check who can read the package')
      }
    }
  }

  for (const [team, permission] of grants) {
    if (prevGrants.get(team) === permission) continue
    print(dry, 'npm-grant', pkg, team + ' -> ' + permission)
    if (!dry) await run('npm', ['access', 'grant', permission, team, pkg], { interactive: true })
  }

  for (const [team] of prevGrants) {
    if (grants.has(team)) continue
    print(dry, 'npm-revoke', pkg, team)
    if (!dry) {
      const res = await run('npm', ['access', 'revoke', team, pkg], { interactive: true, allowFailure: true })
      if (res.code !== 0) print(dry, 'warn-npm-access', pkg, 'npm access revoke ' + team + ' failed')
    }
  }

}

// sorted so that reordering the config is not a change
function normalizeNpmOrgs(npmOrgs) {
  const out = {}
  for (const org of Object.keys(npmOrgs).sort()) {
    const entry = npmOrgs[org] || {}
    const norm = {}
    if (entry.members) {
      norm.members = {}
      for (const m of entry.members.slice().sort((a, b) => (a.username < b.username ? -1 : 1))) norm.members[m.username] = m.role
    }
    if (entry.teams) {
      norm.teams = {}
      for (const t of entry.teams.slice().sort((a, b) => (a.name < b.name ? -1 : 1))) norm.teams[t.name] = [...new Set(t.members || [])].sort()
    }
    if (entry.seats && entry.seats.length) norm.seats = [...new Set(entry.seats)].sort()
    if (Object.keys(norm).length) out[org] = norm
  }
  return out
}

// members and teams of one npm org, as far as this config file declares
// them. like everything an apply records, what is in state and no longer in
// the config is removed. the roster first: npm only lets a member of the org
// join a team
async function reconcileNpmOrg(org, want, prev, dry) {
  const members = want.members || {}
  const prevMembers = prev.members || {}
  const teams = want.teams || {}
  const prevTeams = prev.teams || {}

  // whoever runs the apply is never removed or demoted, that is how an org
  // ends up with nobody left to fix it
  const risky = Object.keys(prevMembers).some((u) => members[u] !== prevMembers[u])
  const me = risky ? await npmUser() : ''

  for (const user of Object.keys(members)) {
    if (prevMembers[user] === members[user]) continue
    if (user === me && prevMembers[user] === 'owner') {
      print(dry, 'npm-keep-self', org, user + ' (would become ' + members[user] + ' but caller)')
      continue
    }
    print(dry, 'npm-org-set', org, user + ' -> ' + members[user])
    if (!dry) await run('npm', ['org', 'set', org, user, members[user]], { interactive: true })
  }

  // seats come from mirrored teams. several files can seat the same person,
  // so a seat is only ever added here: who is in the org already keeps the
  // role they have, and a seat nobody needs any more is left for the roster
  // to take away
  const seats = (want.seats || []).filter((u) => !members[u])
  const prevSeats = new Set(prev.seats || [])
  const wanted = seats.filter((u) => !prevSeats.has(u))
  if (wanted.length) {
    const roster = dry ? null : await listNpmOrg(org)
    for (const user of wanted) {
      if (roster && roster[user]) continue
      print(dry, 'npm-org-set', org, user + ' -> developer' + (dry ? ', unless already a member' : ''))
      if (!dry) await run('npm', ['org', 'set', org, user, 'developer'], { interactive: true })
    }
  }
  for (const user of prevSeats) {
    if (seats.includes(user) || members[user]) continue
    print(dry, 'npm-org-keep', org, user + ' is on no mirrored team here any more, the seat stays')
  }

  let live = null
  for (const name of Object.keys(teams)) {
    const team = org + ':' + name
    const wasMembers = new Set(prevTeams[name] || [])

    if (!prevTeams[name]) {
      // no state for it does not mean it is not there, and npm refuses to
      // create a team twice
      if (!dry && !live) live = await listNpmTeams(org)
      if (!live || !live.has(team)) {
        print(dry, 'npm-team-create', team)
        if (!dry) await run('npm', ['team', 'create', team], { interactive: true })
      }
    }

    for (const user of teams[name]) {
      if (wasMembers.has(user)) continue
      print(dry, 'npm-team-add', team, user)
      if (!dry) await run('npm', ['team', 'add', team, user], { interactive: true })
    }

    for (const user of wasMembers) {
      if (teams[name].includes(user)) continue
      print(dry, 'npm-team-rm', team, user)
      if (!dry) await run('npm', ['team', 'rm', team, user], { interactive: true })
    }
  }

  for (const name of Object.keys(prevTeams)) {
    if (teams[name]) continue
    const team = org + ':' + name
    if (name === NPM_DEFAULT_TEAM) {
      print(dry, 'npm-team-keep', team, 'built in, npm does not let it go')
      continue
    }
    print(dry, 'npm-team-destroy', team)
    if (!dry) await run('npm', ['team', 'destroy', team], { interactive: true })
  }

  // last, so nobody is put out of the org while still on one of its teams
  for (const user of Object.keys(prevMembers)) {
    if (members[user]) continue
    if (user === me) {
      print(dry, 'npm-keep-self', org, user + ' (would remove but caller)')
      continue
    }
    print(dry, 'npm-org-rm', org, user)
    if (!dry) await run('npm', ['org', 'rm', org, user], { interactive: true })
  }
}

async function listNpmOrg(org) {
  const out = await npm(['org', 'ls', org, '--json'])
  const parsed = out ? JSON.parse(out) : null
  // without the roster a seat could demote an owner, so no guessing
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('npm org ls ' + org + ' did not print a roster')
  return parsed
}

async function listNpmTeams(org) {
  const out = await npm(['team', 'ls', org, '--json'])
  const parsed = out ? JSON.parse(out) : []
  if (!Array.isArray(parsed)) throw new Error('npm team ls ' + org + ' did not print a list')
  // "org:team", tolerate a bare team name or a leading "@" as well
  return new Set(parsed.map((t) => String(t).replace(/^@/, '')).map((t) => (t.includes(':') ? t : org + ':' + t)))
}

// the npm username of whoever is logged in, empty when nobody is. asked once
let npmUserName = null

function npmUser() {
  if (!npmUserName) {
    npmUserName = run('npm', ['whoami'], { allowFailure: true }).then((res) => (res.code === 0 ? res.stdout.trim() : ''))
  }
  return npmUserName
}

// revokes every publisher bound to this repo and drops the package from state.
// what npm actually has is listed first, so one revoked by hand is no error
async function dropTrustedPublishers(pkg, repository, trust, dry) {
  if (dry) {
    const entries = Array.isArray(trust[pkg]) ? trust[pkg] : []
    if (!entries.length) print(dry, 'npm-untrust', pkg, repository)
    for (const e of entries) print(dry, 'npm-untrust', pkg, `${repository} via ${e.file}`)
    return
  }
  await syncTrustedPublishers(pkg, repository, [], new Set())
  delete trust[pkg]
}

// lists what npm has for the package and converges it on desired. renew names
// publishers (by trust key) to throw away and recreate, which is how npm's
// expiry clock gets reset for one of them without touching the others.
// returns what npm lists afterwards and the keys that were created
async function syncTrustedPublishers(pkg, repository, desired, renew) {
  const current = await listTrustedPublishers(pkg, repository, true)
  const { stale, add, revoke } = planTrustedPublishers(current, desired, renew)

  for (const c of stale) print(false, 'npm-untrust', pkg, `${c.repository} via ${c.file} (expired)`)
  for (const d of add) print(false, 'npm-trust', pkg, `${d.repository} via ${d.file}`)
  for (const c of revoke) print(false, 'npm-untrust', pkg, `${c.repository} via ${c.file}`)

  // an expired publisher goes first, npm refuses to create a triple that
  // exists and there is nothing to lose. the rest adds before it revokes, so
  // an interrupted run leaves too many publishers rather than none, and a
  // failing add aborts before anything is taken away
  await revokeTrustedPublishers(pkg, stale)
  await addTrustedPublishers(pkg, add)
  await revokeTrustedPublishers(pkg, revoke)

  const created = new Set(add.map(trustKey))
  // npm hands out the ids, so list again to learn the new ones
  return { current: created.size ? await listTrustedPublishers(pkg, repository, false) : current, created }
}

// only what this entry could have created: GitHub publishers bound to this
// repo. one pointing at another repo, or from another provider, is not ours
async function listTrustedPublishers(pkg, repository, auth) {
  if (auth) {
    console.log(
      '\n  When authenticating with npm, check the box to allow 5 minutes of non-authenticated access.\n'
    )
    // trigger auth interactively
    await run('npm', ['trust', 'list', pkg], { interactive: true })
  }

  // now re-run piped to capture JSON
  const listed = parseTrustList(await npm(['trust', 'list', pkg, '--json']))
  return listed.filter((c) => c.type === 'github' && typeof c.repository === 'string' && sameName(c.repository, repository))
}

async function addTrustedPublishers(pkg, publishers) {
  for (const d of publishers) {
    const args = ['trust', 'github', pkg, '--file', d.file, '--repository', d.repository, '--allow-publish', '--yes']
    if (d.environment) args.push('--environment', d.environment)
    await run('npm', args, { interactive: true })
  }
}

async function revokeTrustedPublishers(pkg, publishers) {
  for (const c of publishers) {
    if (c.id) await run('npm', ['trust', 'revoke', pkg, '--id', c.id], { interactive: true })
  }
}

// npm expires a trusted publisher that has not published within two days of
// being created. we cannot see that clock, so state keeps our own per
// publisher: when octoops created it, and whether the registry has seen a
// publish through it since. the registry names the publisher config behind
// each trusted publish, so one workflow confirming does not vouch for its
// siblings, and renewing one leaves the others alone. confirmed publishers
// are never looked at again. unconfirmed ones are left alone until our clock
// says npm's has run out, then the registry decides: a trusted publish
// confirms them, otherwise they are recreated. so a package costs at most one
// registry read per window, and a steady-state apply costs none.
// npm gives a publisher two days, the renewal age sets how far apart applies
// may be and still catch it in time: twelve hours leaves a day and a half,
// which suits applies run by hand. the cost is a recreate per apply past that
// age, and only for publishers that have never published
const NPM_TRUST_RENEW_AFTER = 12 * 60 * 60 * 1000
// setAt is this machine's clock, the publish times are the registry's
const NPM_TRUST_CLOCK_SLACK = 10 * 60 * 1000

async function reconcileNpmTrust(org, repo, prev, dry, done, opts) {
  const trust = { ...(done.npmTrust || prev.npmTrust || {}) }
  const before = JSON.stringify(trust)
  const tracked = new Set()

  // an archived repo cannot run its workflow, so there is nothing to confirm
  if (repo.npm && !repo.archived) {
    const npms = Array.isArray(repo.npm) ? repo.npm : [repo.npm]
    for (const npm of npms) {
      if (!npm.trustedPublishing) continue
      const desired = desiredTrustedPublishers(org, repo.name, npm.trustedPublishing)
      if (!desired.length) continue
      const pkg = npmPackageName(npm, repo.name)
      tracked.add(pkg)
      // a deprecated package is not expected to release again, so a publisher
      // that never published is left to expire rather than recreated every
      // window. its entry and clock stay, lifting the deprecation makes it
      // overdue at once and the next apply judges it
      if (npm.deprecated) continue
      await checkNpmTrust(pkg, `${org}/${repo.name}`, desired, trust, dry, { ...opts, restricted: npm.access === 'private' })
    }
  }

  for (const pkg of Object.keys(trust)) {
    if (!tracked.has(pkg)) delete trust[pkg]
  }

  if (!dry && JSON.stringify(trust) !== before) done.npmTrust = trust
}

async function checkNpmTrust(pkg, repository, desired, trust, dry, opts) {
  const entries = trackPublishers(desired, trust[pkg])
  trust[pkg] = entries

  // forcing skips the clock: every unconfirmed publisher gets judged by the
  // registry now and recreated unless a publish vouches for it
  const overdue = (e) => !e.setAt || opts.forceRenew || Date.now() - Date.parse(e.setAt) >= NPM_TRUST_RENEW_AFTER
  const due = entries.filter((e) => !e.confirmed && overdue(e))
  if (!due.length) return

  let packument
  try {
    packument = opts.restricted ? await viewPackument(pkg, dry) : await fetchPackument(pkg)
  } catch (err) {
    // a registry hiccup is no reason to guess, the next apply looks again
    print(dry, 'npm-trust-skip', pkg, 'could not read registry: ' + err.message)
    return
  }

  const publishes = trustedPublishes(packument)
  // a lone publisher owns every trusted publish, siblings are told apart by
  // the id npm gave them. state from before ids has to learn them from npm,
  // and so does a publisher seen for the first time: without its id no past
  // publish can be credited to it, and its clock would start now instead
  const single = entries.length === 1
  const unknown = due.filter((e) => !e.id)
  if (!single && unknown.length) {
    if (dry) {
      for (const e of unknown) print(dry, 'npm-trust-check', pkg, publisherLabel(e) + ': id unknown, resolved on apply')
      return
    }
    const current = await listTrustedPublishers(pkg, repository, true)
    for (const e of entries) {
      const c = current.find((c) => trustKey(c) === trustKey(e))
      if (c && c.id) e.id = publisherId(c.id)
    }
  }

  const renew = new Set()
  const now = new Date().toISOString()

  for (const e of due) {
    // first sight of this publisher, state predates the tracking or was
    // seeded. any publish through it proves it works, otherwise the clock
    // starts now since nothing can say when npm's did
    const since = e.setAt ? Date.parse(e.setAt) - NPM_TRUST_CLOCK_SLACK : 0
    const proof = publishes.filter((p) => p.time >= since && (single || p.id === e.id))
    if (proof.length) {
      print(dry, 'npm-trust-confirmed', pkg, publisherLabel(e) + ': trusted publish ' + (e.setAt ? 'after ' + e.setAt : 'found'))
      // the publisher existed by its first publish, so a clock that was never
      // recorded starts there and the confirmation stays re-derivable
      if (!e.setAt) e.setAt = new Date(Math.min(...proof.map((p) => p.time))).toISOString()
      e.confirmed = true
    } else if (!e.setAt && !opts.forceRenew) {
      print(dry, 'npm-trust-track', pkg, publisherLabel(e) + ': no trusted publish yet')
      e.setAt = now
    } else if (opts.renew === false) {
      print(dry, 'npm-trust-expired', pkg, publisherLabel(e) + ': set ' + e.setAt + ', not renewing')
    } else {
      print(dry, 'npm-trust-renew', pkg, publisherLabel(e) + (e.setAt ? ': no trusted publish since ' + e.setAt : ': no trusted publish, forced'))
      renew.add(trustKey(e))
    }
  }

  if (!renew.size) return

  // a publish since the oldest clock that none of our ids account for means
  // the ids do not line up, or someone else publishes here. say so rather
  // than renew in silence
  const oldest = Math.min(...due.filter((e) => renew.has(trustKey(e))).map((e) => (e.setAt ? Date.parse(e.setAt) : 0)))
  const foreign = publishes.filter((p) => p.time >= oldest - NPM_TRUST_CLOCK_SLACK && !entries.some((e) => e.id === p.id))
  if (foreign.length) print(dry, 'npm-trust-unmatched', pkg, foreign.length + ' trusted publish(es) from a publisher this repo does not track')

  if (dry) return

  const { current, created } = await syncTrustedPublishers(pkg, repository, desired, renew)
  trust[pkg] = trackPublishers(current, entries, created)
}

// every trusted publisher a config declares, joined with what state knows
// about it, the same way an apply would see them. offline: nothing is asked
// of npm or the registry, so this is the cheap way to find out which
// publishers are still waiting on a trusted publish before the clock runs out
function listNpmTrust(config, statePath) {
  const state = loadState(statePath)
  const presets = config.presets || {}
  const out = []

  for (const raw of config.repos || []) {
    if (raw.deleted === true) continue
    const repo = resolve(resolveDefaults(raw, config.defaults), presets)
    if (!repo.npm) continue
    const prev = state[config.org + '/' + repo.name] || {}
    const trust = prev.npmTrust || {}
    const npms = Array.isArray(repo.npm) ? repo.npm : [repo.npm]

    for (const npm of npms) {
      if (!npm.trustedPublishing) continue
      const desired = desiredTrustedPublishers(config.org, repo.name, npm.trustedPublishing)
      if (!desired.length) continue
      const pkg = npmPackageName(npm, repo.name)
      for (const e of trackPublishers(desired, trust[pkg])) {
        const entry = { repo: config.org + '/' + repo.name, archived: repo.archived === true, deprecated: !!npm.deprecated, pkg, ...e }
        // when an apply starts asking the registry about it
        if (e.setAt && !e.confirmed) entry.dueAt = new Date(Date.parse(e.setAt) + NPM_TRUST_RENEW_AFTER).toISOString()
        out.push(entry)
      }
    }
  }

  return out
}

function publisherLabel(e) {
  return e.file + (e.environment ? ' (' + e.environment + ')' : '')
}

// one tracking entry per publisher, built from what npm lists (with ids) or
// from what the config declares (without). created ones start the clock now,
// known ones keep theirs, and a package-level clock from before ids covers
// every publisher it had. anything else is first seen and checked next pass.
// a confirmation is only trusted alongside the clock it was proven against:
// a package-level one only said that some publisher of the package had
// published, and an entry confirmed without a clock has nothing to re-derive
// the proof from, so both get proven again through the registry
function trackPublishers(publishers, previous, created = new Set()) {
  const legacy = previous && !Array.isArray(previous) ? previous : null
  const known = Array.isArray(previous) ? previous : []
  const now = new Date().toISOString()

  return publishers.map((p) => {
    const was = known.find((k) => p.id && k.id === p.id) || known.find((k) => trustKey(k) === trustKey(p))
    const clock = created.has(trustKey(p)) ? { setAt: now } : was || legacy
    const entry = {}
    if (p.id || (was && was.id)) entry.id = publisherId(p.id || was.id)
    entry.file = p.file
    entry.environment = p.environment || null
    if (clock && clock.setAt) entry.setAt = clock.setAt
    entry.confirmed = !!(was && was.confirmed && was.setAt)
    return entry
  })
}

// the full packument, the abbreviated one drops both publish times and attestations.
// null when the package does not exist
async function fetchPackument(pkg) {
  const res = await fetch('https://registry.npmjs.org/' + pkg.replace('/', '%2F'), {
    headers: { accept: 'application/json' }
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error('registry returned ' + res.status)
  return res.json()
}

// a private package is not served to an anonymous fetch, so it is read
// through npm, which is logged in. npm view only gives the latest version,
// that is enough to see a trusted publish as long as it is the last one
async function viewPackument(pkg, dry) {
  if (dry && !(await npmUser())) throw new Error('private package, not logged in to npm')
  if (!dry) await ensureNpmLogin()

  const res = await npm(['view', pkg, '--json'], { allowFailure: true })
  if (res.code !== 0) {
    if (/404|E404|not found/i.test(res.stderr + res.stdout)) return null
    throw new Error('npm view ' + pkg + ' failed: ' + res.stderr)
  }

  const parsed = JSON.parse(res.stdout)
  const latest = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed
  if (!latest || !latest.version) return null
  return { time: latest.time || {}, versions: { [latest.version]: { _npmUser: latest._npmUser, dist: latest.dist } } }
}

// the registry marks a version published through a trusted publisher on its
// _npmUser, along with the id of the publisher config that let it in. a
// provenance attestation only shows up when the workflow asked for it, so it
// is a fallback rather than the signal, but a token publish with --provenance
// proves the same thing closely enough, just not through which publisher
function trustedPublishes(packument) {
  if (!packument) return []
  const time = packument.time || {}
  const publishes = []
  for (const [version, data] of Object.entries(packument.versions || {})) {
    const trusted = data._npmUser && data._npmUser.trustedPublisher
    const att = data.dist && data.dist.attestations
    if (!trusted && !(att && att.provenance)) continue
    publishes.push({ id: publisherId(trusted && trusted.oidcConfigId), time: Date.parse(time[version]) })
  }
  return publishes
}

// the registry used to prefix the publisher config id with its provider, npm
// trust list never did, so strip it before the two are compared
function publisherId(id) {
  if (!id) return null
  return String(id).replace(/^oidc:/, '')
}

// npm prints one object per publisher, concatenated — never a JSON array — so
// JSON.parse over the whole stream throws as soon as a package has two. Walk
// brace depth instead. The filter drops the auth prompt npm interleaves when it
// wants a one-time password; only trust configs carry a type.
function parseTrustList(out) {
  const objects = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let i = 0; i < out.length; i++) {
    const ch = out[i]

    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }

    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      // a stray closer would drive depth negative and stop every later object
      // from being recognised
      if (depth === 0) continue
      depth--
      if (depth === 0 && start !== -1) {
        try {
          objects.push(JSON.parse(out.slice(start, i + 1)))
        } catch {
          // a fragment we can't read is not worth failing the whole apply over
        }
        start = -1
      }
    }
  }

  // reading nothing out of non-empty output makes every declared publisher look
  // missing, so say so rather than letting it look like an empty package
  if (!objects.length && out.trim()) {
    console.log('  warning: could not read any trusted publisher from npm output')
  }

  return objects.filter((o) => o && o.type)
}

// current and desired are already scoped to one repo, so a publisher is its
// workflow file plus environment. state entries use the same shape
function trustKey(entry) {
  return [entry.file, entry.environment || null].join('\n')
}

// stale are the publishers renew asks to recreate and npm still lists (an
// expired one may already be gone, then it is simply added), add is what is
// declared but missing or being recreated, revoke what is listed but undeclared
function planTrustedPublishers(current, desired, renew) {
  const currentKeys = new Set(current.map(trustKey))
  const desiredKeys = new Set(desired.map(trustKey))

  return {
    stale: current.filter((c) => renew.has(trustKey(c))),
    add: desired.filter((d) => renew.has(trustKey(d)) || !currentKeys.has(trustKey(d))),
    revoke: current.filter((c) => !desiredKeys.has(trustKey(c)))
  }
}

async function reconcileNpmMaintainers(pkg, desired, dry) {
  let me = ''
  try {
    me = (await npm(['whoami'])).trim()
  } catch (err) {
    throw new Error('npm whoami failed - are you logged in? (' + err.message + ')')
  }
  if (!me) throw new Error('npm whoami returned empty - are you logged in?')

  let exists = true
  let maintainers = []
  try {
    const res = await npm(['view', pkg, 'maintainers', '--json'], { allowFailure: true })
    if (res.code === 0) {
      const parsed = res.stdout ? JSON.parse(res.stdout) : []
      maintainers = Array.isArray(parsed) ? parsed : [parsed]
    } else if (/404|E404|not found/i.test(res.stderr)) {
      exists = false
    } else {
      throw new Error('npm view ' + pkg + ' maintainers failed: ' + res.stderr)
    }
  } catch (err) {
    throw new Error('npm view ' + pkg + ' maintainers failed: ' + err.message)
  }

  if (!exists) {
    print(dry, 'skip-maintainers', pkg, 'package not on npm yet, will sync on next apply')
    return false
  }

  const current = []
  for (const m of maintainers) {
    if (typeof m === 'string') {
      const match = m.match(/^(\S+)\s*<.*>$/)
      if (match) current.push(match[1])
      else current.push(m)
    } else if (m && m.name) {
      current.push(m.name)
    }
  }

  let ok = true

  const currentSet = new Set(current)
  const desiredSet = new Set(desired)

  for (const user of desired) {
    if (currentSet.has(user)) continue
    print(dry, 'npm-add-owner', pkg, user)
    if (!dry) {
      const res = await run('npm', ['owner', 'add', user, pkg], { interactive: true, allowFailure: true })
      if (res.code !== 0) {
        ok = false
        print(dry, 'warn-maintainers', pkg, 'npm owner add ' + user + ' failed - is the caller an existing owner?')
      }
    }
  }

  for (const user of current) {
    if (desiredSet.has(user)) continue
    if (user === me) {
      print(dry, 'npm-keep-self', pkg, user + ' (would remove but caller)')
      continue
    }
    print(dry, 'npm-remove-owner', pkg, user)
    if (!dry) {
      const res = await run('npm', ['owner', 'rm', user, pkg], { interactive: true, allowFailure: true })
      if (res.code !== 0) {
        ok = false
        print(dry, 'warn-maintainers', pkg, 'npm owner rm ' + user + ' failed')
      }
    }
  }

  return ok
}

async function reconcileNpmDeprecation(pkg, deprecated, dry) {
  const message = deprecated === true ? 'This package is deprecated' : (deprecated || '')

  const res = await npm(['view', pkg, 'deprecated', '--json'], { allowFailure: true })
  if (res.code !== 0) {
    if (/404|E404|not found/i.test(res.stderr)) {
      print(dry, 'skip-deprecate', pkg, 'package not on npm yet, will sync on next apply')
      return
    }
    throw new Error('npm view ' + pkg + ' deprecated failed: ' + res.stderr)
  }

  let current = ''
  if (res.stdout) {
    const parsed = JSON.parse(res.stdout)
    if (typeof parsed === 'string') current = parsed
  }

  if (current === message) return

  print(dry, message ? 'npm-deprecate' : 'npm-undeprecate', pkg, message || 'clear deprecation')
  if (dry) return

  await run('npm', ['deprecate', pkg, message], { interactive: true })
}

// PyPI has no token/CLI to create trusted publishers (browser-only), so octoops
// can't reconcile the PyPI side like it does npm. This prints the exact settings
// to enter once on PyPI, waits for the user to confirm they did, and records
// intent in state so re-applies stay quiet.
async function reconcilePypi(org, repoName, pypi, dry) {
  const tp = pypi.trustedPublishing
  if (!tp) return
  if (!tp.workflow) {
    throw new Error('pypi.trustedPublishing.workflow is required for ' + org + '/' + repoName)
  }
  const pkg = pypi.package || repoName

  print(dry, 'pypi-manual', pkg, 'configure trusted publisher on PyPI')

  const lines = [
    '    Package:      ' + pkg,
    '    Owner:        ' + org,
    '    Repository:   ' + repoName,
    '    Workflow:     ' + tp.workflow,
    '    Environment:  ' + (tp.environment || '(none)'),
    '    Existing project: https://pypi.org/manage/project/' + pkg + '/settings/publishing/',
    '    New project:      https://pypi.org/manage/account/publishing/ (add as a "pending publisher")'
  ]
  for (const line of lines) {
    console.log(line)
    audit(line)
  }

  if (dry || !process.stdin.isTTY) return
  await confirm('Press enter once the trusted publisher is configured on PyPI, ctrl-c to abort')
}

// NuGet has no API to create trusted publishing policies (web UI only), so like
// PyPI this prints the exact settings to enter once on nuget.org, waits for the
// user to confirm they did, and records intent in state so re-applies stay quiet.
async function reconcileNuget(org, repoName, nuget, dry) {
  const tp = nuget.trustedPublishing
  if (!tp) return
  if (!tp.workflow) {
    throw new Error('nuget.trustedPublishing.workflow is required for ' + org + '/' + repoName)
  }
  if (!nuget.owner) {
    throw new Error('nuget.owner is required for ' + org + '/' + repoName)
  }
  const pkg = nuget.package || repoName

  print(dry, 'nuget-manual', pkg, 'configure trusted publishing policy on NuGet')

  const lines = [
    '    Package:          ' + pkg,
    '    Policy owner:     ' + nuget.owner,
    '    Repository owner: ' + org,
    '    Repository:       ' + repoName,
    '    Workflow:         ' + tp.workflow,
    '    Environment:      ' + (tp.environment || '(none)'),
    '    Policies:         Trusted Publishing in the nuget.org account menu, signed in as a member of the policy owner'
  ]
  for (const line of lines) {
    console.log(line)
    audit(line)
  }

  if (dry || !process.stdin.isTTY) return
  await confirm('Press enter once the trusted publishing policy is configured on NuGet, ctrl-c to abort')
}

// pub.dev has no API to enable automated publishing (web UI only), and only
// offers it for a package that exists, so like PyPI this prints the exact
// settings to enter once on pub.dev, waits for the user to confirm they did,
// and records intent in state so re-applies stay quiet.
async function reconcilePubDev(org, repoName, pubDev, dry) {
  const tp = pubDev.trustedPublishing
  if (!tp) return
  const pkg = pubDev.package || repoName

  print(dry, 'pub-dev-manual', pkg, 'enable automated publishing on pub.dev')

  const lines = [
    '    Package:      ' + pkg,
    '    Repository:   ' + org + '/' + repoName,
    '    Tag pattern:  ' + (tp.tagPattern || 'v{{version}}'),
    '    Environment:  ' + (tp.environment || '(none)'),
    '    Admin:        https://pub.dev/packages/' + pkg + '/admin (publish the first version by hand if the package does not exist)'
  ]
  for (const line of lines) {
    console.log(line)
    audit(line)
  }

  if (dry || !process.stdin.isTTY) return
  await confirm('Press enter once automated publishing is enabled on pub.dev, ctrl-c to abort')
}

async function reconcileCratesBlock(org, repo, prev, dry, done) {
  if (!repo.crates && !prev.crates) return
  if (changed(repo.crates, prev.crates)) {
    const crates = Array.isArray(repo.crates) ? repo.crates : repo.crates ? [repo.crates] : []
    const prevs = Array.isArray(prev.crates) ? prev.crates : prev.crates ? [prev.crates] : []
    // each crate is its own unit of change, like npm packages
    for (const krate of crates) {
      const name = crateName(krate, repo.name)
      const was = prevs.find((p) => crateName(p, repo.name) === name)
      if (was && !changed(krate, was)) continue
      await reconcileCrate(org, repo, krate, was, dry)
    }
    // a crate gone from the config has the publishers of this repo revoked,
    // the crate itself and its owners stay
    const desired = new Set(crates.map((c) => crateName(c, repo.name)))
    for (const was of prevs) {
      const name = crateName(was, repo.name)
      if (desired.has(name) || was.trustedPublishing === undefined) continue
      await reconcileCratePublishers(name, org, repo.name, [], dry)
    }
  }
  // recorded only after the work succeeded, so a failed publish or API call
  // is retried by the next apply
  done.crates = repo.crates
}

function crateName(krate, repoName) {
  return krate.package || repoName
}

async function reconcileCrate(org, repo, krate, was, dry) {
  const name = crateName(krate, repo.name)
  const tp = krate.trustedPublishing
  // publishers declared by the previous entry were set up by an earlier apply,
  // so the entry no longer declaring them means they are to go
  const dropping = tp === undefined && was !== undefined && was.trustedPublishing !== undefined

  if (tp === undefined && !dropping) return

  const desired = tp === undefined ? [] : desiredTrustedPublishers(org, repo.name, tp, 'crates')

  if (desired.length) await ensureCrate(org, repo, krate, dry)

  await reconcileCratePublishers(name, org, repo.name, desired, dry)
}

// crates.io only takes trusted publishers for a crate that exists, so a
// placeholder 0.0.0 is published first, as for npm
async function ensureCrate(org, repo, krate, dry) {
  const name = crateName(krate, repo.name)
  const res = await fetch('https://crates.io/api/v1/crates/' + encodeURIComponent(name), {
    headers: { 'user-agent': CRATES_USER_AGENT }
  })
  if (res.ok) return
  if (res.status !== 404) throw new Error('crates.io returned ' + res.status + ' for ' + name)

  print(dry, 'crates-publish', name, 'placeholder 0.0.0')
  if (dry) return

  // crates.io rejects a crate without a description or license
  if (!krate.license) throw new Error('crates.license is required to publish the placeholder of ' + name)

  const manifest = [
    '[package]',
    'name = ' + JSON.stringify(name),
    'version = "0.0.0"',
    'edition = "2021"',
    'description = ' + JSON.stringify(repo.description || name),
    'license = ' + JSON.stringify(krate.license),
    'repository = ' + JSON.stringify(`https://github.com/${org}/${repo.name}`),
    ''
  ]

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octoops-'))
  try {
    fs.mkdirSync(path.join(tmp, 'src'))
    fs.writeFileSync(path.join(tmp, 'src', 'lib.rs'), '')
    fs.writeFileSync(path.join(tmp, 'Cargo.toml'), manifest.join('\n'))
    await run('cargo', ['publish', '--no-verify'], { cwd: tmp, interactive: true })
  } finally {
    fs.rmSync(tmp, { recursive: true })
  }
}

// converges the GitHub publishers of this repo on desired. publishers bound to
// another repo are left alone, and adds run before revokes so an interrupted
// apply leaves a crate with too many publishers rather than none
async function reconcileCratePublishers(name, org, repoName, desired, dry) {
  if (dry) {
    for (const d of desired) print(dry, 'crates-trust', name, publisherLabel(d))
    if (!desired.length) print(dry, 'crates-untrust', name, `${org}/${repoName}`)
    return
  }

  const token = cratesToken()
  const res = await cratesApi('GET', '/trusted_publishing/github_configs?crate=' + encodeURIComponent(name), token)
  const listed = res.github_configs
    .filter((c) => sameName(c.repository_owner, org) && sameName(c.repository_name, repoName))
    .map((c) => ({ id: c.id, file: c.workflow_filename, environment: c.environment || null }))

  const have = new Set(listed.map(trustKey))
  const want = new Set(desired.map(trustKey))

  for (const d of desired) {
    if (have.has(trustKey(d))) continue
    print(dry, 'crates-trust', name, publisherLabel(d))
    await cratesApi('POST', '/trusted_publishing/github_configs', token, {
      github_config: {
        crate: name,
        repository_owner: org,
        repository_name: repoName,
        workflow_filename: d.file,
        environment: d.environment
      }
    })
  }

  for (const c of listed) {
    if (want.has(trustKey(c))) continue
    print(dry, 'crates-untrust', name, publisherLabel(c))
    await cratesApi('DELETE', '/trusted_publishing/github_configs/' + c.id, token)
  }
}

const CRATES_USER_AGENT = 'octoops (https://github.com/mafintosh/octoops)'

// the token cargo publishes with, which needs the publish-new and
// trusted-publishing scopes
function cratesToken() {
  if (process.env.CARGO_REGISTRY_TOKEN) return process.env.CARGO_REGISTRY_TOKEN

  const home = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo')
  for (const file of ['credentials.toml', 'credentials']) {
    let content
    try {
      content = fs.readFileSync(path.join(home, file), 'utf-8')
    } catch {
      continue
    }
    const match = content.match(/^\[registry\][^[]*?^token\s*=\s*"([^"]+)"/m)
    if (match) return match[1]
  }

  throw new Error('no crates.io token, run `cargo login` or set CARGO_REGISTRY_TOKEN')
}

async function cratesApi(method, pathname, token, body) {
  const line = '> crates.io ' + method + ' ' + pathname
  console.log(line)
  audit(line)

  const res = await fetch('https://crates.io/api/v1' + pathname, {
    method,
    headers: {
      authorization: token,
      'user-agent': CRATES_USER_AGENT,
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })

  if (!res.ok) {
    let detail = res.statusText
    try {
      detail = (await res.json()).errors.map((e) => e.detail).join(', ')
    } catch {}
    throw new Error('crates.io ' + method + ' ' + pathname + ' failed with ' + res.status + ': ' + detail)
  }

  return res.status === 204 ? null : res.json()
}

async function getRepo(org, name) {
  try {
    return JSON.parse(await gh(['api', `repos/${org}/${name}`]))
  } catch {
    return null
  }
}

// gh api follows the redirect GitHub keeps for a renamed repo, so the old name
// still answers with the repo under its new name. only an exact name counts
async function repoExists(org, name) {
  const repo = await getRepo(org, name)
  return repo !== null && sameName(repo.name, name)
}

// Renames org/from to org/to on GitHub, keeping history. Returns 'renamed',
// 'already' (GitHub has the new name) or 'missing' (neither name exists).
// Never touches whatever sits on the new name, that is the user's call.
async function githubRename(org, from, to, dry) {
  if (sameName(from, to)) return 'already'

  // gh api follows the redirect GitHub keeps for renamed repos, so a repo that
  // was already renamed comes back under its new name
  const source = await getRepo(org, from)
  if (source && sameName(source.name, to)) return 'already'

  const target = await getRepo(org, to)
  const targetTaken = target !== null && sameName(target.name, to)

  if (!source || !sameName(source.name, from)) {
    if (source) throw new Error(org + '/' + from + ' now lives at ' + org + '/' + source.name + ', refusing to rename it to ' + to)
    return targetTaken ? 'already' : 'missing'
  }

  if (targetTaken) {
    throw new Error(org + '/' + to + ' already exists. If it is an empty leftover from a mistaken apply, delete it with `gh repo delete ' + org + '/' + to + '` and rerun')
  }

  print(dry, 'rename-repo', org, from + ' -> ' + to)
  if (!dry) {
    await gh(['api', `repos/${org}/${from}`, '--method', 'PATCH', '--input', '-'], {
      body: { name: to }
    })
  }
  return 'renamed'
}

function sameName(a, b) {
  return a.toLowerCase() === b.toLowerCase()
}

async function deleteRepo(org, name, dry) {
  print(dry, 'delete', `${org}/${name}`)
  if (dry) return
  try {
    await gh(['api', `repos/${org}/${name}`, '--method', 'DELETE'])
  } catch (err) {
    if (!/Not Found/.test(err.message)) throw err
    print(false, 'skip-delete', `${org}/${name}`, 'already gone')
  }
}

async function ensureRepo(org, repo, prev, dry, done) {
  // state alone is no proof the repo exists, a failed apply saves partial
  // progress (and a missing renamedFrom records itself) before anything was
  // created. check GitHub once and record it so later applies skip the call
  const existing = prev.exists === true || (await repoExists(org, repo.name))
  if (existing) done.exists = true
  if (!existing) {
    print(dry, 'create', `${org}/${repo.name}`)
    if (!dry) {
      await createRepo(org, repo)
      // only now is the repo really there, recording it earlier would make a
      // failed create look like a success on the next apply
      done.exists = true
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    // createRepo already sets description, homepage and visibility
    if (repo.description !== undefined) prev.description = repo.description
    if (repo.homepage !== undefined) prev.homepage = repo.homepage
    if (repo.private !== undefined) prev.private = repo.private
    if (repo.internal !== undefined) prev.internal = repo.internal
    if (repo.init) done.initialized = true
  }

  if (repo.init && !prev.initialized) {
    // the create path above sets this when gh repo create --add-readme made the initial commit
    let initialized = done.initialized === true

    if (!initialized) {
      let branches = []
      try {
        branches = JSON.parse(await gh(['api', `repos/${org}/${repo.name}/branches`]))
      } catch {}
      if (branches.length === 0) {
        print(dry, 'init-readme', `${org}/${repo.name}`)
        if (!dry) {
          await gh(['api', `repos/${org}/${repo.name}/contents/README.md`, '--method', 'PUT', '--input', '-'], {
            body: {
              message: 'Initial commit',
              content: Buffer.from('# ' + repo.name + '\n').toString('base64')
            }
          })
        }
        initialized = true
      }
    }

    // github picks the initial branch name itself, so rename it to whatever the config asked for
    if (initialized && repo.defaultBranch) await renameInitialBranch(org, repo, dry)

    done.initialized = true
  }
}

async function createRepo(org, repo) {
  const args = [
    'repo',
    'create',
    `${org}/${repo.name}`,
    repo.internal === true ? '--internal' : repo.private === false ? '--public' : '--private'
  ]
  if (repo.description) args.push('--description', repo.description)
  if (repo.homepage) args.push('--homepage', repo.homepage)
  if (typeof repo.template === 'string') args.push('--template', repo.template)
  else if (repo.init) args.push('--add-readme')
  await gh(args)
}

async function renameInitialBranch(org, repo, dry) {
  let branches = []
  try {
    branches = JSON.parse(await gh(['api', `repos/${org}/${repo.name}/branches`]))
  } catch {}

  // a dry run never made the initial commit, so there is usually no branch to inspect yet
  if (dry) {
    if (branches.length === 1 && branches[0].name === repo.defaultBranch) return
    print(dry, 'rename-branch', `${org}/${repo.name}`, 'initial branch -> ' + repo.defaultBranch)
    return
  }

  // only ever touch a freshly initialized repo, ie a single branch holding the initial commit
  if (branches.length !== 1) return

  const from = branches[0].name
  if (from === repo.defaultBranch) return

  print(dry, 'rename-branch', `${org}/${repo.name}`, from + ' -> ' + repo.defaultBranch)
  await gh(['api', `repos/${org}/${repo.name}/branches/${from}/rename`, '--method', 'POST', '--input', '-'], {
    body: { new_name: repo.defaultBranch }
  })
}

function parseSecretsFile(filePath) {
  const text = fs.readFileSync(filePath, 'utf-8')
  const out = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (value.length >= 2) {
      const first = value[0]
      const last = value[value.length - 1]
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1)
      }
    }
    out[key] = value
  }
  return out
}

function hashSecret(salt, value) {
  return crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update(value).digest('hex')
}

function randSalt() {
  return crypto.randomBytes(32).toString('hex')
}

// state holds secret names only, never anything derived from a value. a name
// is set when it is missing from state or named by --invalidate, and the value
// is prompted for once per apply and reused for every target declaring it
async function reconcileSecrets(org, name, names, prevNames, dry, envName, opts) {
  const desired = normalizeSecretNames(names)
  const prev = prevNames || []
  const target = `${org}/${name}`
  const label = (envName ? envName + '/' : '')
  const next = []

  for (const key of desired) {
    if (prev.includes(key) && !opts.invalidate.has(key)) {
      next.push(key)
      continue
    }
    const value = await secretValue(key, dry, opts)
    if (value === null) {
      print(dry, 'skip-secret', target, label + key + ' needs a value, no tty')
      if (prev.includes(key)) next.push(key)
      continue
    }
    print(dry, 'set-secret', target, label + key)
    if (!dry) {
      const args = ['secret', 'set', key, '--repo', target]
      if (envName) args.push('--env', envName)
      await gh(args, { rawBody: value })
    }
    next.push(key)
  }

  for (const key of prev) {
    if (desired.includes(key)) continue
    print(dry, 'remove-secret', target, label + key)
    if (!dry) {
      const args = ['secret', 'delete', key, '--repo', target]
      if (envName) args.push('--env', envName)
      await ghIgnoreNotFound(args)
    }
  }

  return next
}

async function reconcileOrgSecrets(org, desired, prev, dry, opts) {
  const applied = {}

  for (const name of Object.keys(desired)) {
    const want = desired[name]
    const had = prev[name]
    // github only lets visibility change together with a value, so that prompts too
    const needsValue = !had || opts.invalidate.has(name) || had.visibility !== want.visibility

    if (needsValue) {
      const value = await secretValue(name, dry, opts)
      if (value === null) {
        print(dry, 'skip-secret', org, name + ' needs a value, no tty')
        if (had) applied[name] = had
        continue
      }
      print(dry, 'set-org-secret', org, name + ' ' + want.visibility + (want.repos ? ' ' + want.repos.join(',') : ''))
      if (!dry) {
        const args = ['secret', 'set', name, '--org', org, '--visibility', want.visibility]
        if (want.repos) args.push('--repos', want.repos.join(','))
        await gh(args, { rawBody: value })
      }
    } else if (changed(want.repos, had.repos)) {
      print(dry, 'org-secret-repos', org, name + ' ' + want.repos.join(','))
      if (!dry) {
        const ids = []
        for (const repoName of want.repos) ids.push(JSON.parse(await gh(['api', `repos/${org}/${repoName}`])).id)
        await gh(['api', `orgs/${org}/actions/secrets/${name}/repositories`, '--method', 'PUT', '--input', '-'], {
          body: { selected_repository_ids: ids }
        })
      }
    }
    applied[name] = want
  }

  for (const name of Object.keys(prev)) {
    if (name in desired) continue
    print(dry, 'remove-org-secret', org, name)
    if (!dry) await ghIgnoreNotFound(['secret', 'delete', name, '--org', org])
  }

  return applied
}

async function listOrgSecretRepos(org, name) {
  const pages = JSON.parse(await gh(['api', `orgs/${org}/actions/secrets/${name}/repositories`, '--paginate', '--slurp']))
  return pages.flatMap((p) => p.repositories).map((r) => r.name).sort()
}

async function ghIgnoreNotFound(args) {
  try {
    await gh(args)
  } catch (err) {
    if (!/Not Found/.test(err.message)) throw err
  }
}

// null means there is nobody to ask. dry runs never prompt, they report the
// prompt that a real apply would make
async function secretValue(name, dry, opts) {
  opts.invalidated.add(name)
  if (opts.secretValues.has(name)) return opts.secretValues.get(name)
  let value
  if (dry) {
    print(dry, 'prompt-secret', name)
    value = ''
  } else if (!process.stdin.isTTY) {
    return null
  } else {
    do value = await readSecret(name)
    while (!value)
    console.log(name + ': ' + value.length + ' chars')
  }
  opts.secretValues.set(name, value)
  return value
}

// hidden prompt on the tty. enter or ctrl-d submits, ctrl-c aborts. bracketed
// paste is enabled so newlines inside a paste are data rather than enter
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

function readSecret(name) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    const out = process.stdout
    let buf = ''
    let pending = ''
    let pasting = false

    out.write(name + ': ')
    out.write('\x1b[?2004h')
    stdin.setRawMode(true)
    stdin.setEncoding('utf8')
    stdin.resume()

    const finish = (err) => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      out.write('\x1b[?2004l\n')
      if (err) reject(err)
      else resolve(buf.replace(/\r\n?/g, '\n').replace(/\n$/, ''))
    }

    const onData = (chunk) => {
      chunk = pending + chunk
      pending = ''
      let i = 0
      while (i < chunk.length) {
        const rest = chunk.slice(i, i + PASTE_START.length)
        if (rest === PASTE_START) { pasting = true; i += rest.length; continue }
        if (rest === PASTE_END) { pasting = false; i += rest.length; continue }
        // a paste marker split across two chunks, wait for the rest
        if (rest.length < PASTE_START.length && (PASTE_START.startsWith(rest) || PASTE_END.startsWith(rest))) { pending = rest; break }
        const c = chunk[i++]
        if (pasting) { buf += c; continue }
        if (c === '\x03') return finish(new Error('aborted'))
        if (c === '\x04' || c === '\r' || c === '\n') return finish()
        if (c === '\x7f' || c === '\b') { buf = buf.slice(0, -1); continue }
        if (c === '\x1b') continue
        buf += c
      }
    }

    stdin.on('data', onData)
  })
}

// blocks until enter or ctrl-d on the tty, ctrl-c aborts
function confirm(message) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    process.stdout.write(message + ': ')
    stdin.setRawMode(true)
    stdin.setEncoding('utf8')
    stdin.resume()

    const onData = (chunk) => {
      if (chunk.includes('\x03')) return finish(new Error('aborted'))
      if (/[\x04\r\n]/.test(chunk)) return finish()
    }

    const finish = (err) => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stdout.write('\n')
      if (err) reject(err)
      else resolve()
    }

    stdin.on('data', onData)
  })
}

function slugify(name) {
  return name.toLowerCase().replace(/\s+/g, '-')
}

function audit(msg) {
  if (auditStream) auditStream.write(msg + '\n')
}

function print(dry, action, target, detail) {
  const line = (dry ? '[dry] ' : '') + action + ' ' + target + (detail ? ' (' + detail + ')' : '')
  console.log(line)
  audit(line)
}

// github locks a repo briefly during transfers, renames and right after
// create. the lock clears on its own but can hold for a while, so keep
// trying for about a minute
const LOCKED_RETRIES = 30
const LOCKED_WAIT = 2000

async function gh(args, opts) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run('gh', args, opts)
    } catch (err) {
      if (attempt >= LOCKED_RETRIES || !/Repository has been locked/.test(err.message)) throw err
      console.log(`repository locked, retrying in ${LOCKED_WAIT / 1000}s (${attempt + 1}/${LOCKED_RETRIES})...`)
      await new Promise((resolve) => setTimeout(resolve, LOCKED_WAIT))
    }
  }
}

// a one-time password buys a few minutes of npm access. when that runs out
// mid-apply a piped command fails with 401 and nobody to ask, so it is rerun
// on the tty for npm to prompt again, then piped once more for its output
async function npm(args, opts = {}) {
  let res = await run('npm', args, { ...opts, allowFailure: true })
  if (res.code !== 0 && process.stdin.isTTY && /E401|EOTP|ENEEDAUTH|401 Unauthorized/.test(res.stderr + res.stdout)) {
    console.log('  npm session expired, authenticating again')
    await run('npm', args, { ...opts, interactive: true })
    res = await run('npm', args, { ...opts, allowFailure: true })
  }
  if (opts.allowFailure) return res
  if (res.code === 0) return res.stdout
  throw new Error([res.stderr, res.stdout].filter(Boolean).join(' | ') || 'npm exited with code ' + res.code)
}

// view reads the public registry, everything else needs a session. checked
// once, before the first npm command that needs one
const NPM_ANONYMOUS = new Set(['view', 'whoami', 'login'])
let npmLogin = null

function ensureNpmLogin() {
  if (!npmLogin) npmLogin = checkNpmLogin()
  return npmLogin
}

async function checkNpmLogin() {
  const res = await run('npm', ['whoami'], { allowFailure: true })
  if (res.code === 0) return
  if (!process.stdin.isTTY) throw new Error('not logged in to npm, run npm login first')
  console.log('  not logged in to npm, logging in')
  await run('npm', ['login'], { interactive: true })
}

async function run(cmd, args, opts = {}) {
  if (cmd === 'npm' && !NPM_ANONYMOUS.has(args[0])) await ensureNpmLogin()

  const line = '> ' + cmd + ' ' + args.join(' ')
  console.log(line)
  audit(line)

  if (opts.interactive) {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: 'inherit', cwd: opts.cwd })
      child.on('close', (code) => {
        if (opts.allowFailure) resolve({ code })
        else if (code !== 0) reject(new Error(`${cmd} exited with code ${code}`))
        else resolve('')
      })
    })
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: opts.cwd })

    child.stdout.setEncoding('utf-8')
    child.stderr.setEncoding('utf-8')

    let out = ''
    let err = ''

    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      err += d
    })

    child.on('close', (code) => {
      if (opts.allowFailure) resolve({ code, stdout: out.trim(), stderr: err.trim() })
      else if (code !== 0) {
        const combined = [err.trim(), out.trim()].filter(Boolean).join(' | ')
        reject(new Error(combined || `${cmd} exited with code ${code}`))
      } else resolve(out.trim())
    })

    if (opts.body) {
      child.stdin.write(JSON.stringify(opts.body))
    } else if (opts.rawBody !== undefined) {
      child.stdin.write(opts.rawBody)
    }
    child.stdin.end()
  })
}
