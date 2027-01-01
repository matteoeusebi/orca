import type { AgentStartupPlanInputs } from '#shared/agent-launch/startup/agent-startup-plan-inputs'

const linux = process.platform === 'linux'
export const dockerWorkerAgent =
  linux && process.env.ORCA_DOCKER_WORKER_CODEX_SANDBOX === 'workspace-write'
    ? 'codex'
    : linux && process.env.ORCA_DOCKER_WORKER_CLAUDE_PERMISSIONS === 'delivery-only'
      ? 'claude'
      : undefined

const deliverySettings = JSON.stringify({
  permissions: {
    disableBypassPermissionsMode: 'disable',
    defaultMode: 'dontAsk',
    allow: ['Bash(/home/node/.orca/cli/bin/orca orchestration send --from * --type worker_done *)']
  }
})

// Fresh Docker workers cannot inherit permission flags, command overrides or session defaults.
export function restrictedWorkerInputs(inputs: AgentStartupPlanInputs): AgentStartupPlanInputs {
  if (
    !dockerWorkerAgent ||
    inputs.agent !== dockerWorkerAgent ||
    inputs.platform !== 'linux' ||
    inputs.isRemote
  ) {
    throw new Error('Expected the configured local Linux worker agent.')
  }
  return {
    agent: dockerWorkerAgent,
    platform: 'linux',
    shell: inputs.shell,
    isRemote: false,
    cmdOverrides: {},
    agentEnv: {},
    agentArgs:
      dockerWorkerAgent === 'codex'
        ? '--sandbox workspace-write --ask-for-approval never -c sandbox_workspace_write.network_access=false'
        : `--tools Bash --strict-mcp-config --permission-mode dontAsk --setting-sources '' --settings '${deliverySettings}'`,
    sessionOptionsOverrideAgentArgs: false,
    suppressStartupUpdatePrompt: true
  }
}
