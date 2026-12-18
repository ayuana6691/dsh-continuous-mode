import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  isHumanMessageEvent, requestStart, reviewContext, sessionEventsOf, reviewerTurnOutcome,
  parseReviewVerdict, reworkObjectiveFor, restrictReviewer, pendingVerification, unproductiveReply,
} from './evidence.js'

let configSchema
try {
  const schemastery = await import('@deepseek-ai/schemastery')
  configSchema = schemastery.default ?? schemastery
} catch {
  // Plain Node unit tests do not ship the DSH runtime's schema package.
}

export const name = 'dsh-continuous-mode'
export const inject = ['agents', 'goals', 'agentTeams', 'systemPrompt', 'webServer', 'tools']
export const Config = configSchema?.object
  ? configSchema.object({
      autoEnable: configSchema.boolean()
        .default(false)
        .description('允许 AI 自主选择：复杂任务中可自行开启持续模式；关闭时只有你能手动开启。')
        .volatile(),
      maxIterations: configSchema.number()
        .default(48)
        .description('持续质量模式允许的整改轮次上限；每次独立复核未通过并启动新一轮整改计一次。')
        .volatile(),
      maxWallMinutes: configSchema.number()
        .default(1440)
        .description('单次持续质量模式的最长墙钟时间（分钟），到时在进行中的工作结束后交还控制权。')
        .volatile(),
      maxTotalRounds: configSchema.number()
        .default(1024)
        .description('跨整改目标累计的自动工作轮次上限，达到后不再开启新一轮。')
        .volatile(),
      maxReviewFailures: configSchema.number()
        .default(3)
        .description('独立复核 Agent 不可用或未返回有效裁决时的最大尝试次数；耗尽后安全关闭，不把未复核当作通过。')
        .volatile(),
      reviewTimeoutMinutes: configSchema.number()
        .default(20)
        .description('单次独立复核的最长等待时间（分钟），超时按复核失败重试。')
        .volatile(),
    })
  : undefined

const API_PREFIX = '/continuous-mode/api-v2'
const MAX_BODY_BYTES = 16 * 1024
const STATE_VERSION = 1
const COMPANION_PACKAGE = 'dsh-task-reliability'
const COMPANION_MIN_VERSION = '0.4.15'
const WORK_PHASE = 'work'
const AUDIT_PHASE = 'audit'
const AUTO_ENABLE_TOOL = 'continuous_mode_enable'
const REST_TOOL = 'continuous_mode_rest'
const NATIVE_REVIEW_LIMITS = Object.freeze({
  maxIterations: 48,
  maxWallMinutes: 1440,
  maxTotalRounds: 1024,
  maxReviewFailures: 3,
  reviewTimeoutMs: 20 * 60 * 1000,
  reviewRetryDelayMs: 1200,
})

function objectiveDigest(objective) {
  return createHash('sha256').update(objective, 'utf8').digest('hex').slice(0, 32)
}

function boundedInteger(value, fallback, min, max) {
  let raw = value
  if (typeof raw === 'function') raw = raw()
  else if (raw && typeof raw === 'object' && typeof raw.get === 'function') raw = raw.get()
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.floor(raw)))
}

function versionTuple(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? '').trim())
  return match ? match.slice(1).map(Number) : null
}

function versionAtLeast(value, minimum) {
  const have = versionTuple(value)
  const need = versionTuple(minimum)
  if (!have || !need) return false
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== need[index]) return have[index] > need[index]
  }
  return true
}

const AUTO_ENABLE_POLICY = [
  '## Persistent quality mode is available on demand (currently OFF)',
  '',
  'For this direct human request, decide whether the task genuinely needs sustained, multi-round quality work. If it does, you may turn Persistent quality mode ON yourself by calling the native `continuous_mode_enable` tool exactly once, with an outcome-focused objective you author. That also enables native Agent Teams collaboration for the session. Otherwise leave it OFF and answer normally.',
  '',
  '- Good fit: a substantial build, redesign, refactor, migration, debugging investigation, visual or document deliverable, or deep research/planning task that needs multiple concrete work cycles, real verification and refinement to reach a high bar.',
  '- Bad fit: casual chat, a quick factual question, explanation, translation, tiny edit, one-shot command, status lookup, simple clarification, or a task already completed in this turn. Never enable it just because a message is long or contains strong wording.',
  '- Never call `continuous_mode_enable` from a subagent or to create a goal for another session. Never enable it after the user switched it OFF manually in this session.',
  '- When it is a good fit, call `continuous_mode_enable` before the substantive work and do not also call `create_goal` yourself: the tool enables the switch and creates the single native goal from the objective you pass. Then continue useful work in this same turn.',
  '- The objective must state the durable outcome, important constraints and what a high-quality finished result means. Do not paste a vague or generic objective.',
].join('\n')

const TEAM_COLLAB_POLICY = '- Native Agent Teams collaboration is part of Persistent mode and remains ON for this session. For substantial work, use the shared team task board: record concrete deliverables, ownership, dependencies, write scopes and acceptance criteria; give independent review or verification items to fresh-context subagents, ask them to return evidence-backed findings, then track fixes and re-checks to completion. The root agent remains accountable for the final result. Do not create subagents or tasks merely for ceremony; small work can be done directly.'

const SETUP_POLICY = [
  '## Persistent quality mode — autonomous objective setup (ON, no goal yet)',
  '',
  'The user explicitly enabled Persistent quality mode, but there is no managed native goal yet. The plugin intentionally does not turn each user sentence into a goal. You decide whether sustained work is wanted and author the goal yourself.',
  '',
  '- During this direct human turn, read the recent conversation and the user\'s latest input as a whole. Infer the real durable outcome, constraints, quality bar and what "finished" should mean. When the user is asking for substantive work, use the native create_goal tool before ending this turn to create exactly ONE goal.',
  '- Write the objective in your own words as a clear, outcome-focused brief that captures the real intent and the quality expected. Do not copy the raw user message, do not turn an aside or clarification into a goal, and do not write a generic meta-goal such as "set a goal" or "do your best".',
  '- If the message is only casual conversation or a quick informational question, do not create a goal; answer it normally and leave Persistent mode ON, waiting. If a work request is too underspecified to define a sensible outcome, ask a focused clarifying question instead of inventing a goal.',
  '- Once you create the goal, the native goal round driver automatically sends another work round whenever the agent becomes idle, provided the goal stays active and armed. Each round is another deep-work cycle.',
  '- Work from evidence. Read the relevant implementation and artifacts before changing them, build an explicit acceptance checklist, and check assumptions against the live workspace rather than earlier narration.',
  '- Optimize for depth, not volume. Trace root causes, cover important edge cases and interactions, keep changes focused, verify each meaningful change with real checks, and inspect the resulting behavior and output rather than trusting tool success alone.',
  '- A first working version is only a checkpoint. Before finishing, critically review the whole result, actively look for omissions, weak details, regressions, rough edges and unverified claims, and fix what you find. Keep making progress across rounds while substantive improvements remain.',
  '- Do not complete the goal just because basic checks pass, a subtask works, or the turn is getting long. Complete only when every requirement is met, verification is fresh, and no material improvement remains worth doing. Completing the goal does not switch the mode off: it hands the actual artifacts to a brand-new independent reviewer, whose evidence-backed verdict decides whether another rework goal is needed.',
  '- Equally, do not manufacture busywork, churn files, or prolong the goal after the quality bar is genuinely met. When the work meets that standard, mark the goal complete so the refinement audit can begin.',
  TEAM_COLLAB_POLICY,
  '- If a concrete blocker genuinely prevents useful progress, follow the goal tool policy and report it accurately. Stop conditions remain authoritative: an explicit user abort, model error, blocked goal or paused goal turns the switch off.',
  '- The switch is controlled only by the user. Never call update_goal solely to turn persistent mode on or off.',
].join('\n')

const CONTINUOUS_POLICY = [
  '## Persistent quality mode — deep work phase (active)',
  '',
  'The user explicitly enabled Persistent quality mode: a quality-first commitment to spend more reasoning and working time getting the details right, not merely to finish quickly. A native DSH goal is active and the built-in goal round driver sends another work round whenever the agent becomes idle. Each round is another work cycle. When you finish, a fresh-context independent reviewer—not your own completion report—decides whether the result is genuinely done.',
  '',
  '- Your objective is the durable outcome you are responsible for fulfilling. Take concrete, useful actions with tools each round instead of merely describing a plan, repeating finished work, or asking the user to say "continue".',
  '- Keep a compact working checklist of open outcomes, the strongest remaining risk, and the evidence already obtained. Resume the most valuable unfinished item after a side question, steering message or context compaction. Answer a status question briefly and continue in the same turn. Respect a change of scope or an explicit stop immediately.',
  '- For each improvement, inspect the actual result, pick a measurable weakness, change it and repeat the same check. Compare before/after renders and exercise the interaction for visual work; check representative inputs, failure paths and regressions for code. If the same approach fails twice, change the approach. Preserve the best verified result. Report concrete evidence and outstanding limitations.',
  '- When the user asks to monitor a condition, use continuous_mode_rest between checks if available. First finish independent work. Specify what to check next, how to react and when to stop. Never rest to simulate effort, bypass a pause or avoid a task you can advance now. Normal permissions apply.',
  '- Work from evidence. Read the relevant implementation and artifacts before changing them, build an explicit acceptance checklist, and check assumptions against the live workspace rather than earlier narration.',
  '- Optimize for depth, not volume. Trace root causes, cover important edge cases and interactions, keep changes focused, verify each meaningful change with real checks, and inspect the resulting behavior and output rather than trusting tool success alone.',
  '- A first working version is only a checkpoint. Before finishing, critically review the whole result, actively look for omissions, weak details, regressions, rough edges and unverified claims, and fix what you find. Keep making progress across rounds while substantive improvements remain.',
  '- Do not complete the goal just because basic checks pass, a subtask works, or the turn is getting long. Complete only when every requirement is met, verification is fresh, and no material improvement remains worth doing. Completion freezes the goal. An independent reviewer will inspect the real workspace and issue a PASS, REVISE, or BLOCKED verdict. Only PASS is acceptance; REVISE creates a new rework goal carrying concrete defects back to you.',
  '- Equally, do not manufacture busywork, churn files, or prolong the goal after the quality bar is genuinely met. When the work meets that standard, mark the work goal complete and leave an evidence-backed final report—the artifacts and checks remain the authority, not the wording of your report.',
  TEAM_COLLAB_POLICY,
  '- Ordinary user messages during this goal are feedback, new evidence, constraints or mid-course corrections. Treat them as part of the current work; do not rewrite or replace the objective merely because a new message arrived. Carry the relevant instructions into the current work and following rounds.',
  '- Only when the user clearly replaces the desired outcome or materially redirects the goal should you update the objective yourself. Do this only during a direct human turn with the native update_goal action "edit", reframing it as a clear outcome-focused objective in your own words. Never rewrite it just to echo every sentence or record minor feedback. Automatic goal rounds cannot edit the objective; keep working toward the current one.',
  '- If a concrete blocker genuinely prevents useful progress, follow the goal tool policy and report it accurately. Stop conditions remain authoritative: an explicit user abort, model error, blocked goal or paused goal turns the switch off.',
  '- The switch is controlled only by the user. Never call update_goal solely to turn persistent mode on or off.',
].join('\n')

const REVIEW_GATE_POLICY = [
  '## Persistent quality mode — independent verification in progress',
  '',
  'Your latest work goal is complete and frozen. A brand-new, fresh-context reviewer is now inspecting the actual artifacts and evidence. Your own completion claim is not acceptance.',
  '- Do not create another goal, rewrite the objective, declare victory, or continue polishing preemptively while this verdict is pending.',
  '- A PASS verdict ends Persistent quality mode. A REVISE verdict creates a new rework goal and returns the concrete findings to you for evidence-backed fixes and re-verification.',
  '- Any new user message is a binding constraint. It marks this review snapshot stale, so even a PASS cannot end the mode until the new request has been incorporated and checked.',
].join('\n')

function busy(agent) {
  return (agent.status != null && agent.status !== 'idle')
    || Boolean(agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length)
}

function totalRounds(rec, goal) {
  const current = goal && goal.id === rec.goalId && rec.lastBankedGoalId !== goal.id
    ? goal.roundsStarted ?? 0 : 0
  return (rec.roundsBanked ?? 0) + current
}

const EFFORT_RANK = new Map([
  ['off', 0],
  ['none', 0],
  ['minimal', 1],
  ['low', 2],
  ['medium', 3],
  ['high', 4],
  ['xhigh', 5],
  ['max', 6],
])

function effortRank(effort) {
  return effort == null ? -1 : EFFORT_RANK.get(String(effort).toLowerCase()) ?? -1
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function validateSessionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
    throw new HttpError(400, 'sessionId must be a non-empty string')
  }
  return value
}

function summary(goal) {
  if (!goal) return null
  return {
    id: goal.id,
    revision: goal.revision,
    phase: goal.phase,
    activation: goal.activation,
    roundsStarted: goal.roundsStarted,
    maxGoalRounds: goal.maxGoalRounds,
  }
}

function writeJson(response, status, value) {
  if (response.writableEnded || response.destroyed) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) throw new HttpError(400, 'request body must be a JSON object')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'request body is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  return parsed
}

/**
 * Owns the enabled-session ledger and bridges it to native DSH goals.
 * A record exists only while continuous mode is ON; the goal itself remains
 * owned and persisted by the native goal plugin.
 */
export class ContinuousModeService {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.agents = ctx.agents
    this.goals = ctx.goals
    this.agentTeams = options.agentTeams ?? ctx.agentTeams ?? (typeof ctx.get === 'function' ? ctx.get('agentTeams') : undefined)
    this.systemPrompt = ctx.systemPrompt
    this.webServer = ctx.webServer
    this.tools = options.tools ?? ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    this.llm = options.llm ?? (typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm)
    const autoEnableOption = options.autoEnable
    this._autoEnableRegistered = false
    Object.defineProperty(this, 'autoEnable', {
      enumerable: true,
      get() {
        const value = this.syncAutoEnableTool()
        return value
      },
    })
    this._readAutoEnable = () => {
      let value = autoEnableOption
      if (typeof value?.get === 'function') value = value.get()
      else if (typeof value === 'function') value = value()
      return value === true
    }
    this.autoToolRegistered = false
    this.logger = options.logger ?? ctx.logger ?? console
    this.stateDir = options.stateDir ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'continuous-mode')
    this.stateFile = join(this.stateDir, 'state.json')
    this.records = new Map()
    this.suppressed = new Set()
    this.pendingTeamRestores = new Set()
    this.teamRestoreChains = new Map()
    this.lastStops = new Map()
    this.chains = new Map()
    this.reviewRuns = new Map()
    this.reviewTasks = new Set()
    this.retryTimers = new Map()
    this.wakeTimers = new Map()
    const profileName = process.env.DSH_PROFILE || 'desktop'
    this.companionDir = options.companionDir
      ?? process.env.DSH_PROFILE_DIR
      ?? (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'profiles', profileName) : join(homedir(), '.dsh', 'profiles', profileName))
    this.companionCacheMs = boundedInteger(options.companionCacheMs, 15000, 0, 10 * 60 * 1000)
    this.companionCache = undefined
    const reviewTimeoutMinutes = boundedInteger(
      options.reviewTimeoutMinutes,
      NATIVE_REVIEW_LIMITS.reviewTimeoutMs / 60000,
      1,
      24 * 60,
    )
    this.reviewLimits = {
      maxIterations: boundedInteger(options.maxIterations, NATIVE_REVIEW_LIMITS.maxIterations, 1, 10000),
      maxWallMinutes: boundedInteger(options.maxWallMinutes, NATIVE_REVIEW_LIMITS.maxWallMinutes, 1, 60 * 24 * 30),
      maxTotalRounds: boundedInteger(options.maxTotalRounds, NATIVE_REVIEW_LIMITS.maxTotalRounds, 1, 100000),
      maxReviewFailures: boundedInteger(options.maxReviewFailures, NATIVE_REVIEW_LIMITS.maxReviewFailures, 1, 10),
      reviewTimeoutMs: boundedInteger(options.reviewTimeoutMs, reviewTimeoutMinutes * 60 * 1000, 50, 12 * 60 * 60 * 1000),
      reviewRetryDelayMs: boundedInteger(options.reviewRetryDelayMs, NATIVE_REVIEW_LIMITS.reviewRetryDelayMs, 1, 60 * 1000),
    }
    this.offFns = []
    this.unregisterPrompt = undefined
    this.unregisterHttp = undefined
    this.unregisterTool = undefined
    this.writeChain = Promise.resolve()
    this.disposed = false
    this.ready = Promise.resolve()
  }

  start() {
    this.ready = this.loadState()
      .catch((error) => {
        this.logger.warn?.(`[continuous-mode] could not load saved state: ${errorText(error)}`)
      })
      .then(() => {
        if (this.disposed) return
        this.registerPrompt()
        this.registerWorkTools()
        this.syncAutoEnableTool()
        this.reconcileAll()
      })

    this.offFns.push(
      this.ctx.on('goal/changed', (payload) => this.whenReady(() => this.onGoalChanged(payload))),
      this.ctx.on('agent/created', (payload) => this.whenReady(() => this.onAgentCreated(payload))),
      this.ctx.on('agent/disposed', ({ agent }) => this.whenReady(() => {
        const rec = this.records.get(agent.id)
        const live = this.agents.get(agent.id)
        if (!rec || (live && live !== agent && this.reviewRuns.get(agent.id)?.owner !== agent)) return
        this.cancelReview(agent.id)
        if (!live || live === agent) this.clearWake(agent.id)
      })),
      this.ctx.on('agent/status', (payload) => this.whenReady(() => this.onAgentStatus(payload))),
      this.ctx.on('agent/error', (payload) => this.whenReady(() => this.onAgentError(payload))),
      this.ctx.on('session/event', (session, event) => this.whenReady(() => this.onSessionEvent(session, event))),
    )
    this.registerHttp()
  }

  whenReady(fn) {
    return this.ready
      .then(() => {
        if (this.disposed) return undefined
        return fn()
      })
      .catch((error) => {
        this.logger.warn?.(`[continuous-mode] event handling failed: ${errorText(error)}`)
      })
  }

  syncAutoEnableTool() {
    const enabled = this._readAutoEnable()
    if (enabled && !this._autoEnableRegistered && !this.disposed) {
      this._autoEnableRegistered = true
      this.registerTool()
    } else if (!enabled && this._autoEnableRegistered) {
      this._autoEnableRegistered = false
      try {
        this.unregisterTool?.()
      } catch {}
      this.unregisterTool = undefined
      this.autoToolRegistered = false
    }
    return enabled
  }

  registerPrompt() {
    if (this.unregisterPrompt || this.disposed) return
    this.unregisterPrompt = this.systemPrompt.section({
      name: 'continuous-mode:policy',
      order: this.systemPrompt.getSectionOrder('TOOL_GOAL') + 1,
      retirement: 'The continuous-mode policy is no longer active.',
      text: (context) => {
        const agent = context?.agent ?? context?.scope
        if (this.isDelegatedAgent(agent)) return ''
        const id = agent?.id
        const rec = id ? this.records.get(id) : undefined
        if (!rec) return id && this.autoEnable && this.autoToolRegistered && !this.suppressed.has(id) ? AUTO_ENABLE_POLICY : ''
        if (rec.suspended) return 'Persistent work is paused by the user. Do not resume or create goals.'
        if (rec.phase === AUDIT_PHASE) return REVIEW_GATE_POLICY
        if (rec.goalId === undefined) return SETUP_POLICY
        if (rec.repeatedReplies >= 2) {
          return CONTINUOUS_POLICY + '\nTwo automatic rounds repeated the same response without acting. Change approach now. Inspect new evidence, complete verified work, report a concrete blocker, or use continuous_mode_rest for an actual wait. A third identical empty cycle will stop automatic work.'
        }
        return CONTINUOUS_POLICY
      },
    })
  }

  isDelegatedAgent(agent) {
    const header = agent?.session?.header
    if (!header) return false
    if (header.origin === 'subagent') return true
    return Number.isFinite(header.delegationDepth) && header.delegationDepth > 0
  }

  registerWorkTools() {
    if (this.tools?.guard) {
      this.offFns.push(this.tools.guard(exec => {
        const { agent, name, arguments: args } = exec
        if (name !== 'update_goal' && name !== 'create_goal') return
        const rec = this.records.get(agent?.id)
        if (!rec) return
        if (rec.suspended) return 'Persistent work is paused by the user.'
        if (rec.phase === AUDIT_PHASE) return 'Wait for the independent review. Do not create or change a goal.'
        if (name !== 'update_goal' || args?.action !== 'complete' || args.goal_id !== rec.goalId) return
        // Redirect an early completion in the current model turn. Give the
        // executor one reminder per write, allowing explicit no-test requests.
        const write = pendingVerification(agent.session, rec.requestSeq)
        if (!write || rec.remindedWrite === write.seq) return
        rec.remindedWrite = write.seq
        return 'No successful inspection or check followed the latest ' + write.name + '. Verify the actual result against the request now, fix material gaps, then complete. If checks are prohibited or impossible, report that limitation explicitly.'
      }))
    }
    if (typeof this.goals.disarm !== 'function') return
    const tool = {
      name: REST_TOOL,
      description: 'For an active Persistent goal that requires waiting for an external condition. End this turn and resume the same goal after the delay or earlier user input. Only when no independent work remains. Call alone.',
      host: 'independent',
      parameters: {
        type: 'object', additionalProperties: false, required: ['seconds', 'condition'],
        properties: {
          seconds: { type: 'integer', minimum: 5, maximum: 86400 },
          condition: { type: 'string', minLength: 1, maxLength: 1000, description: 'What to check on wake, action to take, and stopping condition.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, required: ['wakeAt'], properties: { wakeAt: { type: 'number' } } },
        render: (args, result) => [{ type: 'text', text: `Resume by ${new Date(result.wakeAt).toISOString()}. Recheck: ${args.condition}` }],
      },
      execute: (args, exec) => this.rest(args, exec),
    }
    if (typeof this.tools?.include === 'function') {
      const visible = agent => {
        if (!agent) return true
        const rec = this.records.get(agent.id)
        return rec?.phase === WORK_PHASE && !rec.suspended && !this.isDelegatedAgent(agent)
      }
      this.offFns.push(this.tools.include({
        get: (name, agent) => name === REST_TOOL && visible(agent) ? tool : undefined,
        getAll: agent => visible(agent) ? [tool] : [],
      }))
    } else if (this.tools?.register) {
      this.offFns.push(this.tools.register(tool))
    }
  }

  registerTool() {
    if (this.unregisterTool || this.disposed || !this.tools || typeof this.tools.register !== 'function') {
      if (!this.disposed) this.logger.warn?.('[continuous-mode] tools.register is unavailable; automatic enabling was not registered')
      return
    }
    try {
      const unregister = this.tools.register({
        name: AUTO_ENABLE_TOOL,
        description: 'Turn Persistent quality mode ON for this direct-human session and create its single native goal from an outcome-focused objective you author. Call this ONLY when the current user request is a genuinely complex, multi-step deliverable that benefits from extra autonomous work, verification and refinement. Do not call it for simple questions, small edits or after the user disabled the mode manually. This atomically enables the switch and creates the goal; do not call create_goal separately.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            objective: {
              type: 'string',
              minLength: 8,
              maxLength: 4000,
              description: 'Outcome-focused goal in your own words: desired deliverable, constraints, quality bar and how completion should be judged.',
            },
          },
          required: ['objective'],
        },
        host: 'independent',
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean' },
              enabled: { type: 'boolean' },
              goalId: { type: 'string' },
              objective: { type: 'string' },
              phase: { type: 'string' },
              activation: { type: 'string' },
              created: { type: 'boolean' },
              message: { type: 'string' },
            },
            required: ['ok', 'enabled', 'goalId', 'objective', 'phase', 'activation', 'created', 'message'],
          },
          render: (_args, value) => [{ type: 'text', text: value?.message ?? 'Persistent quality mode enabled.' }],
        },
        execute: async (args, exec) => {
          try {
            const result = await this.enableAutomatically(exec?.agent, args?.objective)
            return {
              ok: true,
              enabled: true,
              goalId: result.goalId,
              objective: result.objective,
              phase: result.phase,
              activation: result.activation,
              created: result.created,
              message: `${result.created ? 'Persistent quality mode is now ON and its native goal is created.' : 'Persistent quality mode is ON and its existing goal is active.'} Continue working on the objective now; do not call create_goal again for this request.`,
            }
          } catch (error) {
            throw new Error(errorText(error))
          }
        },
      })
      this.unregisterTool = typeof unregister === 'function'
        ? unregister
        : typeof unregister?.dispose === 'function'
          ? () => unregister.dispose()
          : undefined
      this.autoToolRegistered = true
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] could not register automatic enabling tool: ${errorText(error)}`)
    }
  }

  registerHttp() {
    if (!this.webServer || typeof this.webServer.register !== 'function') {
      this.logger.warn?.('[continuous-mode] webServer.register is unavailable; composer toggle API was not registered')
      return
    }
    const unregister = this.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: (request, response) => this.handleHttp(request, response),
    })
    this.unregisterHttp = typeof unregister === 'function'
      ? unregister
      : typeof unregister?.dispose === 'function'
        ? () => unregister.dispose()
        : undefined
  }

  async loadState() {
    let raw
    try {
      raw = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('state.json contains invalid JSON')
    }
    const sessions = parsed?.version === STATE_VERSION && parsed.sessions && typeof parsed.sessions === 'object'
      ? parsed.sessions
      : {}
    for (const [sessionId, saved] of Object.entries(sessions)) {
      if (!sessionId || !saved || typeof saved !== 'object') continue
      const rec = { phase: saved.phase === AUDIT_PHASE ? AUDIT_PHASE : WORK_PHASE }
      if (typeof saved.goalId === 'string' && saved.goalId) rec.goalId = saved.goalId
      if (saved.automatic === true) rec.automatic = true
      if (saved.suspended === true) rec.suspended = true
      if (saved.reviewDirty === true) rec.reviewDirty = true
      if (Number.isSafeInteger(saved.reviewRevision)) rec.reviewRevision = saved.reviewRevision
      if (Number.isSafeInteger(saved.requestSeq) && saved.requestSeq >= 0) rec.requestSeq = saved.requestSeq
      if (!rec.suspended && saved.restingUntil > 0 && Number.isSafeInteger(saved.restingUntil)) {
        rec.restingUntil = saved.restingUntil
        rec.restRevision = saved.restRevision
      }
      if (/^[0-9a-f]{32}$/.test(saved.findingDigest)) {
        rec.findingDigest = saved.findingDigest
        rec.repeatCount = boundedInteger(saved.repeatCount, 1, 1, 3)
      }
      if (saved.teamRestore === true) rec.teamRestore = true
      // Every enabled session now uses the independent-review gate. Upgrade
      // records written by older builds instead of letting them fall back to
      // the executor's own audit report.
      rec.reviewMode = true
      if (!Number.isFinite(rec.startedAt)) rec.startedAt = Date.now()
      if (!Number.isFinite(rec.iteration)) rec.iteration = 0
      if (!Number.isFinite(rec.roundsBanked)) rec.roundsBanked = 0
      if (Number.isFinite(saved.iteration) && saved.iteration >= 0) rec.iteration = Math.floor(saved.iteration)
      if (Number.isFinite(saved.startedAt) && saved.startedAt > 0) rec.startedAt = saved.startedAt
      if (Number.isFinite(saved.roundsBanked) && saved.roundsBanked >= 0) rec.roundsBanked = Math.floor(saved.roundsBanked)
      if (typeof saved.lastBankedGoalId === 'string' && saved.lastBankedGoalId) rec.lastBankedGoalId = saved.lastBankedGoalId
      if (typeof saved.reworkDigest === 'string' && /^[0-9a-f]{32}$/.test(saved.reworkDigest)) rec.reworkDigest = saved.reworkDigest
      if (typeof saved.auditDigest === 'string' && /^[0-9a-f]{32}$/.test(saved.auditDigest)) rec.auditDigest = saved.auditDigest
      const restored = saved.effortRestore
      if (
        restored && typeof restored === 'object'
        && typeof restored.provider === 'string' && restored.provider
        && typeof restored.model === 'string' && restored.model
        && typeof restored.target === 'string' && restored.target
        && (restored.previousEffort === null || typeof restored.previousEffort === 'string')
      ) {
        rec.effortRestore = {
          provider: restored.provider,
          model: restored.model,
          previousEffort: restored.previousEffort,
          target: restored.target,
        }
      }
      this.records.set(sessionId, rec)
    }
    if (parsed?.version === STATE_VERSION && Array.isArray(parsed.suppressed)) {
      for (const sessionId of parsed.suppressed) {
        if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 512) {
          this.suppressed.add(sessionId)
        }
      }
    }
    // Recover sessions whose Team selection still needs to be put back after
    // an interrupted OFF or plugin shutdown.
    for (const [sessionId, rec] of Object.entries(sessions)) {
      if (rec?.teamRestore === true) this.pendingTeamRestores.add(sessionId)
    }
    if (parsed?.version === STATE_VERSION && Array.isArray(parsed.teamRestores)) {
      for (const sessionId of parsed.teamRestores) {
        if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 512) {
          this.pendingTeamRestores.add(sessionId)
        }
      }
    }
    // Keep only non-sensitive stop metadata across restarts. Reviewer summaries
    // and other details remain in memory and are never written to disk.
    if (parsed?.version === STATE_VERSION && parsed.lastStops && typeof parsed.lastStops === 'object') {
      for (const [sessionId, stop] of Object.entries(parsed.lastStops)) {
        if (!sessionId || sessionId.length > 512 || !stop || typeof stop !== 'object') continue
        if (typeof stop.reason !== 'string' || !stop.reason || stop.reason.length > 80) continue
        this.lastStops.set(sessionId, { reason: stop.reason, at: Number.isFinite(stop.at) ? stop.at : 0 })
      }
    }
  }

  async writeNow() {
    const sessions = {}
    for (const [sessionId, rec] of this.records) {
      const saved = {}
      if (rec.goalId) saved.goalId = rec.goalId
      if (rec.phase === AUDIT_PHASE) saved.phase = AUDIT_PHASE
      if (rec.automatic) saved.automatic = true
      if (rec.suspended) saved.suspended = true
      if (rec.reviewDirty) saved.reviewDirty = true
      if (rec.reviewRevision != null) saved.reviewRevision = rec.reviewRevision
      if (rec.requestSeq != null) saved.requestSeq = rec.requestSeq
      if (rec.restingUntil) {
        saved.restingUntil = rec.restingUntil
        saved.restRevision = rec.restRevision
      }
      if (rec.findingDigest) {
        saved.findingDigest = rec.findingDigest
        saved.repeatCount = rec.repeatCount
      }
      if (rec.teamRestore) saved.teamRestore = true
      if (rec.reviewMode) saved.reviewMode = true
      if (rec.iteration) saved.iteration = rec.iteration
      if (rec.startedAt) saved.startedAt = rec.startedAt
      if (rec.roundsBanked) saved.roundsBanked = rec.roundsBanked
      if (rec.lastBankedGoalId) saved.lastBankedGoalId = rec.lastBankedGoalId
      if (rec.reworkDigest) saved.reworkDigest = rec.reworkDigest
      if (rec.auditDigest) saved.auditDigest = rec.auditDigest
      if (rec.effortRestore) saved.effortRestore = { ...rec.effortRestore }
      sessions[sessionId] = saved
    }
    const state = { version: STATE_VERSION, sessions }
    if (this.suppressed.size) state.suppressed = [...this.suppressed]
    if (this.pendingTeamRestores.size) state.teamRestores = [...this.pendingTeamRestores]
    if (this.lastStops.size) {
      state.lastStops = Object.fromEntries(
        [...this.lastStops].map(([sessionId, stop]) => [sessionId, { reason: stop.reason, at: stop.at }]),
      )
    }
    const payload = JSON.stringify(state, null, 2)
    await mkdir(this.stateDir, { recursive: true })
    const temp = `${this.stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, this.stateFile)
  }

  persist() {
    const next = this.writeChain.catch(() => {}).then(() => this.writeNow())
    this.writeChain = next
    return next
  }

  queueSave() {
    this.persist().catch((error) => {
      this.logger.warn?.(`[continuous-mode] could not save state: ${errorText(error)}`)
    })
  }

  supportsBlindReview() {
    return typeof this.agents?.create === 'function' && typeof this.tools?.guard === 'function'
  }

  programOnly(agent) {
    const entries = this.tools?.getAll?.(agent)
    return entries?.length === 1 && entries[0].name === 'run_code'
  }

  canRun(agent, rec) {
    return !this.disposed && !rec.suspended && this.records.get(agent.id) === rec && this.agents.get(agent.id) === agent
  }

  timeLeft(rec) {
    return (rec.startedAt ?? Date.now()) + this.reviewLimits.maxWallMinutes * 60000 - Date.now()
  }

  clearWake(sessionId) {
    clearTimeout(this.wakeTimers.get(sessionId))
    this.wakeTimers.delete(sessionId)
  }

  scheduleWake(agent, rec) {
    this.clearWake(agent.id)
    if (!this.canRun(agent, rec) || !rec.goalId) return
    const delay = Math.min(this.timeLeft(rec), (rec.restingUntil ?? Infinity) - Date.now(), 2147483647)
    const timer = setTimeout(() => {
      this.wakeTimers.delete(agent.id)
      if (this.canRun(agent, rec)) void this.enqueueReconcile(agent)
    }, Math.max(1, delay))
    timer.unref?.()
    this.wakeTimers.set(agent.id, timer)
  }

  async rest(args, exec) {
    const agent = exec?.agent
    const rec = this.records.get(agent?.id)
    if (!rec || !this.canRun(agent, rec) || rec.phase !== WORK_PHASE || this.isDelegatedAgent(agent)
      || rec.restingUntil || exec.signal?.aborted || typeof exec.concludeTurn !== 'function') {
      throw new Error('Rest requires a running root Persistent goal')
    }
    const { seconds, condition } = args ?? {}
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 86400
      || typeof condition !== 'string' || !condition.trim() || condition.length > 1000) {
      throw new Error('Specify a delay of 5–86400 seconds and a condition to recheck')
    }
    const goal = this.goals.get(agent)
    if (!goal || goal.id !== rec.goalId || goal.phase !== 'active' || goal.activation !== 'armed'
      || goal.roundsStarted >= goal.maxGoalRounds || totalRounds(rec, goal) >= this.reviewLimits.maxTotalRounds
      || seconds * 1000 >= this.timeLeft(rec)) {
      throw new Error('The goal cannot resume within the remaining budget')
    }
    // Disarm, never pause: native pause can cancel the executing model turn.
    // DSH keeps the condition in the tool history, not in our state file.
    const wakeAt = Date.now() + seconds * 1000
    rec.restingUntil = wakeAt
    try {
      this.goals.disarm(agent)
      const live = this.goals.get(agent)
      if (live?.id !== goal.id || live.activation !== 'disarmed') throw new Error('Could not disarm automatic rounds')
      rec.restRevision = live.revision
      await this.persist()
    } catch (error) {
      if (this.canRun(agent, rec)) {
        this.pauseManagedGoal(agent, rec)
        this.stopRecord(agent, agent.id, 'rest-failed', errorText(error))
        this.queueSave()
      }
      throw error
    }
    if (!this.canRun(agent, rec) || rec.restingUntil !== wakeAt) throw new Error('Rest was interrupted')
    this.scheduleWake(agent, rec)
    exec.concludeTurn()
    return { wakeAt }
  }

  async stopAutomaticWork(agent, rec, goal, reason) {
    this.clearWake(agent.id)
    if (goal.phase === 'active') {
      // Disarm before the driver's idle callback can reserve another round.
      // Let an already running turn wrap up instead of aborting it.
      try {
        if (goal.activation === 'armed') this.goals.disarm?.(agent)
        if (agent.status === 'running') return
        const live = this.goals.get(agent)
        if (live?.id === rec.goalId && live.phase === 'active') {
          rec.adjusting = true
          await this.goals.pause(agent, { id: live.id, revision: live.revision })
        }
      } catch (error) {
        reason = 'budget-pause-failed'
        this.setRecordError(agent.id, error)
      } finally {
        delete rec.adjusting
      }
    }
    if (this.canRun(agent, rec)) await this.stopAfterReview(agent, rec, reason, rec.lastError)
  }

  async continueWork(agent, rec, goal) {
    if (rec.restingUntil) {
      if (goal.phase !== 'active' || goal.revision !== rec.restRevision || goal.activation !== 'disarmed') {
        this.stopRecord(agent, agent.id, 'goal-changed')
        this.queueSave()
        return
      }
      if (Date.now() < rec.restingUntil) return
      delete rec.restingUntil
      delete rec.restRevision
      this.scheduleWake(agent, rec)
    }
    const resume = rec.resumeRequested
    delete rec.resumeRequested
    if (goal.phase === 'blocked' || (goal.phase === 'paused' && !resume)) {
      this.suppressAutomatic(agent.id)
      this.stopRecord(agent, agent.id, 'goal-' + goal.phase)
      this.queueSave()
      return
    }
    if (goal.activation === 'armed') return
    if (goal.roundsStarted >= goal.maxGoalRounds) {
      await this.stopAutomaticWork(agent, rec, goal, 'round-budget')
      return
    }
    rec.adjusting = true
    try {
      await this.goals.resume(agent, { id: goal.id, revision: goal.revision })
      if (!this.canRun(agent, rec)) {
        await this.pauseGoalQuietly(agent, goal.id)
        return
      }
      delete rec.lastError
      this.queueSave()
    } catch (error) {
      if (this.canRun(agent, rec)) await this.stopAfterReview(agent, rec, 'resume-failed', errorText(error))
    } finally {
      delete rec.adjusting
    }
  }

  cancelReview(sessionId) {
    const rec = this.records.get(sessionId)
    if (rec) {
      rec.reviewing = false
      if (rec.stage === 'reviewing') delete rec.stage
    }
    const run = this.reviewRuns.get(sessionId)
    if (run) {
      run.cancelled = true
      run.controller?.abort()
      run.wake?.()
      this.reviewRuns.delete(sessionId)
    }
    const timer = this.retryTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.retryTimers.delete(sessionId)
    }
  }

  scheduleReconcileRetry(agent, rec, delayMs = this.reviewLimits.reviewRetryDelayMs) {
    const sessionId = agent?.id
    if (!sessionId || this.disposed || this.records.get(sessionId) !== rec || this.retryTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.retryTimers.delete(sessionId)
      if (this.disposed || this.records.get(sessionId) !== rec) return
      void this.enqueueReconcile(agent)
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.retryTimers.set(sessionId, timer)
  }

  async pauseGoalQuietly(agent, goalId) {
    if (!agent || !goalId) return
    try {
      const live = this.goals.get(agent)
      if (live && live.id === goalId && live.phase === 'active') {
        await this.goals.pause(agent, { id: live.id, revision: live.revision })
      }
    } catch {}
  }

  async waitForReviewer(agent, rec, goal, run) {
    if (!this.supportsBlindReview()) throw new Error('native agent factory is unavailable')
    const sessionId = `quality-review-${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const model = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    const createdOptions = { ...(agent?.options ?? {}) }
    delete createdOptions.provider
    delete createdOptions.model
    delete createdOptions.reasoningEffort
    const agentOptions = { ...createdOptions, ...(model ?? {}), subagentDepth: 1 }
    const header = agent?.session?.header ?? {}
    let composedPreset
    try {
      composedPreset = this.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx)
    } catch {}
    const cwd = this.ctx.get?.('workingDirectory')?.get?.(agent.session) ?? header.cwd
    const meta = {
      ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
      ...(typeof composedPreset === 'string' && composedPreset ? { agentPreset: composedPreset } : {}),
      parentSession: agent.id,
      origin: 'subagent',
      delegationDepth: 1,
    }
    let timer
    let handle
    let createPromise
    run.controller = new AbortController()
    try {
      const cancelled = new Promise((resolve) => { run.wake = resolve })
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`review timed out after ${this.reviewLimits.reviewTimeoutMs}ms`)), this.reviewLimits.reviewTimeoutMs)
      })
      createPromise = Promise.resolve().then(() => this.agents.create({
        sessionId,
        signal: run.controller.signal,
        meta,
        agentOptions,
        setup: async (childCtx, childAgent) => {
          const presets = childCtx?.get?.('agentPresets')
          if (typeof presets?.composeFrom === 'function') {
            await presets.composeFrom(childCtx, agent.ctx)
          }
          const tools = childCtx?.tools ?? childCtx?.get?.('tools')
          restrictReviewer(tools, childAgent)
          run.restricted = true
        },
      }))
      handle = await Promise.race([createPromise, timeout, cancelled])
      if (run.cancelled || this.disposed) {
        if (!handle) {
          createPromise.then((late) => late?.dispose?.()).catch(() => {})
        }
        return null
      }
      if (!run.restricted) throw new Error('reviewer setup did not run')
      run.handle = handle
      const { prompt, workspace } = reviewContext(agent.session, rec.requestSeq, goal.objective)
      const startIndex = sessionEventsOf(handle.agent.session).length
      const idle = Promise.resolve()
        .then(() => handle.agent.followup({
          id: `msg-${randomUUID().replace(/-/g, '')}`,
          role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' },
        }))
        .then(() => handle.agent.whenIdle())
      await Promise.race([idle, timeout, cancelled])
      if (run.cancelled || this.disposed) return null
      const outcome = reviewerTurnOutcome(handle.agent.session, startIndex)
      const verdict = parseReviewVerdict(outcome.text)
      if (!verdict) throw new Error('reviewer returned no valid JSON verdict')
      if (workspace && verdict.verdict === 'pass' && !outcome.inspected) {
        throw new Error('reviewer passed workspace work without a successful independent inspection')
      }
      return verdict
    } catch (error) {
      // agents.create() does not accept our cancellation signal. If deadline,
      // cancellation or an error wins while creation is pending, attach a
      // cleanup to the late handle without blocking the retry loop.
      if (!handle && createPromise) {
        createPromise.then((late) => late?.dispose?.()).catch(() => {})
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      run.controller.abort()
      run.restricted = false
      run.wake = undefined
      run.handle = undefined
      if (handle) {
        try { await handle.dispose?.() } catch {}
      }
    }
  }

  async stopAfterReview(agent, rec, reason, detail) {
    if (this.disposed || this.records.get(agent.id) !== rec) return
    rec.reviewing = false
    rec.reviewDirty = false
    this.stopRecord(agent, agent.id, reason, detail)
    const stopped = this.lastStops.get(agent.id)
    if (stopped && rec.lastReview) stopped.review = rec.lastReview
    await this.persist().catch(() => {})
  }

  async applyBlindVerdict(agent, rec, goal, verdict, run) {
    if (run.cancelled || !this.canRun(agent, rec)) return
    const live = this.goals.get(agent)
    if (!live || live.id !== goal.id || live.phase !== 'complete' || live.revision !== goal.revision) {
      const reason = !live ? 'goal-removed' : live.id !== goal.id ? 'goal-replaced' : 'goal-changed'
      this.suppressAutomatic(agent.id)
      await this.stopAfterReview(agent, rec, reason)
      return
    }
    if (busy(agent)) {
      rec.reviewing = false
      delete rec.stage
      return // The next idle edge will inspect the new snapshot.
    }
    if (this.timeLeft(rec) <= 0) {
      await this.stopAfterReview(agent, rec, 'time-budget')
      return
    }
    const verdictName = verdict.verdict
    const dirty = rec.reviewDirty === true
    if (verdictName === 'blocked' && !dirty) {
      await this.stopAfterReview(agent, rec, 'review-blocked', verdict.summary || '独立复核报告了阻塞条件。')
      return
    }
    if (verdictName === 'pass' && !dirty) {
      this.stopRecord(agent, agent.id, 'verified-pass', verdict.summary || 'Independent reviewer passed the completed work.')
      await this.persist().catch(() => {})
      return
    }

    const issues = [...verdict.issues]
    if (dirty) {
      issues.unshift('用户在独立复核进行期间补充了新的要求或反馈。先完整阅读并纳入这些新增约束，再对照原目标验证；不要忽略这次补充。')
    }
    if (!issues.length) {
      issues.push('独立复核认为仍需继续验证或打磨；请对照原目标重新检查实际结果，并以新证据决定是否完成。')
    }
    if ((rec.iteration ?? 0) >= this.reviewLimits.maxIterations) {
      await this.stopAfterReview(agent, rec, 'iteration-budget', `已达到 ${this.reviewLimits.maxIterations} 次整改上限；最后一次独立复核仍未通过：${verdict.summary || issues[0]}`)
      return
    }
    if (totalRounds(rec, live) >= this.reviewLimits.maxTotalRounds) {
      await this.stopAfterReview(agent, rec, 'round-budget')
      return
    }
    // Compare observations, not the reviewer's prose summary. New feedback
    // starts a new comparison even if the earlier issue was repeated.
    const normalize = items => items.map(s => s.toLowerCase().replace(/\s+/g, ' ').trim()).sort()
    const digest = dirty ? undefined : objectiveDigest(JSON.stringify([normalize(issues), normalize(verdict.evidence)]))
    rec.repeatCount = digest && digest === rec.findingDigest ? rec.repeatCount + 1 : 1
    rec.findingDigest = digest
    if (rec.repeatCount >= 3) {
      await this.stopAfterReview(agent, rec, 'stalled', '连续三次复核报告相同问题和证据，已停止重复整改。')
      return
    }

    rec.iteration = (rec.iteration ?? 0) + 1
    rec.reviewing = false
    rec.reviewDirty = false
    rec.stage = 'reworking'
    const draft = {
      objective: reworkObjectiveFor(goal.objective, issues, dirty ? '' : verdict.summary, verdict.evidence, rec.repeatCount > 1),
      issues,
      summary: verdict.summary,
    }
    rec.reworkDraft = draft
    rec.reworkDigest = objectiveDigest(draft.objective)
    delete rec.reworkAttempts
    delete rec.lastError
    await this.persist().catch((error) => this.setRecordError(agent.id, error))
    if (this.disposed || this.records.get(agent.id) !== rec) return
    await this.enqueueReconcile(agent)
  }

  async runBlindReview(agent, rec, goal, run) {
    const sessionId = agent.id
    const maxAttempts = this.reviewLimits.maxReviewFailures
    let lastError = 'reviewer unavailable'
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (run.cancelled || this.disposed || this.records.get(sessionId) !== rec) return
        try {
          const verdict = await this.waitForReviewer(agent, rec, goal, run)
          if (!verdict || run.cancelled || this.disposed || this.records.get(sessionId) !== rec) return
          delete rec.lastError
          rec.lastReview = {
            outcome: verdict.verdict,
            summary: verdict.summary,
            issues: [...verdict.issues].slice(0, 20),
            evidence: [...verdict.evidence].slice(0, 20),
            at: Date.now(),
            failures: attempt - 1,
          }
          // Remove the run before handing a revision request back through the
          // per-session reconcile chain; otherwise the active-run guard would
          // correctly reject that new reconcile as a duplicate.
          if (this.reviewRuns.get(sessionId) === run) this.reviewRuns.delete(sessionId)
          run.settled = true
          await this.applyBlindVerdict(agent, rec, goal, verdict, run)
          return
        } catch (error) {
          lastError = errorText(error)
          if (run.cancelled || this.disposed || this.records.get(sessionId) !== rec) return
          if (run.settled) throw error
          this.logger.warn?.(`[continuous-mode] ${sessionId}: independent review attempt ${attempt}/${maxAttempts} failed: ${lastError}`)
          rec.lastReview = {
            outcome: 'unavailable',
            summary: `独立复核暂不可用（${attempt}/${maxAttempts}）：${lastError}`,
            issues: [],
            evidence: [],
            at: Date.now(),
            failures: attempt,
          }
          if (attempt < maxAttempts) {
            rec.lastError = `独立复核暂不可用（${attempt}/${maxAttempts}）：${lastError}`
            await new Promise((resolve) => {
              const timer = setTimeout(() => {
                run.wake = undefined
                resolve()
              }, this.reviewLimits.reviewRetryDelayMs)
              timer.unref?.()
              run.wake = () => {
                clearTimeout(timer)
                resolve()
              }
            })
          }
        }
      }
      if (run.cancelled || this.disposed || this.records.get(sessionId) !== rec) return
      if (this.reviewRuns.get(sessionId) === run) this.reviewRuns.delete(sessionId)
      run.settled = true
      rec.reviewing = false
      await this.stopAfterReview(agent, rec, 'review-unavailable', `独立复核连续 ${maxAttempts} 次不可用或未给出有效裁决：${lastError}`)
    } catch (error) {
      if (run.cancelled || this.disposed || this.records.get(sessionId) !== rec) return
      if (this.reviewRuns.get(sessionId) === run) this.reviewRuns.delete(sessionId)
      rec.reviewing = false
      await this.stopAfterReview(agent, rec, 'review-error', errorText(error))
    } finally {
      if (this.reviewRuns.get(sessionId) === run) this.reviewRuns.delete(sessionId)
      if (run.handle) {
        try { await run.handle.dispose?.() } catch {}
        run.handle = undefined
      }
    }
  }

  launchBlindReview(agent, rec, goal) {
    if (this.reviewRuns.has(agent.id) || rec.reviewing || !this.canRun(agent, rec) || busy(agent)) return
    if (this.programOnly(agent)) {
      this.stopRecord(agent, agent.id, 'review-unavailable', '当前预设仅支持 run_code，无法进行只读复核。请改用标准预设。')
      this.queueSave()
      return
    }
    const run = { owner: agent, cancelled: false, settled: false, handle: undefined }
    this.reviewRuns.set(agent.id, run)
    rec.reviewing = true
    rec.stage = 'reviewing'
    rec.reviewStartedAt = Date.now()
    const task = this.runBlindReview(agent, rec, { ...goal }, run)
    run.promise = task
    this.reviewTasks.add(task)
    task.catch(() => {}).finally(() => {
      this.reviewTasks.delete(task)
      if (!run.settled && this.reviewRuns.get(agent.id) === run) this.reviewRuns.delete(agent.id)
    })
  }

  async createReworkGoal(agent, rec) {
    const sessionId = agent.id
    const draft = rec.reworkDraft
    if (!draft || !this.canRun(agent, rec) || busy(agent)) return
    rec.reworkCreating = true
    rec.stage = 'reworking'
    rec.reviewing = false
    rec.reworkDigest = objectiveDigest(draft.objective)
    try {
      let created
      rec.adjusting = true
      try {
        created = await this.goals.create(agent, {
          objective: draft.objective,
          maxGoalRounds: this.reviewLimits.maxTotalRounds - rec.roundsBanked,
        })
      } finally {
        delete rec.adjusting
      }
      if (!created) throw new Error('native Goal.create returned no rework goal')
      if (this.disposed || this.records.get(sessionId) !== rec) {
        await this.pauseGoalQuietly(agent, created.id)
        return
      }
      rec.goalId = created.id
      rec.phase = WORK_PHASE
      delete rec.reviewDirty
      delete rec.reviewRevision
      delete rec.reviewing
      delete rec.stage
      delete rec.reworkDraft
      delete rec.reworkDigest
      delete rec.reworkAttempts
      delete rec.lastError
      const live = this.goals.get(agent)
      if (!live || live.id !== created.id) {
        this.stopRecord(agent, sessionId, live ? 'goal-replaced' : 'goal-removed')
        this.queueSave()
        return
      }
      if (rec.suspended) await this.pauseGoalQuietly(agent, created.id)
      await this.persist().catch((error) => this.setRecordError(sessionId, error))
      if (this.canRun(agent, rec)) void this.enqueueReconcile(agent)
    } catch (error) {
      if (this.disposed || this.records.get(sessionId) !== rec) return
      rec.reworkAttempts = (rec.reworkAttempts ?? 0) + 1
      rec.lastError = `独立复核要求整改，但创建新一轮工作 Goal 失败：${errorText(error)}`
      this.logger.warn?.(`[continuous-mode] ${sessionId}: ${rec.lastError}`)
      if (rec.reworkAttempts >= 8) {
        this.stopAfterReview(agent, rec, 'rework-create-failed', rec.lastError)
        return
      }
      const delay = Math.min(
        60_000,
        Math.max(0, this.reviewLimits.reviewRetryDelayMs) * 2 ** Math.min(rec.reworkAttempts - 1, 10),
      )
      this.scheduleReconcileRetry(agent, rec, delay)
    } finally {
      delete rec.reworkCreating
    }
  }

  async handleNativeWorkComplete(agent, rec, goal) {
    const sessionId = agent.id
    if (!this.canRun(agent, rec)) return
    rec.reviewMode = true
    if (!rec.startedAt) rec.startedAt = Date.now()
    rec.phase = AUDIT_PHASE
    rec.reviewRevision = goal.revision
    const rounds = Number.isFinite(goal.roundsStarted) && goal.roundsStarted > 0 ? Math.floor(goal.roundsStarted) : 0
    if (rec.lastBankedGoalId !== goal.id) {
      rec.roundsBanked = (rec.roundsBanked ?? 0) + rounds
      rec.lastBankedGoalId = goal.id
    }
    if (busy(agent)) return
    if (rec.reworkDraft) {
      if (rec.reworkCreating) return
      await this.createReworkGoal(agent, rec)
      return
    }
    if (rec.reviewing || this.reviewRuns.has(sessionId)) return

    delete rec.lastError
    await this.persist().catch((error) => this.setRecordError(sessionId, error))
    if (this.disposed || this.records.get(sessionId) !== rec) return
    this.launchBlindReview(agent, rec, goal)
  }

  /**
   * Persistent mode asks the active model for its deepest supported reasoning
   * effort while the switch is ON. This only changes per-session selection; it
   * never edits profile defaults or forces an unsupported effort on a model.
   */
  async applyReasoningBoost(agent, rec) {
    const model = agent?.model
    if (!rec || !model || typeof model.current !== 'function' || typeof model.select !== 'function') return
    let current
    try {
      current = model.current()
    } catch {
      return
    }
    if (!current?.provider || !current?.model) return

    if (rec.effortRestore) {
      const saved = rec.effortRestore
      if (current.provider !== saved.provider || current.model !== saved.model) return
      if (current.reasoningEffort === saved.target) return
      try {
        model.select({ provider: current.provider, model: current.model, reasoningEffort: saved.target })
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] could not reapply reasoning effort: ${errorText(error)}`)
      }
      return
    }
    if (rec.effortChecked) return
    rec.effortChecked = true
    if (typeof this.llm?.resolveModelInfo !== 'function') return

    let info
    try {
      info = await this.llm.resolveModelInfo(current.provider, current.model)
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] could not inspect reasoning efforts: ${errorText(error)}`)
      return
    }
    // The user may have switched the session OFF or changed model while the
    // capability lookup was in flight.
    if (this.disposed || this.records.get(agent.id) !== rec) return
    let latest
    try {
      latest = model.current()
    } catch {
      return
    }
    if (!latest || latest.provider !== current.provider || latest.model !== current.model) return

    const effortIds = Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts
        .map((item) => typeof item === 'string' ? item : item?.id)
        .filter((item) => typeof item === 'string' && item.length > 0)
      : []
    let target
    for (const id of effortIds) {
      if (!target || effortRank(id) > effortRank(target)) target = id
    }
    if (!target) return
    const effective = latest.reasoningEffort ?? info?.reasoning?.defaultEffort ?? effortIds[0]
    if (effortRank(target) <= effortRank(effective)) return

    const previousEffort = typeof latest.reasoningEffort === 'string' ? latest.reasoningEffort : null
    try {
      model.select({ provider: latest.provider, model: latest.model, reasoningEffort: target })
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] could not raise reasoning effort: ${errorText(error)}`)
      return
    }
    if (this.disposed || this.records.get(agent.id) !== rec) {
      // OFF raced with select(). Put the previous effort back if the session is
      // still on the same route and our boosted value is present.
      try {
        const now = model.current()
        if (now?.provider === latest.provider && now?.model === latest.model && now.reasoningEffort === target) {
          const undo = { provider: latest.provider, model: latest.model }
          if (previousEffort !== null) undo.reasoningEffort = previousEffort
          model.select(undo)
        }
      } catch {}
      return
    }
    rec.effortRestore = {
      provider: latest.provider,
      model: latest.model,
      previousEffort,
      target,
    }
  }

  restoreReasoning(agent, rec) {
    const saved = rec?.effortRestore
    if (!saved) return
    delete rec.effortRestore
    delete rec.effortChecked
    const model = agent?.model
    if (!model || typeof model.current !== 'function' || typeof model.select !== 'function') return
    try {
      const current = model.current()
      // Respect a model/effort the user chose manually while the switch was ON.
      if (
        !current
        || current.provider !== saved.provider
        || current.model !== saved.model
        || current.reasoningEffort !== saved.target
      ) return
      const selection = { provider: saved.provider, model: saved.model }
      if (saved.previousEffort !== null) selection.reasoningEffort = saved.previousEffort
      const result = model.select(selection)
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] could not restore reasoning effort: ${errorText(error)}`)
    }
  }

  /**
   * Native Agent Teams uses one root-owned selection and a shared task board.
   * Keep it ON for the lifetime of this plugin's active record. Only remember
   * ownership when we actually changed the user's prior OFF selection.
   */
  async ensureTeam(agent, rec) {
    if (!rec || this.isDelegatedAgent(agent)) return
    if (typeof this.agentTeams?.isEnabled !== 'function' || typeof this.agentTeams?.setEnabled !== 'function') return
    let enabled
    try {
      enabled = this.agentTeams.isEnabled(agent) === true
    } catch (error) {
      throw new Error(`could not inspect agent teamwork: ${errorText(error)}`)
    }
    if (enabled) return
    if (!rec.teamRestore) {
      rec.teamRestore = true
      await this.persist()
    }
    if (this.records.get(agent.id) !== rec || this.disposed) return
    try {
      await this.agentTeams.setEnabled(agent, true)
    } catch (error) {
      throw new Error(`could not enable agent teamwork: ${errorText(error)}`)
    }
  }

  queueTeamRestore(agent, sessionId) {
    if (!agent || !this.pendingTeamRestores.has(sessionId)) return Promise.resolve(false)
    const existing = this.teamRestoreChains.get(sessionId)
    if (existing) return existing
    const run = (async () => {
      if (typeof this.agentTeams?.isEnabled !== 'function' || typeof this.agentTeams?.setEnabled !== 'function') return false
      try {
        // Always ask the native service to restore. It records the selection
        // before flushing, so a failed earlier attempt can leave memory OFF
        // while the persisted selection is still ON. Native setEnabled(false)
        // is idempotent in memory and retries that flush without duplicating
        // the team/mode event.
        await this.agentTeams.setEnabled(agent, false)
        if (this.agentTeams.isEnabled(agent) === true) throw new Error('native team selection is still enabled')
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] could not restore agent teamwork: ${errorText(error)}`)
        return false
      }
      this.pendingTeamRestores.delete(sessionId)
      try {
        await this.persist()
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] could not save team restoration: ${errorText(error)}`)
      }
      // OFF then ON can race with the native persistence flush. If this session
      // was re-enabled meanwhile, restore Team for its new active record.
      const current = this.records.get(sessionId)
      if (current) {
        try {
          await this.ensureTeam(agent, current)
        } catch (error) {
          this.setRecordError(sessionId, error)
          return true
        }
        this.enqueueReconcile(agent)
      }
      return true
    })().finally(() => {
      if (this.teamRestoreChains.get(sessionId) === run) this.teamRestoreChains.delete(sessionId)
    })
    this.teamRestoreChains.set(sessionId, run)
    return run
  }

  stopRecord(agent, sessionId, reason, detail) {
    const rec = this.records.get(sessionId)
    if (!rec) return false
    this.cancelReview(sessionId)
    this.clearWake(sessionId)
    this.restoreReasoning(agent, rec)
    if (rec.teamRestore) this.pendingTeamRestores.add(sessionId)
    const stopped = this.disableRecord(sessionId, reason, detail)
    if (stopped && rec.lastReview) {
      const stop = this.lastStops.get(sessionId)
      if (stop) stop.review = rec.lastReview
    }
    if (stopped && rec.teamRestore && agent) void this.queueTeamRestore(agent, sessionId)
    return stopped
  }

  setRecordError(sessionId, error) {
    const rec = this.records.get(sessionId)
    if (!rec) return
    rec.lastError = errorText(error)
    this.logger.warn?.(`[continuous-mode] ${sessionId}: ${rec.lastError}`)
  }

  reconcileAll() {
    for (const sessionId of [...this.pendingTeamRestores]) {
      if (this.records.has(sessionId)) continue
      const agent = this.agents.get(sessionId)
      if (agent) void this.queueTeamRestore(agent, sessionId)
    }
    if (!this.records.size) return
    for (const [sessionId, rec] of [...this.records]) {
      if (rec.suspended) continue
      if (rec.goalId === undefined && rec.phase !== AUDIT_PHASE) {
        // A waiting session only starts from a human message, never from a
        // goal round or an old system-generated turn.
        continue
      }
      const agent = this.agents.get(sessionId)
      if (agent) this.enqueueReconcile(agent)
    }
  }

  onGoalChanged(payload) {
    const agent = payload?.agent
    const change = payload?.change
    const rec = agent && this.records.get(agent.id)
    if (!rec) return
    if (rec.adjusting) return
    const goal = this.goals.get(agent)
    if (!goal || (rec.goalId && rec.goalId !== goal.id)) {
      if (!rec.goalId) return
      if (goal && rec.reworkDigest === objectiveDigest(goal.objective)) {
        this.enqueueReconcile(agent)
        return
      }
      this.suppressAutomatic(agent.id)
      this.stopRecord(agent, agent.id, goal ? 'goal-replaced' : 'goal-removed')
      this.queueSave()
      return
    }
    if (rec.goalId === undefined) {
      // The model owns goal creation. An explicit ON only arms the plugin;
      // the assistant creates its own native goal during a direct human turn.
      if (goal.phase === 'complete') return
      rec.goalId = goal.id
      rec.requestSeq = requestStart(agent.session, goal.id)
      rec.startedAt = Date.now()
      this.scheduleWake(agent, rec)
      if (rec.phase === AUDIT_PHASE) rec.phase = WORK_PHASE
      delete rec.auditDigest
      delete rec.lastError
      this.queueSave()
    } else {
      if (rec.phase === AUDIT_PHASE && change?.operation === 'edit') {
        this.stopRecord(agent, agent.id, 'goal-changed')
        this.queueSave()
        return
      }
    }
    if (goal.phase === 'complete') {
      rec.phase = AUDIT_PHASE
      rec.reviewRevision = goal.revision
      this.queueSave()
      delete rec.restingUntil
      delete rec.restRevision
      this.enqueueReconcile(agent)
      return
    }
    if (goal.phase === 'paused' && rec.suspended) {
      // Paused by this switch's explicit Pause control; keep the record so
      // Resume can re-arm the same native goal.
      return
    }
    if (goal.phase === 'blocked' || goal.phase === 'paused') {
      // A native pause/block is an intentional stop. Do not silently auto-enable
      // this session again on a later request unless the user turns it on.
      this.suppressAutomatic(agent.id)
      const exhausted = goal.blockedReason?.code === 'round-limit'
      this.stopRecord(agent, agent.id, exhausted ? 'round-budget' : `goal-${goal.phase}`)
      this.queueSave()
      return
    }
    // The native driver may disarm a still-active goal after a recoverable
    // interruption. An explicit ON remains authoritative, so reconcile.
    if (goal.phase === 'active' && goal.activation !== 'armed') {
      this.enqueueReconcile(agent)
    }
  }

  onAgentCreated(payload) {
    const agent = payload?.agent
    if (!agent || this.agents.get(agent.id) !== agent) return
    const previous = this.reviewRuns.get(agent.id)
    if (previous && previous.owner !== agent) this.cancelReview(agent.id)
    if (!this.records.has(agent.id)) {
      // A lazy-loaded session can be the only owner of a durable Team restore
      // after the switch already turned OFF. Re-attach the retry as soon as it
      // becomes live; waiting for another status event would leave Teams ON.
      if (this.pendingTeamRestores.has(agent.id)) void this.queueTeamRestore(agent, agent.id)
      return
    }
    this.enqueueReconcile(agent)
  }

  onAgentStatus(payload) {
    const agent = payload?.agent
    if (!agent || payload?.status !== 'idle' || !this.records.has(agent.id)) return
    this.enqueueReconcile(agent)
  }

  onAgentError(payload) {
    const agent = payload?.agent
    if (!agent || !this.records.has(agent.id)) return
    // Native goal-round-driver disarms the goal on agent/error. Treat the
    // interruption as a stop, otherwise an idle event would resume it.
    const rec = this.records.get(agent.id)
    this.pauseManagedGoal(agent, rec)
    this.stopRecord(agent, agent.id, 'agent-error')
    this.queueSave()
  }

  pauseManagedGoal(agent, rec) {
    if (!agent || !rec || rec.goalId === undefined) return
    try {
      const goal = this.goals.get(agent)
      if (goal && goal.id === rec.goalId && goal.phase === 'active') {
        // Native GoalService requires an optimistic-concurrency ref.
        rec.adjusting = true
        let result
        try {
          result = this.goals.pause(agent, { id: goal.id, revision: goal.revision })
        } finally {
          delete rec.adjusting
        }
        Promise.resolve(result).catch(() => {})
      }
    } catch {}
  }

  onSessionEvent(session, event) {
    const sessionId = session?.id
    const rec = sessionId && this.records.get(sessionId)
    if (!rec || !event) return
    if (event.type === 'user/message' && event.data?.source?.kind === 'goal'
      && event.data.source.goalId === rec.goalId && event.data.source.round > 0) {
      rec.roundStartSeq = event.seq
    }
    if (isHumanMessageEvent(event)) {
      const agent = this.agents.get(sessionId)
      if (agent?.session !== session) return
      delete rec.findingDigest
      delete rec.repeatCount
      delete rec.roundStartSeq
      delete rec.replyDigest
      delete rec.repeatedReplies
      delete rec.stalled
      if (rec.restingUntil) {
        rec.restingUntil = Date.now()
        this.enqueueReconcile(agent)
      }
      if (rec.phase === AUDIT_PHASE || rec.reviewing || (rec.goalId && this.goals.get(agent)?.phase === 'complete')) {
        rec.reviewDirty = true
        this.queueSave()
      }
    }
    if (event.type === 'team/mode') {
      // Teamwork is part of Persistent mode. If the native control is turned
      // off mid-run, reconcile restores it and records the ownership needed
      // to put the user's chosen value back when Persistent mode stops.
      if (event.data?.enabled === false) {
        const agent = this.agents.get(sessionId)
        if (agent) this.enqueueReconcile(agent)
      }
      return
    }
    if (event.type === 'turn/end') {
      const kind = event.data?.reason?.kind
      if (rec.suspended && kind === 'aborted') return
      if (kind === 'completed' && rec.goalId && !rec.suspended) {
        const agent = this.agents.get(sessionId)
        const goal = agent && this.goals.get(agent)
        if (rec.roundStartSeq != null) {
          const reply = unproductiveReply(session, rec.roundStartSeq)
          delete rec.roundStartSeq
          const digest = reply == null ? null : objectiveDigest(reply)
          rec.repeatedReplies = !digest ? 0 : digest === rec.replyDigest ? rec.repeatedReplies + 1 : 1
          rec.replyDigest = digest
          rec.stalled = rec.repeatedReplies >= 3
        }
        if (goal?.id === rec.goalId && goal.phase === 'active' && goal.activation === 'armed'
          && (rec.stalled || this.timeLeft(rec) <= 0 || totalRounds(rec, goal) >= this.reviewLimits.maxTotalRounds)) {
          this.goals.disarm?.(agent)
          this.enqueueReconcile(agent)
        }
      }
      if (kind && kind !== 'completed') {
        // User aborts, model errors, token limits, blocked and interrupted
        // turns all stop automatic continuation. Native pause/complete also
        // arrive here as a completed turn, but their goal/changed handler
        // has already switched continuous mode OFF in that case.
        const agent = this.agents.get(sessionId)
        this.suppressAutomatic(sessionId)
        this.pauseManagedGoal(agent, rec)
        this.stopRecord(agent, sessionId, kind === 'aborted' ? 'aborted' : 'interrupted')
        this.queueSave()
      }
    }
  }

  disableRecord(sessionId, reason, detail) {
    const rec = this.records.get(sessionId)
    if (!rec) return false
    this.records.delete(sessionId)
    this.lastStops.delete(sessionId)
    const stop = { reason, at: Date.now() }
    if (typeof detail === 'string' && detail) stop.detail = detail
    this.lastStops.set(sessionId, stop)
    if (this.lastStops.size > 200) {
      const oldest = this.lastStops.keys().next().value
      if (oldest !== undefined) this.lastStops.delete(oldest)
    }
    return true
  }

  enqueueReconcile(agent) {
    const sessionId = agent.id
    const previous = this.chains.get(sessionId) ?? Promise.resolve()
    const run = previous
      .catch(() => {})
      .then(() => this.reconcileInner(agent))
      .catch((error) => {
        this.setRecordError(sessionId, error)
      })
    this.chains.set(sessionId, run)
    run.finally(() => {
      if (this.chains.get(sessionId) === run) this.chains.delete(sessionId)
    })
    return run
  }

  async reconcileInner(agent) {
    if (this.disposed) return
    const sessionId = agent.id
    const rec = this.records.get(sessionId)
    if (!rec || !this.canRun(agent, rec)) return
    await this.ensureTeam(agent, rec)
    if (!this.canRun(agent, rec)) return
    await this.applyReasoningBoost(agent, rec)
    if (!this.canRun(agent, rec)) return

    let goal = this.goals.get(agent)
    if (
      goal
      && rec.reworkDigest
      && rec.goalId !== undefined
      && goal.id !== rec.goalId
      && objectiveDigest(goal.objective) === rec.reworkDigest
    ) {
      // A rework Goal.create succeeded before the response id was persisted.
      // Adopt it only by the exact digest of the objective we authored.
      rec.goalId = goal.id
      rec.phase = WORK_PHASE
      delete rec.reviewRevision
      delete rec.reviewDirty
      delete rec.reworkDigest
      delete rec.reworkDraft
      delete rec.stage
      delete rec.lastError
      await this.persist().catch((error) => this.setRecordError(sessionId, error))
      if (this.disposed || this.records.get(sessionId) !== rec) return
    }
    if (goal && rec.goalId !== undefined && goal.id !== rec.goalId) {
      // Another goal replaced the one this switch created. Do not hijack it.
      this.suppressAutomatic(sessionId)
      if (this.stopRecord(agent, sessionId, 'goal-replaced')) await this.persist().catch(() => {})
      return
    }
    if (!goal && rec.goalId !== undefined) {
      // The user or host removed the managed goal. Automatic resurrection
      // would undo an explicit cancellation, so switch OFF instead.
      this.suppressAutomatic(sessionId)
      if (this.stopRecord(agent, sessionId, 'goal-removed')) await this.persist().catch(() => {})
      return
    }
    if (!goal && rec.phase === AUDIT_PHASE && rec.goalId === undefined) {
      if (this.stopRecord(agent, sessionId, 'goal-removed')) await this.persist().catch(() => {})
      return
    }

    if (rec.phase === AUDIT_PHASE && rec.goalId === undefined) {
      if (goal && rec.auditDigest === objectiveDigest(goal.objective)) {
        rec.goalId = goal.id
        delete rec.auditDigest
      } else {
        this.stopRecord(agent, sessionId, 'goal-changed')
        this.queueSave()
        return
      }
    }
    if (rec.reworkDigest && !rec.reworkDraft) {
      // A REVISE verdict was committed, but the process stopped before the new
      // rework goal was adopted. The findings are deliberately not written to
      // disk, so do not pretend the old completed goal can pass a fresh gate.
      if (this.stopRecord(agent, sessionId, 'rework-recovery-required', '独立复核已要求整改，但整改目标在重启前尚未创建完成；为避免把旧成果误判为通过，已安全关闭。请重新开启持续模式。')) {
        await this.persist().catch(() => {})
      }
      return
    }
    if (rec.goalId === undefined) {
      if (!goal || goal.phase === 'complete') {
        // Explicit ON arms the switch, but the assistant authors the goal.
        // Until it does, do not infer one from each human sentence.
        if (rec.lastError) delete rec.lastError
        await this.persist().catch((error) => this.setRecordError(sessionId, error))
        return
      }
      // Adopt a non-complete native goal the assistant created while the
      // switch was waiting.
      rec.goalId = goal.id
      rec.requestSeq = requestStart(agent.session, goal.id)
      rec.startedAt = Date.now()
      if (rec.phase === AUDIT_PHASE) rec.phase = WORK_PHASE
      delete rec.lastError
      await this.persist().catch((error) => this.setRecordError(sessionId, error))
      if (this.disposed || this.records.get(sessionId) !== rec) return
    }

    if (!this.canRun(agent, rec)) return
    goal = this.goals.get(agent)
    if (!goal || goal.id !== rec.goalId) {
      this.stopRecord(agent, sessionId, goal ? 'goal-replaced' : 'goal-removed')
      this.queueSave()
      return
    }
    rec.requestSeq ??= requestStart(agent.session, goal.id)
    if (rec.reviewRevision != null && rec.reviewRevision !== goal.revision) {
      this.stopRecord(agent, sessionId, 'goal-changed')
      this.queueSave()
      return
    }
    let stopReason
    if (this.timeLeft(rec) <= 0) stopReason = 'time-budget'
    else if (goal.phase === 'active' && rec.stalled) stopReason = 'stalled'
    else if (goal.phase === 'active' && totalRounds(rec, goal) >= this.reviewLimits.maxTotalRounds) stopReason = 'round-budget'
    if (stopReason) {
      await this.stopAutomaticWork(agent, rec, goal, stopReason)
      return
    }
    this.scheduleWake(agent, rec)
    if (goal.phase === 'complete') {
      if (rec.goalId === goal.id) await this.handleNativeWorkComplete(agent, rec, goal)
      return
    }
    await this.continueWork(agent, rec, goal)
  }

  async status(sessionId) {
    await this.ready
    const companion = await this.inspectCompanion()
    const rec = this.records.get(sessionId)
    const agent = this.agents.get(sessionId)
    const goal = agent ? this.goals.get(agent) : undefined
    const stop = rec ? null : this.lastStops.get(sessionId) ?? null
    const reviewing = Boolean(rec?.reviewing)
    const waiting = Boolean(
      rec
      && rec.phase !== AUDIT_PHASE
      && (!goal || (goal.phase === 'complete' && rec.goalId === undefined)),
    )
    return {
      sessionId,
      enabled: Boolean(rec),
      waiting,
      paused: rec?.suspended === true,
      restingUntil: rec?.restingUntil ?? null,
      phase: rec?.phase ?? null,
      reviewing,
      stage: rec?.stage ?? null,
      iteration: rec?.iteration ?? 0,
      maxIterations: rec?.reviewMode ? this.reviewLimits.maxIterations : null,
      roundsBanked: rec?.roundsBanked ?? 0,
      totalRounds: rec ? totalRounds(rec, goal) : 0,
      maxTotalRounds: rec?.reviewMode ? this.reviewLimits.maxTotalRounds : null,
      elapsedMs: rec?.startedAt ? Math.max(0, Date.now() - rec.startedAt) : 0,
      maxWallMinutes: rec?.reviewMode ? this.reviewLimits.maxWallMinutes : null,
      reasoningBoosted: Boolean(rec?.effortRestore),
      goal: waiting
        || (rec?.phase === AUDIT_PHASE && rec.goalId === undefined)
        || rec?.stage === 'reworking'
        || reviewing
        ? null
        : summary(goal),
      lastError: rec?.lastError ?? null,
      lastStop: stop,
      review: rec ? this.publicReview(rec) : stop?.review ?? null,
      companion,
    }
  }

  publicReview(rec) {
    if (!rec || !rec.lastReview) return null
    return rec.lastReview
  }

  async inspectCompanion(force = false) {
    const now = Date.now()
    if (!force && this.companionCache && now - this.companionCache.at < this.companionCacheMs) {
      return this.companionCache.value
    }
    const base = {
      package: COMPANION_PACKAGE,
      minVersion: COMPANION_MIN_VERSION,
      installed: false,
      compatible: false,
      version: null,
      status: 'unknown',
      detail: '',
    }
    let value
    if (!this.companionDir) {
      value = { ...base, detail: '未找到 DSH profile 目录，无法检查配套插件。' }
    } else {
      const packageDir = join(this.companionDir, 'node_modules', COMPANION_PACKAGE)
      try {
        const pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
        const version = typeof pkg?.version === 'string' ? pkg.version : null
        if (!versionAtLeast(version, COMPANION_MIN_VERSION)) {
          value = { ...base, installed: true, version, status: 'outdated', detail: `当前 ${COMPANION_PACKAGE}${version ? `@${version}` : ''} 尚未包含等待您确认的修复；需要 ≥ ${COMPANION_MIN_VERSION}。` }
        } else {
          let verify = ''
          let events = ''
          try {
            ;[verify, events] = await Promise.all([
              readFile(join(packageDir, 'lib', 'verify.js'), 'utf8'),
              readFile(join(packageDir, 'lib', 'events.js'), 'utf8'),
            ])
          } catch {}
          const steerInstalled = /agent\.steer\(userMessage\((?:DIRECT_CONTINUE_TEXT|reason)\b/.test(verify)
          const noReentry = /\bautoTaskBelongsToGoal\b/.test(events)
          if (steerInstalled && noReentry) {
            value = { ...base, installed: true, compatible: true, version, status: 'ok', detail: `已安装 ${COMPANION_PACKAGE}@${version}；直接插话修复和防重复续跑修复均已就绪。` }
          } else {
            value = { ...base, installed: true, version, status: 'incompatible', detail: `已安装 ${COMPANION_PACKAGE}@${version}，但缺少直接插话或防重复续跑修复；请更新到配套修复版。` }
          }
        }
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if (code === 'ENOENT') {
          value = { ...base, status: 'missing', detail: `未安装配套插件 ${COMPANION_PACKAGE}（需要 ≥ ${COMPANION_MIN_VERSION}）；自动验证/插话可能不完整。` }
        } else {
          value = { ...base, status: 'unknown', detail: `无法读取配套插件状态：${errorText(error)}` }
        }
      }
    }
    this.companionCache = { at: now, value }
    return value
  }

  async control(sessionId, action) {
    await this.ready
    if (this.disposed) throw new HttpError(503, 'continuous mode service is stopping')
    if (action === 'stop') return this.setEnabled(sessionId, false)
    const rec = this.records.get(sessionId)
    const agent = this.agents.get(sessionId)
    if (!rec) throw new HttpError(409, 'continuous mode is not enabled for this session')
    if (!['pause', 'resume', 'reconcile'].includes(action)) throw new HttpError(400, 'unsupported control action')
    if (action === 'pause') {
      if (rec.suspended) return this.status(sessionId)
      rec.suspended = true
      this.cancelReview(sessionId)
      this.clearWake(sessionId)
      delete rec.restingUntil
      delete rec.restRevision
      let goal
      try {
        goal = agent ? this.goals.get(agent) : undefined
        if (goal && rec.goalId !== undefined && goal.id === rec.goalId && goal.phase === 'active') {
          rec.adjusting = true
          try {
            await this.goals.pause(agent, { id: goal.id, revision: goal.revision })
          } finally {
            delete rec.adjusting
          }
        }
      } catch (error) {
        rec.suspended = false
        if (agent) void this.enqueueReconcile(agent)
        throw new HttpError(500, `could not pause managed goal: ${errorText(error)}`)
      }
      await this.persist().catch((error) => this.setRecordError(sessionId, error))
      return this.status(sessionId)
    }
    if (action === 'resume') {
      if (!rec.suspended && !rec.restingUntil) return this.status(sessionId)
      if (!agent) throw new HttpError(404, 'session is not active')
      if (rec.suspended && this.goals.get(agent)?.phase === 'paused') rec.resumeRequested = true
      if (rec.restingUntil) rec.restingUntil = Date.now()
      rec.suspended = false
      delete rec.lastError
      await this.persist().catch((error) => this.setRecordError(sessionId, error))
      if (agent) {
        await this.enqueueReconcile(agent)
      }
      return this.status(sessionId)
    }
    if (rec.suspended) throw new HttpError(409, 'continuous mode is paused; resume it before reconciling')
    if (!agent) throw new HttpError(404, 'session is not active')
    await this.enqueueReconcile(agent)
    return this.status(sessionId)
  }

  suppressAutomatic(sessionId) {
    if (!sessionId || this.suppressed.has(sessionId)) return false
    this.suppressed.add(sessionId)
    if (this.suppressed.size > 500) {
      const oldest = this.suppressed.values().next().value
      if (oldest !== undefined) this.suppressed.delete(oldest)
    }
    return true
  }

  async enableAutomatically(agent, rawObjective) {
    await this.ready
    if (this.disposed) throw new HttpError(503, 'continuous mode service is stopping')
    if (!this.autoEnable) throw new HttpError(409, 'automatic enabling is disabled in this installation')
    if (!agent?.id) throw new HttpError(409, 'continuous_mode_enable is only available inside a direct session agent')
    if (this.isDelegatedAgent(agent)) throw new HttpError(409, 'continuous_mode_enable cannot be called by a delegated subagent')
    const sessionId = agent.id
    if (this.suppressed.has(sessionId)) {
      throw new HttpError(409, 'the user switched Persistent mode OFF manually in this session; keep it OFF and complete the request normally')
    }
    const objective = typeof rawObjective === 'string' ? rawObjective.trim() : ''
    if (objective.length < 8 || objective.length > 4000) {
      throw new HttpError(400, 'objective must be a self-authored, outcome-focused brief between 8 and 4000 characters')
    }

    const existing = this.records.get(sessionId)
    if (existing?.suspended || existing?.restingUntil || existing?.phase === AUDIT_PHASE
      || (existing?.goalId && this.goals.get(agent)?.phase === 'complete')) {
      throw new HttpError(409, 'Cannot automatically replace paused, resting or reviewing work')
    }
    if (existing?.goalId !== undefined) {
      const goal = this.goals.get(agent)
      if (goal && goal.id === existing.goalId && goal.phase !== 'complete') {
        await this.enqueueReconcile(agent)
        return {
          goalId: goal.id,
          objective: goal.objective ?? objective,
          phase: goal.phase,
          activation: goal.activation,
          created: false,
        }
      }
    }

    const startedHere = !existing
    if (startedHere) {
      await this.setEnabled(sessionId, true, { origin: 'auto' })
    }
    const rec = this.records.get(sessionId)
    if (!rec) throw new HttpError(409, 'Persistent mode did not remain enabled')
    try {
      let goal = this.goals.get(agent)
      let created = false
      if (goal && goal.phase !== 'complete') {
        // The assistant may already have created a goal during this turn.
        if (rec.goalId !== goal.id) {
          rec.goalId = goal.id
          delete rec.lastError
          await this.persist()
        }
      } else {
        rec.adjusting = true
        try {
          goal = await this.goals.create(agent, {
            objective,
            maxGoalRounds: this.reviewLimits.maxTotalRounds,
          })
        } finally {
          delete rec.adjusting
        }
        if (!goal) throw new Error('native Goal.create returned no goal')
        if (!this.canRun(agent, rec)) {
          try {
            const live = this.goals.get(agent)
            if (live && live.id === goal.id && live.phase === 'active') {
              await this.goals.pause(agent, { id: live.id, revision: live.revision })
            }
          } catch {}
          if (rec.suspended && this.records.get(sessionId) === rec) {
            rec.goalId = goal.id
            this.queueSave()
          }
          throw new HttpError(409, 'Persistent mode stopped before its goal could be armed')
        }
        rec.goalId = goal.id
        rec.requestSeq = requestStart(agent.session, goal.id)
        delete rec.lastError
        await this.persist()
        created = true
      }
      await this.enqueueReconcile(agent)
      const live = this.goals.get(agent) ?? goal
      return {
        goalId: live.id,
        objective: live.objective ?? objective,
        phase: live.phase,
        activation: live.activation,
        created,
      }
    } catch (error) {
      if (startedHere && this.canRun(agent, rec)) {
        this.stopRecord(agent, sessionId, 'auto-enable-failed')
        await this.persist().catch(() => {})
      }
      throw error
    }
  }

  async setEnabled(sessionId, enabled, options = {}) {
    await this.ready
    if (this.disposed) throw new HttpError(503, 'continuous mode service is stopping')
    const agent = this.agents.get(sessionId)
    const origin = options.origin === 'auto' ? 'auto' : 'manual'
    if (enabled) {
      if (!agent) throw new HttpError(404, 'session is not active')
      if (!this.supportsBlindReview()) {
        throw new HttpError(503, 'native independent reviewer is unavailable; persistent mode was not enabled')
      }
      if (this.programOnly(agent)) {
        throw new HttpError(409, '当前预设只暴露 run_code，无法独立只读复核。请切换到 DSH 标准预设。')
      }
      if (origin === 'auto' && (!this.autoEnable || this.isDelegatedAgent(agent) || this.suppressed.has(sessionId))) {
        throw new HttpError(409, 'automatic enabling is not allowed in this session')
      }
      let changed = false
      if (origin === 'manual' && this.suppressed.delete(sessionId)) changed = true
      this.lastStops.delete(sessionId)
      let rec = this.records.get(sessionId)
      if (!rec) {
        rec = { phase: WORK_PHASE, reviewMode: true, startedAt: Date.now(), iteration: 0, roundsBanked: 0 }
        if (origin === 'auto') rec.automatic = true
        // An explicit toggle back on can resume the goal paused by OFF.
        // Rehydration and automatic activation never carry this authority.
        if (origin === 'manual' && this.goals.get(agent)?.phase === 'paused') rec.resumeRequested = true
        this.records.set(sessionId, rec)
        changed = true
      }
      if (rec.reviewMode !== true) {
        rec.reviewMode = true
        rec.startedAt ??= Date.now()
        rec.iteration ??= 0
        rec.roundsBanked ??= 0
        changed = true
      }
      if (this.pendingTeamRestores.delete(sessionId)) changed = true
      if (changed) {
        try {
          await this.persist()
        } catch (error) {
          if (this.records.get(sessionId) === rec) this.records.delete(sessionId)
          throw new HttpError(500, `could not persist continuous mode: ${errorText(error)}`)
        }
      }
      try {
        await this.ensureTeam(agent, rec)
      } catch (error) {
        if (this.records.get(sessionId) === rec) {
          this.stopRecord(agent, sessionId, 'team-enable-failed')
          await this.persist().catch(() => {})
        }
        throw new HttpError(500, errorText(error))
      }
      await this.enqueueReconcile(agent)
      return this.status(sessionId)
    }

    const rec = this.records.get(sessionId)
    let changed = false
    if (origin === 'manual' && this.suppressAutomatic(sessionId)) changed = true
    if (rec) {
      // Restore the user's own reasoning setting immediately; do not leave it
      // raised if a native pause or state write below takes time.
      this.stopRecord(agent, sessionId, origin === 'auto' ? 'auto-disabled' : 'disabled')
      this.pauseManagedGoal(agent, rec)
      changed = true
    }
    if (changed) {
      try {
        await this.persist()
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] could not save disabled state: ${errorText(error)}`)
      }
      if (rec && agent) {
        await this.queueTeamRestore(agent, sessionId)
        try {
          const goal = this.goals.get(agent)
          if (!this.records.has(sessionId) && goal && rec.goalId !== undefined && goal.id === rec.goalId && goal.phase === 'active') {
            await this.goals.pause(agent, { id: goal.id, revision: goal.revision })
          }
        } catch (error) {
          this.logger.warn?.(`[continuous-mode] could not pause the managed goal: ${errorText(error)}`)
        }
      }
    }
    return this.status(sessionId)
  }

  async handleHttp(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://dsh.internal')
      const path = url.pathname
      if (path === `${API_PREFIX}/status`) {
        if (request.method !== 'GET') {
          response.setHeader?.('allow', 'GET')
          throw new HttpError(405, 'method not allowed')
        }
        const sessionId = validateSessionId(url.searchParams.get('sessionId'))
        writeJson(response, 200, { ok: true, state: await this.status(sessionId) })
        return
      }
      if (path === `${API_PREFIX}/toggle`) {
        if (request.method !== 'POST') {
          response.setHeader?.('allow', 'POST')
          throw new HttpError(405, 'method not allowed')
        }
        if (request.headers?.['x-continuous-mode'] !== 'toggle') {
          throw new HttpError(403, 'missing same-origin request header')
        }
        const body = await readJsonBody(request)
        const sessionId = validateSessionId(body.sessionId)
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean')
        const state = await this.setEnabled(sessionId, body.enabled)
        writeJson(response, 200, { ok: true, state })
        return
      }
      if (path === `${API_PREFIX}/control`) {
        if (request.method !== 'POST') {
          response.setHeader?.('allow', 'POST')
          throw new HttpError(405, 'method not allowed')
        }
        if (request.headers?.['x-continuous-mode'] !== 'control') {
          throw new HttpError(403, 'missing same-origin request header')
        }
        const body = await readJsonBody(request)
        const sessionId = validateSessionId(body.sessionId)
        if (typeof body.action !== 'string' || !['pause', 'resume', 'reconcile', 'stop'].includes(body.action)) {
          throw new HttpError(400, 'action must be pause, resume, reconcile, or stop')
        }
        const state = await this.control(sessionId, body.action)
        writeJson(response, 200, { ok: true, state })
        return
      }
      throw new HttpError(404, 'not found')
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (!(error instanceof HttpError)) {
        this.logger.warn?.(`[continuous-mode] HTTP request failed: ${errorText(error)}`)
      }
      writeJson(response, status, { ok: false, error: error instanceof HttpError ? error.message : 'internal error' })
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const sessionId of [...this.reviewRuns.keys()]) this.cancelReview(sessionId)
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    for (const timer of this.wakeTimers.values()) clearTimeout(timer)
    this.wakeTimers.clear()
    for (const off of this.offFns.splice(0)) {
      try {
        if (typeof off === 'function') off()
        else off?.dispose?.()
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] listener cleanup failed: ${errorText(error)}`)
      }
    }
    try {
      this.unregisterPrompt?.()
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] prompt cleanup failed: ${errorText(error)}`)
    }
    try {
      this.unregisterHttp?.()
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] HTTP cleanup failed: ${errorText(error)}`)
    }
    try {
      this.unregisterTool?.()
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] tool cleanup failed: ${errorText(error)}`)
    }
    this.unregisterPrompt = undefined
    this.unregisterHttp = undefined
    this.unregisterTool = undefined
  }
}

const activeServices = new WeakMap()

function readAutoEnable(config) {
  const value = config?.autoEnable
  if (typeof value?.get === 'function') return value.get() === true
  return value === true
}

export function apply(ctx, config) {
  const previous = activeServices.get(ctx)
  if (previous) {
    try {
      previous.dispose()
    } catch {}
  }
  const service = new ContinuousModeService(ctx, {
    autoEnable: () => readAutoEnable(config),
    maxIterations: config?.maxIterations,
    maxWallMinutes: config?.maxWallMinutes,
    maxTotalRounds: config?.maxTotalRounds,
    maxReviewFailures: config?.maxReviewFailures,
    reviewTimeoutMinutes: config?.reviewTimeoutMinutes,
  })
  activeServices.set(ctx, service)
  // Cordis owns effect cleanup. A raw ctx.on('dispose') is not a substitute:
  // without an effect disposer the prefix route survives a hot reload.
  ctx.effect(() => {
    service.start()
    return () => {
      if (activeServices.get(ctx) === service) {
        service.dispose()
        activeServices.delete(ctx)
      }
    }
  })
}
