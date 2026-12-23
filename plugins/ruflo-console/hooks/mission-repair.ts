/** Human-requested repair of a failed task. A worker verdict is never a pass for the person's gates. */
import { plain } from './data/parse'
import { checkLimit, LONG_TEXT_MAX } from './full-text'
import type { Host } from './host'
import { record } from './mission-control'
import { capOf } from './mission-guard'
import { mcOf, saveLedger } from './mission-ledger'
import { parseLoop } from './mission-loop'
import { blocksGuidance, screenText } from './mission-options'
import type { LedgerTask, MissionRecord } from './mission-types'
import type { Runner } from './runner'
import { hasSecret } from './screen'
import { settingsOf } from './settings'
import type { State } from './state'

const running = new WeakSet<State>()
export const repairing = (state: State): boolean => running.has(state)
const VERSION = 'throng 0.6.0'
const STATUS = ['git', 'status', '--porcelain', '--untracked-files=normal']
const VERSION_ARGS = ['throng', '--version']

type Repair = { status: 'verified' | 'unverified' | 'error'; note: string }
const unknown: Repair = { status: 'error', note: 'No conclusive Throng result. Inspect git status and run the gates again.' }

/** Only the terminal result counts. Never persist a model response, stderr, tool output or a raw session transcript. */
export function repairVerdict(exitCode: number | null | undefined, stdout: string): Repair {
  try {
    const result = JSON.parse(stdout.trimEnd().split('\n').at(-1) ?? '')
    const v = result?.verdict

    if (result?.type !== 'result' || result.exit_code !== exitCode || v?.schema !== 'throng.verdict/1' || v.exit_code !== exitCode) return unknown
    if (v.worker?.kind !== 'claude-code' || v.worker.apply_policy !== 'verified') return unknown

    if (exitCode === 3 && v.applied === false && v.worker.applied === false && ['not_verified', 'unchecked_change', 'no_change'].includes(v.outcome)) {
      return { status: 'unverified', note: 'No verified repair applied. Inspect the failing check or set [check.test] in throng.toml.' }
    }

    if (exitCode !== 0 || v.outcome !== 'verified_change' || v.applied !== true || v.worker.applied !== true) return unknown
    if (v.checks?.ran !== true || v.checks.failed !== 0 || !Number.isSafeInteger(v.checks.passed) || v.checks.passed < 1) return unknown
    if (v.evidence !== 'proof' && v.evidence !== 'existing_tests') return unknown

    const evidence = v.evidence === 'proof' ? 'including independent proof' : 'existing checks only'

    return { status: 'verified', note: `Throng applied a verified change (${v.checks.passed} passed, ${evidence}). Review the diff and rerun the mission gates.` }
  } catch {
    return unknown
  }
}

function goal(mission: MissionRecord, task: LedgerTask): string {
  // Never feed gate output or argv (possibly secrets or instructions from a test) to the worker.
  return plain(`Repair the failed task without weakening tests or gates. Goal: ${mission.objective}. Task: ${task.title}. Requirement: ${task.requirement}`, Infinity)
}

export function offerRepair(state: State, host: Host, runner: Runner, mission: MissionRecord, task: LedgerTask, current: () => boolean): void {
  const mc = mcOf(state)
  const say = (ok: boolean, detail: string) => {
    mc.last = { label: 'Throng repair', ok, detail }
    host.invalidate()
  }
  const prompt = goal(mission, task)
  const limit = checkLimit(prompt, LONG_TEXT_MAX, 'the repair prompt')

  if (!limit.ok) return say(false, limit.message)
  const { claudeModel, budgetUsd, loopGates } = settingsOf(state).ai
  const argv = ['throng', '-p', '-', '--worker', 'claude-code', '--model', `claude-code/${claudeModel === 'default' ? 'sonnet' : claudeModel}`, '--mode', 'verified', '--apply', 'verified', '--budget', String(budgetUsd), '--json']
  const cwd = state.cwd
  const latest = mission.events.at(-1)?.seq
  const refusal = (): string | null => {
    if (!state.isInteractive || state.control.viaModel) return 'Only a person in the console can start a repair.'
    if (mission.auto || state.turnActive || parseLoop(mission.loop)?.status === 'armed') return 'Wait for an idle session and stop auto-run and loops before repair.'
    if (capOf(state) !== null) return 'This external worker cannot enforce a mission spend cap.'
    if (state.cwd !== cwd || !current() || mission.events.at(-1)?.seq !== latest || goal(mission, task) !== prompt) return 'The task or its evidence changed. Review it again.'
    const ai = settingsOf(state).ai

    if (ai.claudeModel !== claudeModel || ai.budgetUsd !== budgetUsd || ai.loopGates !== loopGates) return 'The settings changed. Ask again.'
    if (hasSecret(prompt)) return 'Remove secrets from the mission before repair.'

    return null
  }
  const why = refusal()

  if (why !== null || repairing(state)) return say(false, why ?? 'A repair is running.')

  runner.ask({
    label: `Repair ${plain(task.id, 40)} with Throng and Claude Code`,
    scope: 'controls',
    declared: 'spend',
    args: [],
    shows: `${VERSION_ARGS.join(' ')} · ${STATUS.join(' ')} · ${argv.join(' ')} · stdin: ${prompt}`,
    expect: 'a separate repair verdict in Evidence. Run the gates again to verify the task.',
    note: 'COSTS MONEY or plan usage. Uses the configured AIDefence screen when enabled. Sends the displayed task and project context to Claude. Runs code and edits this trusted checkout in place. Use a clean, exclusive worktree. Budget is checked between rounds and can be exceeded. Interruption can leave edits.',
    run: async () => {
      const blocked = refusal()

      if (blocked !== null || repairing(state)) return say(false, blocked ?? 'A repair is running.')

      running.add(state)
      say(true, 'Checking setup for verified repair…')
      try {
        const version = await host.run(VERSION_ARGS, 10_000).catch(() => null)

        if (version?.exitCode !== 0 || version.stdout.trim() !== VERSION) return say(false, 'Install Throng 0.6.0 on PATH. See the free setup link under Verify.')
        if (mc.isScreenOn && blocksGuidance(await screenText(state, host, prompt))) return say(false, 'AIDefence blocked the repair prompt.')

        const tree = await host.run(STATUS, 15_000).catch(() => null)

        if (tree?.exitCode !== 0 || tree.stdout.trim() !== '') return say(false, 'Use a clean Git worktree for repair. Commit or isolate your edits first.')
        const changed = refusal()

        if (changed !== null) return say(false, changed)

        say(true, 'Running Throng with Claude Code. Keep the checkout idle.')
        const result = await host.run(argv, 15 * 60_000, prompt).catch(() => null)
        const verdict = result === null ? unknown : repairVerdict(result.exitCode, result.stdout)

        record(mission, { type: 'evidence.repair', taskId: task.id, evidenceRef: 'throng:0.6.0', ...verdict })
        saveLedger(state, host)
        say(verdict.status === 'verified', verdict.note)
      } finally {
        running.delete(state)
        host.invalidate()
      }
    },
  }, 'no failed task')
}
