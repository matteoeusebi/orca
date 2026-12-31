# syntax=docker/dockerfile:1
FROM node:24-trixie

ARG PNPM_VERSION
ARG BUN_VERSION
ARG REPO_URL
ARG REPO_REF
# Only invalidates the clone layer when the branch moves.
ARG REPO_HEAD

RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli.gpg --create-dirs \
  && echo "deb [signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
  && apt-get -o Acquire::Retries=5 update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    gh jq less openssh-server ripgrep xauth xvfb \
    libasound2t64 libatk-bridge2.0-0t64 libdrm2 libgbm1 libgtk-3-0t64 libnss3 \
    libxkbcommon0 libxss1 \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
  && mkdir -p /run/sshd

RUN npm install -g "pnpm@${PNPM_VERSION}" "bun@${BUN_VERSION}" \
    @anthropic-ai/claude-code @openai/codex \
  && npm cache clean --force

COPY <<'CONFIG' /etc/ssh/sshd_config.d/orca.conf
HostKey /etc/ssh/ssh_host_ed25519_key
AllowUsers node
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
CONFIG

# Host keys are made on first start, so no two workspaces share one.
COPY --chmod=755 <<'SCRIPT' /usr/local/bin/orca-workspace-entrypoint
#!/bin/sh
set -eu
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
install -d -m 700 -o node -g node /home/node/.ssh
printf '%s\n' "${ORCA_SSH_PUBLIC_KEY:?}" > /home/node/.ssh/authorized_keys
chown node:node /home/node/.ssh/authorized_keys
chmod 600 /home/node/.ssh/authorized_keys
exec /usr/sbin/sshd -D -e
SCRIPT

RUN echo 'LANG=C.UTF-8' >> /etc/environment

USER node
WORKDIR /home/node
RUN echo "${REPO_HEAD}" \
  && git clone --filter=blob:none --branch "${REPO_REF}" "${REPO_URL}" orca \
  && cd orca && pnpm install --frozen-lockfile

USER root
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/orca-workspace-entrypoint"]
