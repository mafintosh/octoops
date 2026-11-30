# octoops spec

A CLI tool + Node module for managing GitHub repo configuration declaratively.
You maintain a JSON file describing desired state. Running `octoops config.json`
reconciles actual state with desired state using `gh api` calls.

## JSON schema

```json
{
  "org": "my-org",
  "repos": [
    {
      "name": "my-service",
      "description": "Does the thing",
      "homepage": "https://my-service.io",
      "private": true,
      "topics": ["nodejs"],
      "teams": [
        { "name": "backend", "permission": "write" },
        { "name": "devops", "permission": "admin" }
      ],
      "branchProtection": [
        {
          "branch": "main",
          "enforceAdmins": true,
          "requiredReviews": { "approvals": 1, "dismissStale": true }
        }
      ],
      "rulesets": [
        {
          "name": "protect-workflows",
          "target": "branch",
          "enforcement": "active",
          "include": ["~ALL"],
          "filePathRestrictions": [".github/workflows/**"]
        },
        {
          "name": "main-branch",
          "include": ["~DEFAULT_BRANCH"],
          "preventDeletion": true,
          "preventForcePush": true,
          "requirePR": {
            "approvals": 1,
            "dismissStale": true,
            "lastPushApproval": true
          }
        }
      ],
      "npm": {
        "package": "my-service",
        "trustedPublishing": [
          { "workflow": "release.yml", "environment": "production" },
          { "workflow": "nightly.yml", "environment": "production" }
        ]
      }
    }
  ]
}
```

## What apply does per repo (in order)

1. If `renamedFrom` is set and state has not recorded that rename yet, rename that repo on GitHub and move the state entry (errors if the new name is already taken)
2. Create repo if it doesn't exist
3. Patch description / visibility if changed
4. Set topics
5. For each team: add/update permission if wrong, remove if not in desired list
6. For each app in `apps`: add the repo to the app's org installation, remove it from apps an earlier apply added and the entry no longer lists
7. Apply branch protection rules
8. Set up environments with team reviewers
9. Apply rulesets (create or update by name)
10. Set up npm trusted publishing (OIDC) if `npm` config present, and package access (`access`), on its own
11. Set up crates.io trusted publishing (OIDC) if `crates` config present, publishing a placeholder 0.0.0 first for a crate that doesn't exist

## Behavior

- Idempotent — safe to run repeatedly
- Prints what it's doing, skips repos/fields with no changes
- Fails fast on `gh` errors
- Dry-run mode: `octoops --dry-run config.json` — reads current state, prints
  what would change, makes no writes

## npm trusted publishing

`trustedPublishing` takes a list of publishers. A bare object is shorthand for a one-element
list, so existing configs keep working unchanged.

- Publishers reconcile as a set keyed on `(repository, workflow, environment)` — declared and
  missing gets added, present and undeclared gets revoked, matches are left alone. A missing
  `environment` counts as none on both sides. Duplicates are collapsed.
- Only GitHub publishers bound to this repo are reconciled; other repos and other providers are
  left alone
- An empty list revokes every publisher this repo has on the package. Remove the key to leave
  trusted publishing alone
- Adds run before revokes, so an interrupted apply leaves a package with too many publishers
  rather than none
- Requires npm 11.15.0 or newer. Earlier versions have no `--allow-publish` flag on
  `npm trust github` and every add fails
- `--dry-run` prints each declared publisher without reading the registry, so it shows what is
  declared rather than what would change

## Members

An entry of `admins` or `members` is a GitHub login, or a record `{ github, npm }`.

- A string is someone with the same username on npm, in lower case. A record without `npm` is
  someone with no npm account
- Records fold down to lists of GitHub logins when a config is loaded. Apply, state, seed and
  resync see only those lists, as before
- The same login with two different `npm` values is an error
- A record may carry `role`, `admin` or `member`. An admin record in `members` is the same as
  that login in `admins`: both produce the same two lists of logins, in config and in state

## npm organizations and package access

`npmOrgs` at the config root is keyed by npm org name and says who is in it. It is reconciled
before repos.

- `everyone: true` is every member of the org with an npm username, as `developer`
- `members` (`username`, `role`) gives a role by name. `username` is a GitHub login
- Both are swapped for npm usernames when the config loads, from the member records of the
  same file. Someone named who is unknown, or has no npm username, is an error
- In state and no longer in the config means removed with `npm org rm`
- The caller is never removed or demoted from `owner`
- Someone `everyone` brings in whom `npm org ls` already lists keeps their role
- octoops does not create or manage npm teams

On the repo `npm` block:

- `access` (`public` | `private`) runs `npm access set status=`. Private needs a scoped package
- Going private also runs `npm access grant read-only <scope>:developers`, so the whole npm org
  can install the package and none of it can publish
- `access` is diffed on its own. The rest of the block stays one unit
- Access is set before publishers and maintainers, straight after the placeholder publish

## Permissions

`read`, `write`, `admin`, `maintain`, `triage` — maps to gh API values (`pull`, `push`, etc.) internally
