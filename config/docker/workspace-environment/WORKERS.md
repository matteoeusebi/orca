# Rootless Docker workers

A coordinator on Linux can opt a project into one disposable container per new worker.
The launcher uses the existing paired-server transport (`worker-start --on`). A plain SSH
recipe result is insufficient for that command, so the container runs headless Orca directly.
The launcher leaves active containers, project hooks, desktop Docker SSH and ordinary
worker starts alone. It refuses to start or resume workers lacking verified isolation.

## Prepare the server

Keep the six launcher modules together from one trusted revision (`docker-worker.mjs`,
`docker-host.mjs`, `worker-project.mjs`, `worker-network.mjs`, `worker-slot.mjs` and `worker-recovery.mjs`). Set an absolute `ORCA_CLI_COMMAND` for the coordinator's profile.
The CLI must accept `environment add --pairing-code -` (stdin) and the server must
support paired workers. The pairing code stays out of argv. Use a separate, digest-pinned CLI without replacing the installed command.
Preflight checks its local `environment add --help` for the stdin option. Review CLI provenance
before validation, since a matching executable runs during this check.
Use the local `rootless` context with cgroup v2, the user's standard Docker socket and the
daemon name in `~/.config/orca-vm/docker-ssh.json` as in the desktop recipe. Omit `sshHost`
and unset `DOCKER_HOST`. All files below are private to the server user.

Use a reviewed, credential-free image. The Dockerfile's `worker-tools` target ends before the
repository clone. Build it separately as `orca-workspace-env:worker-base` with the same
`PNPM_VERSION` and `BUN_VERSION` build args as the desktop image. The worker base must contain no checkout.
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

Supply `$dir/example.bundle` from a separate approved Git repository containing only safe code
and synthetic fixtures (`git bundle create "$dir/example.bundle" main`). Review all reachable
history. A branch bundle includes its ancestors. Never package a live checkout, production
data or private configuration. For a folder workspace prepare a standalone sanitized Git
fixture first. Keep sensitive project names and the allowlist outside source control.

## Prepare a separate project for a bot

Give the bot its own private `XDG_CONFIG_HOME` and a single object entry in `$dir/config.json`.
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
      "bundleSha256": null,
      "egress": null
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
local rootless host, pinned image, file hashes, branch, profile and egress controls without
starting a container, contacting Orca or signing in. Exit 2 lists blockers in JSON.
Exit 1 indicates an invalid configuration or host failure. Exit 0 covers static preflight
only. Check coordinator reachability, available resources, toolchain and account separately.

| Size     | CPUs | RAM and swap cap |  Home | Temporary | Processes |
| -------- | ---: | ---------------: | ----: | --------: | --------: |
| small    |    1 |            2 GiB | 1 GiB |   128 MiB |       256 |
| standard |    2 |            4 GiB | 2 GiB |   256 MiB |       512 |

Both sizes allow 64 MiB shared memory. The caps apply per container. Check capacity for the worker,
coordinator, relay and persistent checkpoints before every launch. The launcher allows
one occupied worker slot across profiles sharing the server’s rootless UID and daemon.
Creation, recovery, start and resume take an atomic lock under the UID's runtime directory,
then check all containers labelled `orca.worker.approval`. Even a created or paused
container reserves the slot. Exited workers cannot run and require separate reconciliation.
Inventory errors and stale locks block launches. After interruption review all receipts,
queues, processes and containers before manually clearing a confirmed stale lock. Use
one daemon and this launcher for every profile. Other UIDs and direct Docker commands
are outside this control.
Use independently authorized accounts.
After approval, select `codex` or `claude`, pin the bundle digest, set `enabled` to true,
and validate again. Use the same profile for the commands below. The launcher checks
the transferred bytes before extraction and binds the container to its configuration.
Changing the configuration blocks start, resume and recovery under the changed settings.
Keep the original CLI and coordinator available to save work before rotating approvals.

## Require a restricted network

A null or missing `egress` blocks creation, including recovery. Branch-only legacy
profiles cannot create workers. Legacy containers can still be checkpointed, suspended
and saved for removal. Use a new isolated configuration for subsequent work. Validation
reports `egress-unconfigured` or `egress-unverified` when the required infrastructure is
absent, incomplete or in use. There is no fallback to the default Docker bridge.

A deployment operator must provide the following infrastructure independently. This
launcher never provisions networks, relays, firewall rules or host services. Set
`egress` inside the project entry only after verifying the destination policy.

```json
{
  "networkId": "<full Docker network ID>",
  "relayId": "<full relay container ID>",
  "workerIp": "<reserved worker IPv4 address>",
  "relayIp": "<relay IPv4 address on the isolated bridge>",
  "relayImageId": "sha256:<reviewed relay image ID>",
  "policySha256": "<digest of the reviewed destination policy>"
}
```

- Reserve one local IPv4 Docker bridge per worker and relay. It must be internal with
  `com.docker.network.bridge.gateway_mode_ipv4=isolated` and IPv6 disabled. Label both
  network and relay `orca.worker.project=<project key>`. The relay must be its only
  member before creation. Docker must support isolated gateway mode.
- The worker publishes no port and has only that network, loopback DNS configuration,
  no default IPv4 route and no host mounts. It receives proxy variables pointing to the
  relay's internal IP on port 3128. Clients that ignore them may fail to connect.
- The trusted relay forwards its single host loopback binding on container TCP 6768
  to the pinned worker IPv4 address on port 6768 on the isolated bridge. Its internal proxy must enforce the reviewed
  per-project allowlist and deny everything else, including private and metadata routes.
  Keep the relay read-only and unprivileged with no mounts. Its Docker health check must
  be the exec form `["CMD","/usr/local/bin/orca-egress-check","--policy-sha256","<digest>"]`.
  Only report healthy while the live rules match the digest and denial checks succeed.
- Independently audit the relay implementation and test allowed and denied destinations
  before enabling a project. The launcher checks the pinned identity, exact health
  command, healthy status, network membership and loopback binding. It relies on that
  trusted health check for the policy inside the relay. The relay must fail closed on
  policy loss during a task. The launcher rechecks at lifecycle transitions and does
  not continuously supervise the daemon or modify networks.

## Prepare and independently review a relay

The project stays disabled with `egress: null` until review. Keep the policy and generated
build directory private. Use separate, non-overlapping address ranges per project.
This example is restricted to a disposable offline test with both bridges internal.
The documentation range on the second bridge permits only synthetic `.test` names
mapped to that range. The fake server also acts as the authorized ingress client.

```json
{
  "project": "example",
  "workerIp": "172.30.221.3",
  "insideIp": "172.30.221.2",
  "outsideIp": "192.0.2.2",
  "ingressIp": "192.0.2.3",
  "destinations": [{ "host": "approved.test", "ip": "192.0.2.3" }]
}
```

1. Review the local credential-free Node 24 image with user `node`, shell and
   `/usr/local/bin/node`. From this directory use
   `node prepare-relay.mjs "$policy" "$baseImageId" "$newDirectory"`. The command
   validates a nonempty policy and creates a new context without running Docker.
   Verify the reported SHA-256 against the exact policy bytes. Review the two relay
   modules and Dockerfile, then build only this context on the rootless daemon with
   network disabled and no pulls. Record the immutable result ID. Never publish the image.
2. With no host ports, mount points or external routes, provision two isolated test
   bridges as above. Attach a fake TCP responder on 6768 only to the worker side and
   another on 443 only to the second bridge. Attach the relay at its two fixed addresses.
   Run it as `node` with its original entrypoint, no restart, no capabilities, read-only
   root, no new privileges and explicit CPU, RAM, swap and PID caps. Check its health
   with the real digest and require failure with a different digest.
3. From the worker send `CONNECT approved.test:443 HTTP/1.1` with matching `Host`
   to the inside address on 3128 and verify a synthetic payload after status 200.
   Expect 403 for a different hostname, subdomain, IP literal, port, mismatched Host
   or ordinary HTTP. Verify direct access to the second responder fails, including
   after stopping the relay. Verify only the authorized source reaches the worker
   via outside port 6768. With no loopback binding the launcher must reject this fixture.
   Remove only the test resources after review.
4. For a real policy use distinct private IPv4 addresses for both interfaces, worker
   and ingress source. Independently confirm the actual source address seen for
   loopback forwarding on this rootless daemon. Require a dedicated second bridge,
   a single host binding on 127.0.0.1 and no other path to the worker. Confirm Docker
   DNS cannot forward external queries on the isolated worker network. Recheck
   the effective routing, binding and absence of additional peers or host services.
5. Approve only exact lowercase hostnames with individually reviewed, dedicated
   public IPv4 pins on TCP 443. The proxy uses no DNS and checks CONNECT authority
   and Host. It tunnels bytes and cannot enforce TLS server name, account, URL or
   payload. A shared IP can serve multiple tenants. If address-level restriction
   is insufficient, keep the profile disabled. Rebuild and review when pins change.
   Validate the client’s proxy behavior and pairing path separately before any login.
6. Have an independent reviewer match the project label, immutable image, container,
   network, addresses, CLI, runtime, bundle and policy hashes. Record evidence privately
   and resolve outstanding queue or capacity questions. Only with separate authorization
   configure the dedicated coordinator, set the reviewed egress fields and enable
   one project. Validate again. The owner performs guided, project-specific sign-in
   only in that new worker. Keep all other projects disabled.

## Run one task

From this directory on the coordinator server, run `./docker-worker.mjs create example`.
Keep the JSON receipt. Use its `id` as `$id` and its full container ID as `$container`.
Orca pairs through the relay’s loopback binding and registers the clone with a new remote repo ID.
Git origin is a local bundle. No GitHub token, host agent credentials or host mounts are passed.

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
