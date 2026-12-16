# Contributing

## Changes

`main` is protected: every change goes through a pull request, history stays
linear (squash or rebase merges), and force pushes are blocked.

1. Branch from `main`: `git switch -c fix/short-name`.
2. Make the change. Use [Conventional Commits](https://www.conventionalcommits.org)
   messages (`fix: …`, `feat: …`, `docs: …`).
3. Run the checks; every scenario must pass:
   ```sh
   npm install && npm run check && npm test
   python3 tests/scripted/run.py
   tests/scripted/tui.sh
   ```
   Add or update a scenario in `tests/scripted/run.py` (or `tui.py`) when behaviour changes.
   If you change the rotation lifecycle, also do a live check with a real model
   (`tests/live/make-task.sh`, then run Pi with `-e ./index.ts`); it costs a little money.
4. Open a pull request (`gh pr create --fill`). CI runs the checks on the tested Pi
   version (required) and on the latest Pi (early warning only).
5. Pull requests need the maintainer's approval (`.github/CODEOWNERS`). GitHub does
   not let authors approve their own pull requests, so the maintainer merges their
   own with `gh pr merge --squash --admin` once CI is green.

## Releases

1. In a pull request:
   - bump `version` in `package.json` (semver: fixes are patches, new behaviour is minor);
   - add a `## [x.y.z] - YYYY-MM-DD` section at the top of `CHANGELOG.md`
     (Pi shows it to users when the version increases);
   - update "Tested with Pi …" in the README if the tested Pi version changed.
2. Merge, then tag the merge commit and publish the release:
   ```sh
   git switch main && git pull --ff-only
   git tag -a vX.Y.Z -m "pi-segue X.Y.Z" && git push origin vX.Y.Z
   gh release create vX.Y.Z --title "pi-segue X.Y.Z" --notes-file <(sed -n '/^## \[X.Y.Z\]/,/^## \[/p' CHANGELOG.md | sed '1d;$d')
   ```
3. Users who installed `git:github.com/ajsait/pi-segue` get it with
   `pi update --extensions`; pinned installs move by installing the new tag.

## After a Pi upgrade

pi-segue uses documented extension APIs, but relies on their exact semantics
(turn-boundary results, `agent_settled` deferral, `newSession`). Run the checks on
the new Pi; the weekly CI run on the latest Pi also flags breakage. If something
fails, fix it in a pull request, record the newly tested Pi version in the README
and the changelog, and release.
