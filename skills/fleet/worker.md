# Run a worker

A worker is another agent on a host that takes one task and delivers a pull request. You
prepare, start and watch it from here; the user merges. `REPO` is the repository's path from
the remote home, `OWNER/REPO` its GitHub name, `SET` the secret set with the worker's GitHub
token, `BRANCH` the task's name.

1. **Check the host.** `fleet doctor HOST --worker --json`. On a managed host it also makes one
   read-only identity call to the cloud account and can exit nonzero for that alone. Decide on
   `workerReady` only: in `data`, or in `error.details.report` on failure. A failed account check
   is the user's to fix and does not block a worker. Done when `workerReady` is true; otherwise
   hand the failed worker checks' remedies to the user and stop.
2. **Write the brief.** In a temporary directory outside any repository (`D=$(mktemp -d)`), write
   `$D/brief.md`: the task; the rules (offline only, stay in scope, the checks that must pass);
   how to finish: commit without `.task.md`, push with `git push -u origin BRANCH`, open the pull
   request, print its URL.
3. **Start the worker.** `fleet worker start HOST --repo REPO --branch BRANCH --brief "$D/brief.md" --secrets SET --json`,
   adding `--install 'COMMAND'` for the project's install step, `--agent codex|pi` to use another of
   the agents step 1 found (`workerAgents`) than the default, `claude`, and `--base REF` when
   the base is not `origin/main`. It reruns step 1's checks, fetches, creates the worktree
   `work/BRANCH` on a new branch, writes the brief to `.task.md` there, opens a session named
   `BRANCH` with the secrets and types the agent's launch line, which `data.launch` shows. `BRANCH` uses lowercase letters,
   digits and hyphens. Needs a tmux host for `--secrets`. Done when it exits 0 with
   `data.sessionId`. Exit 4 means a branch, worktree or session of that name exists and nothing
   changed: pick another `BRANCH` or clean the old one up (step 7). On any other failure after
   the worktree exists, run the commands in `error.details.cleanup` before retrying.
4. **Check the agent started.** `fleet read HOST --session BRANCH --lines 40 --json`. If the agent
   asks whether to trust the folder, answer with `fleet send HOST --session BRANCH --key enter --json`.
   Done when it shows the agent working on the task.
5. **Watch** through `fleet read` alone. This waits up to ten minutes for the pull request, then shows the screen:
   ```sh
   for i in $(seq 10); do
     [ -n "$(gh pr list -R OWNER/REPO --head BRANCH --json number --jq '.[].number')" ] && break
     sleep 60
   done; fleet read HOST --session BRANCH --lines 40 --json
   ```
   Run it again while the agent is working. If it stops to ask something, answer or ask the user.
   On an idle screen, text after the prompt marker is the agent's own suggestion: leave it
   unsent. Done when the pull request exists and the screen shows the agent's idle prompt: its
   input box waiting for the next message, with no work in progress.
6. **Review and report.** `gh pr diff NUMBER -R OWNER/REPO`. Run the project's checks here, not
   on the host: in a local clone, `git fetch origin BRANCH`, then
   `git worktree add --detach "$(mktemp -d)/BRANCH" FETCH_HEAD`, run them there, remove that
   worktree and report with the pull request's URL. Done when the user has your report; they merge.
7. **Clean up after the merge.** `fleet close HOST --session BRANCH --yes`, then
   `fleet exec HOST --cwd REPO -- sh -c 'git worktree remove "$HOME/work/BRANCH"'`. Done when both exit 0.

Limits: one task per session and branch. A worker's brief is offline work, and its secrets are
the sets you name: a GitHub token, never cloud credentials. Anything live (SSH to other hosts,
AWS) stays with you and the user.
