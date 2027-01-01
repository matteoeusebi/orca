# Rootless Docker workers

A coordinator on Linux can opt a project into one disposable container per new worker.
The launcher uses the existing paired-server transport (`worker-start --on`). A plain SSH
recipe result is insufficient for that command, so the container runs headless Orca directly.
Existing workers, project hooks, desktop Docker SSH and ordinary worker starts stay unchanged.

## Prepare the server

Keep `docker-worker.mjs`, `docker-host.mjs`, `worker-project.mjs` and `worker-recovery.mjs`
together from the same trusted revision. Set an absolute `ORCA_CLI_COMMAND` for the coordinator's profile.
The CLI must accept `environment add --pairing-code -` (stdin) and the server must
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

## Prepare a separate project for a bot

The branch string above retains the original behavior. For an isolated project, give the
bot its own private `XDG_CONFIG_HOME` and a single object entry in `$dir/config.json`.
Keep the coordinator, approvals, receipts and bundles separate for each project.

```json
{
  "baseId": "sha256:<reviewed image ID>",
  "image": "worker-base",
  "projects": {
    "example": {
      "branch": "main",
      "enabled": false,
      "agent": null,
      "size": "small",
      "cliSha256": "<approved CLI digest>",
      "runtimeSha256": "<approved release digest>",
      "bundleSha256": null
    }
  }
}
```

Use lowercase 64-digit SHA-256 values without a prefix for the three files. The bundle
pin can be null during preparation. A disabled project may pin a candidate for validation
before owner review. Set `ORCA_USER_DATA_PATH`
to the absolute `$dir/coordinator` path. Provision a dedicated coordinator there separately
with a private directory (mode 0700, no symlinks). Its bot must own the task and handle.
Unset any inherited remote selectors, pairing codes and conflicting `ORCA_USER_DATA`.
Use a clean launch environment. Directories under one Unix account separate state but
do not isolate mutually untrusted operators.

Run `./docker-worker.mjs validate example` from the launcher directory. This inspects the
local rootless host, pinned image, file hashes, branch and profile directory without
starting a container, contacting Orca or signing in. Exit 2 lists blockers in JSON.
Exit 1 indicates an invalid configuration or host failure. Exit 0 covers static preflight
only. Check coordinator reachability, available resources, toolchain and account separately.

| Size                   | CPUs | RAM and swap cap |  Home | Temporary | Processes |
| ---------------------- | ---: | ---------------: | ----: | --------: | --------: |
| small                  |    1 |            2 GiB | 1 GiB |   128 MiB |       256 |
| standard (also legacy) |    2 |            4 GiB | 2 GiB |   256 MiB |       512 |

Both sizes allow 64 MiB shared memory. The caps apply per container. Check aggregate
capacity before allowing simultaneous launches. Use independently authorized accounts.
After approval, select `codex` or `claude`, pin the bundle digest, set `enabled` to true,
and validate again. Use the same profile for the commands below. The launcher checks
the transferred bytes before extraction and binds the container to its configuration.
Changing the configuration blocks start, resume and recovery under the changed settings.
Keep the original CLI and coordinator available to save work before rotating approvals.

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

The standard read-only container runs as node with two CPUs, 4 GiB memory, 512 processes, 2 GiB home,
256 MiB temporary space and 64 MiB shared memory. Writable storage is memory-backed and
counts against the memory cap. Pause preserves it. A stop, crash or reboot can lose it.
Checkpoint important changes independently throughout the task.

Before removal, close editors and stop writers. Save ignored files, submodules, uncommitted
work and any artifacts separately. Commit every branch. Destroy checks ownership and dispatch
state, refuses dirty or detached worktrees and exports a private Git bundle before unlinking
and removing that container. Keep the receipt and backup path. Verify with `git bundle verify`
in an empty repository and review before importing. If interrupted, inspect the exact container
ID, label, pairing and task in `$dir/$id` before recovery. Never prune by name prefix.

## Recover an exited worker

`resume` only unpauses a paused container. Never start an exited container. Its volatile
home held the release, checkout and agent profile. Its Docker metadata can survive their loss.

While the worker is running, quiesce writers and commit all branches. Run
`./docker-worker.mjs checkpoint "$id"` to save a new private bundle without removing the
worker. Keep the receipt and SHA-256 separately. Review the saved history before reuse.
Only committed branch content can be reconstructed this way. Preserve other artifacts
separately. Never save a home, login, runtime profile or pending queue as recovery input.

1. Keep the original receipt, pairing and stopped container. Check the exact project,
   approvals and independently trusted SHA-256 values for the release and selected bundle.
   An archive checksum computed after a failure alone cannot establish provenance.
2. Keep the dedicated coordinator idle throughout recovery. Reconcile all launch attempts,
   follow-ups, external queues and scheduled work before setting `--queue-reviewed`.
   Use its local CLI profile from an unbound shell. The launcher checks worker inventory
   across all Runs and reads each Run's tasks. Unreadable, scoped, paginated, stale remote
   or unsettled state blocks replacement. The check captures one snapshot and cannot
   lock a scheduler.
   Stop for manual reconciliation if the original coordinator is unavailable.
3. For an unused worker without checkpoints, supply the approved project bundle digest.
   Older receipts need an explicit `--project`. If a checkpoint exists or a task was
   recorded, use the second form with the reviewed checkpoint's own digest and branch.

```sh
# Choose one form only
./docker-worker.mjs recover "$id" --project example --queue-reviewed \
  --runtime-sha256 "$release_sha" --bundle-sha256 "$project_sha"

# checkpoint is the filename under $dir/$id, including the .bundle suffix
./docker-worker.mjs recover "$id" --project example --queue-reviewed \
  --runtime-sha256 "$release_sha" --bundle-sha256 "$checkpoint_sha" \
  --checkpoint "$checkpoint" --branch "$branch"
```

The launcher validates both inputs in a separate container before extracting the release
and checking Git objects. It restores local branches and tags, pairs a fresh runtime and
returns a new receipt with `loginRequired: true`. The old receipt records the replacement
ID. A source lock and Docker label also guard against repeating interrupted recoveries.
Inspect a leftover lock or replacement manually. Never discard an ambiguous receipt.

Check the new ID, repo and commit before directing anything at it. Obtain explicit owner
approval for a dedicated interactive sign-in in that container. Update any owner-side
references to the new receipt separately. Recovery never starts a task or retries a dispatch.
