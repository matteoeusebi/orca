import type { AgentStartupPlanInputs } from '#shared/agent-launch/startup/agent-startup-plan-inputs'

export const dockerCodexSandbox =
  process.platform === 'linux' && process.env.ORCA_DOCKER_WORKER_CODEX_SANDBOX === 'workspace-write'

// Fresh Docker workers cannot inherit permission flags, command overrides or session defaults.
export function sandboxedCodexInputs(inputs: AgentStartupPlanInputs): AgentStartupPlanInputs {
  if (inputs.agent !== 'codex' || inputs.platform !== 'linux' || inputs.isRemote) {
    throw new Error('Expected a local Linux Codex worker.')
  }
  return {
    agent: 'codex',
    platform: 'linux',
    shell: inputs.shell,
    isRemote: false,
    cmdOverrides: {},
    agentEnv: {},
    agentArgs:
      '--sandbox workspace-write --ask-for-approval never -c sandbox_workspace_write.network_access=false',
    sessionOptionsOverrideAgentArgs: false,
    suppressStartupUpdatePrompt: true
  }
}
