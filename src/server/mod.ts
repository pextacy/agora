// Moderator menu actions and form submissions. Every handler returns a UiResponse.
import {context, reddit, redis} from '@devvit/web/server'
import type {T3, UiResponse} from '@devvit/web/shared'
import {answerKey, rankOf} from '../cluster/index.ts'
import type {Cluster, ModDecisions} from '../cluster/types.ts'
import {rollover} from '../schedule/rollover.ts'
import {FormName} from '../shared/api.ts'
import {getAllAnswers} from './answers.ts'
import {
  getBoard,
  getModDecisions,
  previewClusters,
  removeTile,
  saveModDecisions,
} from './board.ts'
import {
  createDailyPost,
  ensureInitialised,
  getCurrentDay,
  getDayForPost,
  getDayMeta,
} from './days.ts'
import {logModAction} from './features/mod-audit-log-store.ts'
import {K} from './keys.ts'
import {filterAnswer} from './moderation.ts'

const reviewOptionsMax = 30
const promptMax = 80
/** Most variant keys stored per side of a merge (keeps saved decisions small). */
const mergeVariantsMax = 10
/** Separates the post id from the tile key in remove-tile option values. */
const optionSep = '|'

function toast(text: string, success = false): UiResponse {
  return {showToast: {text, appearance: success ? 'success' : 'neutral'}}
}

/** Returns the post's URL if it still exists and is not removed, else null. */
async function livePostUrl(postId: string): Promise<string | null> {
  try {
    const post = await reddit.getPostById(postId as T3)
    if (post.removed || post.isRemoved()) return null
    return post.url
  } catch {
    return null
  }
}

export async function onMenuNewPost(): Promise<UiResponse> {
  const {day} = await ensureInitialised(Date.now())
  const meta = await getDayMeta(day)
  if (!meta) return toast(`Day ${day} is not set up yet. Try again shortly.`)
  if (meta.postId) {
    const url = await livePostUrl(meta.postId)
    if (url) {
      return {...toast(`Day ${day}'s post already exists.`), navigateTo: url}
    }
  }
  const post = await createDailyPost(day)
  await logModAction({action: 'post_created', target: `Day ${day}`})
  return {...toast(`Posted Agora Day ${day}.`, true), navigateTo: post.url}
}

/** The cluster that currently holds `key`, as its key or as one of its variants. */
function clusterOf(
  clusters: readonly Cluster[],
  key: string,
): Cluster | undefined {
  return (
    clusters.find(c => c.key === key) ??
    clusters.find(c => Object.hasOwn(c.variants, key))
  )
}

/**
 * Every key a cluster may be known by at rollover: a cluster's key is its most
 * common variant, which can change as answers keep arriving, so decisions are
 * saved for all of its variants (most common first), not just today's key.
 */
function keysOf(c: Cluster, max = Number.POSITIVE_INFINITY): string[] {
  const vs = Object.entries(c.variants)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k]) => k)
  return [...new Set([c.key, ...vs])].slice(0, max)
}

function mergeLines(decisions: ModDecisions | null, raw: Cluster[]): string {
  if (!decisions) return ''
  const lines = new Set<string>()
  for (const [from, into] of decisions.merges) {
    const f = clusterOf(raw, from)
    const t = clusterOf(raw, into)
    if (!f || !t || f === t) continue
    lines.add(`${f.label} > ${t.label}`)
  }
  return [...lines].join('\n')
}

export async function onMenuReview(): Promise<UiResponse> {
  const day = await getCurrentDay()
  if (day < 1) return toast('Agora is not set up yet.')
  const meta = await getDayMeta(day)
  const answers = Object.values(await getAllAnswers(day))
  if (answers.length === 0) return toast(`No answers for Day ${day} yet.`)

  const saved = await getModDecisions(day)
  const raw = previewClusters(answers, null)
  // Show merges applied but rejections still listed, so mods can un-reject.
  const shown = previewClusters(answers, {
    rejected: [],
    merges: saved?.merges ?? [],
  }).slice(0, reviewOptionsMax)
  const savedRejected = saved?.rejected ?? []
  const rejected = shown
    .filter(c => keysOf(c).some(k => savedRejected.includes(k)))
    .map(c => c.key)

  return {
    showForm: {
      name: FormName.Review,
      form: {
        title: `Review Day ${day} answers`,
        description: `“${meta?.prompt ?? ''}” · ${answers.length} answers. Changes apply when the board is built at rollover.`,
        acceptLabel: 'Save',
        fields: [
          {
            // Single fixed option: tells the submit handler which day this
            // review was for (a disabled field's value may not be sent back).
            type: 'select',
            name: 'day',
            label: 'Day',
            required: true,
            options: [{label: `Day ${day}`, value: String(day)}],
            defaultValue: [String(day)],
          },
          {
            type: 'select',
            name: 'reject',
            label: 'Reject these groups',
            helpText: 'Selected groups never appear on the board.',
            multiSelect: true,
            options: shown.map(c => ({
              label: `${c.label} (${c.count})`,
              value: c.key,
            })),
            defaultValue: rejected,
          },
          {
            type: 'paragraph',
            name: 'merges',
            label: 'Merge groups',
            helpText: 'One per line: from label > into label',
            defaultValue: mergeLines(saved, raw),
          },
        ],
      },
    },
  }
}

function nearestKey(raw: Cluster[], text: string): string | null {
  const hit = rankOf(raw, text)
  if (hit) return hit.cluster.key
  const key = answerKey(text)
  return raw.some(c => c.key === key) ? key : null
}

export async function onFormReview(values: {
  reject?: string[]
  merges?: string
  /** Day the form was opened for (fixed single-option select). */
  day?: string[]
}): Promise<UiResponse> {
  const day = await getCurrentDay()
  if (day < 1) return toast('Agora is not set up yet.')
  const formDay = Number.parseInt(values.day?.[0] ?? '', 10)
  const reviewed = Number.isInteger(formDay) ? formDay : day
  const closed =
    reviewed !== day || (await redis.exists(K.rolloverDone(day))) > 0
  if (closed || (await redis.get(K.rolloverLock))) {
    return toast(
      closed
        ? `Day ${reviewed} has closed and its board is built, so nothing was saved. Use "Remove an answer from this board" on the Day ${reviewed + 1} post.`
        : 'The day is rolling over right now, so nothing was saved. Try again in a minute.',
    )
  }
  const answers = Object.values(await getAllAnswers(day))
  const raw = previewClusters(answers, null)

  const rejectedGroups = new Set<Cluster>()
  for (const k of values.reject ?? []) {
    const c = clusterOf(raw, k)
    if (c) rejectedGroups.add(c)
  }
  const rejected = [...new Set([...rejectedGroups].flatMap(c => keysOf(c)))]
  const merges: [string, string][] = []
  const mergedPairs = new Set<string>()
  const skipped: string[] = []
  for (const line of (values.merges ?? '').split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('>')
    const fromText = parts[0]?.trim() ?? ''
    const intoText = parts.slice(1).join('>').trim()
    const fromKey = fromText ? nearestKey(raw, fromText) : null
    const intoKey = intoText ? nearestKey(raw, intoText) : null
    const from = fromKey ? clusterOf(raw, fromKey) : undefined
    const into = intoKey ? clusterOf(raw, intoKey) : undefined
    if (!from || !into || from === into) {
      skipped.push(line.trim())
      continue
    }
    const pair = `${from.key}\n${into.key}`
    if (mergedPairs.has(pair)) continue
    mergedPairs.add(pair)
    // Every from-variant x into-variant pair, so the merge still applies if
    // either group's key changes before rollover (unknown keys are ignored).
    for (const f of keysOf(from, mergeVariantsMax))
      for (const t of keysOf(into, mergeVariantsMax)) merges.push([f, t])
  }

  await saveModDecisions(day, {rejected, merges})
  await logModAction({
    action: 'review_saved',
    target: `Day ${day}`,
    detail: `${rejectedGroups.size} rejected, ${mergedPairs.size} merged`,
  })
  const summary = `Saved: ${rejectedGroups.size} rejected, ${mergedPairs.size} merged.`
  const extra = skipped.length
    ? ` Skipped ${skipped.length} line(s) that matched no group: ${skipped.slice(0, 3).join('; ')}`
    : ''
  return toast(`${summary}${extra}`, skipped.length === 0)
}

export async function onMenuQueuePrompt(): Promise<UiResponse> {
  return {
    showForm: {
      name: FormName.QueuePrompt,
      form: {
        title: 'Queue an Agora prompt',
        acceptLabel: 'Queue',
        fields: [
          {
            type: 'string',
            name: 'prompt',
            label: 'Prompt',
            placeholder: 'Name something you always forget at home',
            helpText: `Max ${promptMax} characters; it will be asked on the next free day`,
            required: true,
          },
        ],
      },
    },
  }
}

export async function onFormQueuePrompt(values: {
  prompt?: string
}): Promise<UiResponse> {
  const res = filterAnswer(values.prompt ?? '', promptMax)
  if (!res.ok) {
    if (res.code === 'empty') return toast('The prompt is empty.')
    if (res.code === 'too_long')
      return toast(`Prompts must be ${promptMax} characters or fewer.`)
    return toast(`That prompt can't be used: ${res.reason}`)
  }
  const prompt = res.clean
  if ((await redis.zScore(K.promptQueue, prompt)) !== undefined)
    return toast('That prompt is already queued.')
  await redis.zAdd(K.promptQueue, {member: prompt, score: Date.now()})
  const rank = await redis.zRank(K.promptQueue, prompt)
  const position = (rank ?? (await redis.zCard(K.promptQueue)) - 1) + 1
  await logModAction({action: 'prompt_queued', target: prompt})
  return toast(`Queued at position ${position}.`, true)
}

export async function onMenuRolloverNow(): Promise<UiResponse> {
  const day = await getCurrentDay()
  if (day < 1) return toast('Agora is not set up yet.')
  return {
    showForm: {
      name: FormName.Rollover,
      form: {
        title: `End Day ${day} now?`,
        description: `This closes Day ${day}'s answers, builds its board and starts Day ${day + 1} with a new post. It cannot be undone.`,
        acceptLabel: 'Roll over',
        fields: [
          {
            type: 'boolean',
            name: 'confirm',
            label: `Yes, end Day ${day} now`,
            defaultValue: false,
          },
        ],
      },
    },
  }
}

export async function onFormRollover(values: {
  confirm?: boolean
}): Promise<UiResponse> {
  if (!values.confirm) return toast('Rollover cancelled.')
  const res = await rollover(Date.now(), {force: true})
  if (res.rolled)
    await logModAction({action: 'rollover_now', target: `Day ${res.fromDay}`})
  if (!res.rolled) {
    return toast(`Nothing to roll over${res.reason ? `: ${res.reason}` : '.'}`)
  }
  const text = `Started Day ${res.toDay}${res.seeded ? ' (seeded board)' : ''}.`
  if (res.postUrl) return {...toast(text, true), navigateTo: res.postUrl}
  return toast(`${text} Post creation failed. Use "Create today's post".`)
}

export async function onMenuRemoveTile(targetId: string): Promise<UiResponse> {
  const postDay = await getDayForPost(targetId)
  if (postDay === null) return toast('This is not an Agora post.')
  const board = await getBoard(postDay - 1)
  if (!board || board.tiles.length === 0)
    return toast('This post has no board tiles.')
  return {
    showForm: {
      name: FormName.RemoveTile,
      form: {
        title: `Remove a tile from Day ${postDay}`,
        description: `“${board.prompt}”. The tile disappears for everyone; scores already earned are kept.`,
        acceptLabel: 'Remove',
        fields: [
          {
            type: 'select',
            name: 'tile',
            label: 'Tile',
            required: true,
            // The post id rides along in each value: form submissions carry
            // no post context, and a disabled field may not be sent back.
            options: board.tiles.map(t => ({
              label: `${t.label} (${t.share}%)`,
              value: `${targetId}${optionSep}${t.key}`,
            })),
          },
          {
            type: 'string',
            name: 'postId',
            label: 'Post',
            disabled: true,
            defaultValue: targetId,
          },
        ],
      },
    },
  }
}

export async function onFormRemoveTile(values: {
  tile?: string[]
  postId?: string
}): Promise<UiResponse> {
  const picked = values.tile?.[0] ?? ''
  const sep = picked.indexOf(optionSep)
  const postId =
    (sep > 0 ? picked.slice(0, sep) : '') || values.postId || context.postId
  const key = sep >= 0 ? picked.slice(sep + 1) : picked
  if (!postId || !key) return toast('Pick a tile to remove.')
  const postDay = await getDayForPost(postId)
  if (postDay === null) return toast('This is not an Agora post.')
  const before = await getBoard(postDay - 1)
  const tile = before?.tiles.find(t => t.key === key)
  if (!before || !tile) return toast('That tile is already gone.')
  await removeTile(postDay - 1, key)
  await logModAction({
    action: 'tile_removed',
    target: `Day ${postDay}`,
    detail: tile.label,
  })
  return toast(`Removed “${tile.label}” from Day ${postDay}'s board.`, true)
}
