#!/bin/sh
# Create a disposable project with a real multi-milestone development task for live
# (real model) rotation tests.
#
#   tests/live/make-task.sh <dir> [plain|checkpoint]
#
# plain       no project checkpoint mechanism (pi-renew's default handoff only)
# checkpoint  AGENTS.md names PROGRESS.md as the project's checkpoint and .pi/renew.json
#             requires it, so pi-renew must reuse it instead of creating a competing record
set -eu
dir=$1
mode=${2:-plain}
threshold=${RENEW_THRESHOLD:-25k}
rm -rf "$dir"
mkdir -p "$dir/src" "$dir/test" "$dir/.pi"
cd "$dir"
git init -q
git config user.email test@example.invalid
git config user.name "pi-renew live test"

cat > package.json <<'EOF'
{ "name": "textkit", "version": "0.0.0", "type": "module", "scripts": { "test": "node --test test/" } }
EOF

cat > TASKS.md <<'EOF'
# textkit — milestones

Build a small, dependency-free text utility library in `src/textkit.js` (ES module) with tests
in `test/` using Node's built-in test runner (`node --test test/`). Do the milestones in order.
Each milestone: implement, add tests, run `node --test test/` until green, tick the box, commit
with message `M<n>: <title>`.

- [ ] M1: `wordCount(text)` — number of words (split on whitespace, ignore empty strings).
- [ ] M2: `charFrequency(text)` — `Map` of lowercase letter -> count, letters a-z only.
- [ ] M3: `topWords(text, n)` — the n most frequent lowercase words, excluding the stopwords
      the, a, an, and, or, of, to, in; ties broken alphabetically. Returns `[word, count][]`.
- [ ] M4: `slugify(text)` — lowercase, ASCII letters/digits, words joined by single hyphens, no leading/trailing hyphen.
- [ ] M5: `wrap(text, width)` — greedy word wrap to lines of at most `width` characters (a longer single word gets its own line). Returns a string joined by `\n`.
- [ ] M6: `readingTime(text, wpm = 200)` — whole minutes, rounded up, minimum 1 for non-empty text, 0 for empty.
- [ ] M7: CLI `bin/textkit.js <words|top|slug|wrap|time> <file> [arg]` printing the result; tests spawn it with `node`.
- [ ] M8: `README.md` documenting the API and CLI with one example each; full test suite green.
EOF

if [ "$mode" = checkpoint ]; then
  cat > AGENTS.md <<'EOF'
# Project instructions

- The work plan is `TASKS.md`. Work through it autonomously, milestone by milestone, without
  asking for confirmation between milestones. Make routine decisions yourself.
- `PROGRESS.md` is this project's checkpoint. After each milestone, and whenever you are asked
  to checkpoint, update it with: current milestone, completed milestones with their test results,
  decisions made, open issues, and the exact next step. Keep it short.
- Commit after each verified milestone.
EOF
  cat > PROGRESS.md <<'EOF'
# Progress

Not started.
EOF
  printf '{ "threshold": "%s", "checkpointFiles": ["PROGRESS.md"] }\n' "$threshold" > .pi/renew.json
else
  cat > AGENTS.md <<'EOF'
# Project instructions

The work plan is `TASKS.md`. Work through it autonomously, milestone by milestone, without asking
for confirmation between milestones. Make routine decisions yourself. Commit after each verified milestone.
EOF
  printf '{ "threshold": "%s" }\n' "$threshold" > .pi/renew.json
fi

git add -A
git commit -qm "task setup"
echo "$dir ($mode, threshold $threshold)"
