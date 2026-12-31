# Rootless Docker workers

A coordinator on Linux can opt a project into one disposable container per new worker.
The launcher uses the existing paired-server transport (`worker-start --on`). A plain SSH
recipe result is insufficient for that command, so the container runs headless Orca directly.
Existing workers, project hooks, desktop Docker SSH and ordinary worker starts stay unchanged.

## Prepare the server

Use a trusted copy of this directory and an absolute `ORCA_CLI_COMMAND` for the coordinator's
profile. The CLI must accept `environment add --pairing-code -` (stdin) and the server must
support paired workers. The pairing code stays out of argv. An old CLI fails at pairing.
Use the local `rootless` context with cgroup v2, the user's standard Docker socket and the
daemon name in `~/.config/orca-vm/docker-ssh.json` as in the desktop recipe. Omit `sshHost`
and unset `DOCKER_HOST`. All files below are private to the server user.

Use a reviewed, credential-free image. The Dockerfile's `worker-tools` target ends before the
repository clone. Build it separately as `orca-workspace-env:worker-base` with the same
`PNPM_VERSION` and `BUN_VERSION` build args as the desktop image. An existing audited
`orca-workspace-env:base` can also be selected with `"image": "base"`. Its home is masked.
Never authorize a login snapshot or a derived image. Pin the reviewed image ID from
`docker --context rootless image inspect orca-workspace-env:worker-base --format '{{.Id}}'`.
A tag alone cannot establish provenance.

Prepare the trusted, version-matched Linux release archive from an unpacked Orca distribution
with its pinned Node runtime. Include only the release slot and that executable. Keep profiles,
agent homes, credentials, SSH keys, sockets and repositories out of the archive.

```sh
umask 077
dir="${XDG_CONFIG_HOME:-$HOME/.config}/orca-vm/workers"
mkdir -p "$dir"
# From the distribution directory, with slot set to its exact orcad-<version> directory name
runtime="runtimes/node-$(cat "$slot/.runtime-node")/bin/node"
tar --transform="s,^$slot,slot," -cf "$dir/orcad.tar" "$slot" "$runtime"
```

Create `$dir/config.json`. Each entry enables this launcher only for the named project
and selects its source branch. Remove an entry to block new creates.

```json
{
  "baseId": "sha256:<reviewed image ID>",
  "projects": { "example": "main" }
}
```

Supply `$dir/example.bundle` from a separate approved Git repository containing only safe code
and synthetic fixtures (`git bundle create "$dir/example.bundle" main`). Review all reachable
history. A branch bundle includes its ancestors. Never package a live checkout, production
data or private configuration. For a folder workspace prepare a standalone sanitized Git
fixture first. Keep sensitive project names and the allowlist outside source control.

## Run one task

From this directory on the coordinator server, run `./docker-worker.mjs create example`.
Keep the JSON receipt. Use its `id` as `$id` and its full container ID as `$container`.
Orca pairs over a random loopback port and registers the clone with a new remote repo ID.
Git origin is a local bundle. No GitHub token, host agent credentials or host mounts are passed.
The container has ordinary outbound Docker networking. Use only in a network approved for
the project's access requirements.

An operator signs in inside that one container with a distinct, least-privilege account
(e.g. `docker --context rootless exec -it "$container" codex login --device-auth`).
Do not capture the login or reuse the container. Configure a project-specific Git author
inside the container if needed. Keep publication on the host after review of the exported work.

```sh
# From the owning bot session with an existing task
./docker-worker.mjs start "$id" --from "$handle" --task "$task" --agent codex
# For an idle workspace
./docker-worker.mjs suspend "$id"
./docker-worker.mjs resume "$id"
# Only after closing the worker and saving all work
./docker-worker.mjs destroy "$id" --saved
```

Start accepts Codex or Claude. It records one launch attempt, targets the exact paired repo,
requests a new top-level worktree and skips setup. Never retry an uncertain start. Check
`orchestration worker-list` and `worker-show` from the owner. Reconcile any missing dispatch
receipt before cleanup. Do not send follow-ups to a workspace scheduled for disposal.

The read-only container runs as node with two CPUs, 4 GiB memory, 512 processes, 2 GiB home,
256 MiB temporary space and 64 MiB shared memory. Writable storage is memory-backed and
counts against the memory cap. Pause preserves it. A stop, crash or reboot can lose it.
Checkpoint important changes independently throughout the task.

Before removal, close editors and stop writers. Save ignored files, submodules, uncommitted
work and any artifacts separately. Commit every branch. Destroy checks ownership and dispatch
state, refuses dirty or detached worktrees and exports a private Git bundle before unlinking
and removing that container. Keep the receipt and backup path. Verify with `git bundle verify`
in an empty repository and review before importing. If interrupted, inspect the exact container
ID, label, pairing and task in `$dir/$id` before recovery. Never prune by name prefix.
