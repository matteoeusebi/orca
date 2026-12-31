# Docker over SSH workspace environment

The `docker-ssh` recipe in `orca.yaml` gives each workspace its own container on one Docker host.
Orca runs these scripts on the desktop that owns the checkout, so name the Docker host once per
machine. The scripts refuse any other daemon.

```sh
cd config/docker/workspace-environment
# On the Docker host itself (the name is `docker info --format '{{.Name}}'`):
./docker-ssh.mjs configure --daemon <name>
# On another machine, such as a laptop:
./docker-ssh.mjs configure --daemon <name> --ssh-host user@host

./docker-ssh.mjs build  # once per Docker host; repeat to refresh the tools and the clone
./docker-ssh.mjs auth   # sign in to Claude and Codex; needs a real terminal
```

- Settings and the SSH key live in `~/.config/orca-vm/`, never in the repo.
- The `authenticated` image holds agent sign-ins. Never push it to a registry.
- The GitHub token comes from `GH_TOKEN`, `GITHUB_TOKEN` or `gh`. It is refreshed on resume, so
  suspend and resume a workspace whose token has expired.
- To change the 12 GB and 6 CPU limits, add `"limits": { "memory": "8g", "cpus": "4" }` to
  `docker-ssh.json`.
- The clone is unauthenticated, so the repo must be public. Windows desktops are not supported.

## New bot workers on a headless Linux server

Use [the rootless worker launcher](WORKERS.md) for a dedicated environment per new task.
It shares the Docker host checks and tool image with this recipe. The desktop `auth` step and
the GitHub token handling above apply only to `docker-ssh.mjs`.
