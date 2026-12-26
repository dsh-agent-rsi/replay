import { compareWorkspaces, workspaceDiff } from './snapshots.mjs'

const USAGE_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']

function numericDelta(baseVal, varVal) {
  return Number.isFinite(baseVal) && Number.isFinite(varVal) ? varVal - baseVal : null
}

function allTouchedFiles(diff) {
  return [...diff.changedFiles, ...diff.addedFiles, ...diff.deletedFiles]
}

export function attachWorkspaceDiffs(arms, maxPatchBytes = 32768) {
  return arms.map(arm => ({
    ...arm,
    workspaceDiff: workspaceDiff(arm.result.cwd, {
      baseRef: arm.result.snapshot?.tree || arm.result.snapshot?.commit || 'HEAD',
      store: arm.result.store || null,
      maxPatchBytes
    })
  }))
}

export function buildComparison(arms, { compareFs = compareWorkspaces, maxPatchBytes = 32768, baselineGroup = null } = {}) {
  if (!Array.isArray(arms) || arms.length < 2)
    throw new Error('Comparison requires at least 2 arms')
  let baselineIdx = -1
  if (baselineGroup) {
    baselineIdx = arms.findIndex(a => a.role === 'baseline' || a.group === baselineGroup || a.name === baselineGroup)
    if (baselineIdx === -1) {
      return {
        baseline: baselineGroup,
        baselineMissing: true,
        deltas: []
      }
    }
  } else {
    baselineIdx = arms.findIndex(a => a.role === 'baseline')
    if (baselineIdx === -1) baselineIdx = 0
  }
  const baseline = arms[baselineIdx]
  const treatments = arms.filter((_, i) => i !== baselineIdx)
  const baseFiles = new Set(allTouchedFiles(baseline.workspaceDiff))

  const deltas = treatments.map(arm => {
    const varFiles = new Set(allTouchedFiles(arm.workspaceDiff))
    const changedFilesOnlyInBaseline = [...baseFiles].filter(f => !varFiles.has(f)).sort()
    const changedFilesOnlyInVariant = [...varFiles].filter(f => !baseFiles.has(f)).sort()
    const changedFilesInBoth = [...baseFiles].filter(f => varFiles.has(f)).sort()
    const usageDelta = {}
    for (const field of USAGE_FIELDS) {
      usageDelta[field] = numericDelta(baseline.result.usage?.[field], arm.result.usage?.[field])
    }
    const workspaceComparison = compareFs(baseline.result.cwd, arm.result.cwd, {
      maxPatchBytes,
      ...(baseline.workspaceDiff?.tree && { treeA: baseline.workspaceDiff.tree }),
      ...(arm.workspaceDiff?.tree && { treeB: arm.workspaceDiff.tree })
    })
    const treeDelta = (baseline.result.tree || arm.result.tree)
      ? {
          stepsDelta: numericDelta(baseline.result.tree?.steps, arm.result.tree?.steps),
          modelCallsDelta: numericDelta(baseline.result.tree?.modelCalls, arm.result.tree?.modelCalls),
          toolCallsDelta: numericDelta(baseline.result.tree?.toolCalls, arm.result.tree?.toolCalls),
          toolErrorsDelta: numericDelta(baseline.result.tree?.toolErrors, arm.result.tree?.toolErrors),
          subagentCountDelta: numericDelta(baseline.result.subagents?.count, arm.result.subagents?.count),
          usageDelta: Object.fromEntries(USAGE_FIELDS.map(field => [
            field,
            numericDelta(baseline.result.tree?.usage?.[field], arm.result.tree?.usage?.[field])
          ]))
        }
      : null
    return {
      name: arm.name,
      sameStatus: baseline.result.status === arm.result.status,
      sameFinalText: baseline.result.finalText === arm.result.finalText,
      sameWorkspace: workspaceComparison.sameWorkspace,
      stepsDelta: numericDelta(baseline.result.steps, arm.result.steps),
      modelCallsDelta: numericDelta(baseline.result.modelCalls, arm.result.modelCalls),
      toolCallsDelta: numericDelta(baseline.result.toolCalls, arm.result.toolCalls),
      toolErrorsDelta: numericDelta(baseline.result.toolErrors, arm.result.toolErrors),
      durationMsDelta: numericDelta(baseline.result.durationMs, arm.result.durationMs),
      usageDelta,
      ...(treeDelta && { treeDelta }),
      changedFilesOnlyInBaseline,
      changedFilesOnlyInVariant,
      changedFilesInBoth,
      filesDifferent: workspaceComparison.filesDifferent,
      crossDiff: workspaceComparison.patch,
      crossDiffTruncated: workspaceComparison.patchTruncated
    }
  })

  const groups = new Map()
  for (const arm of arms) {
    if (!arm.group) continue
    if (!groups.has(arm.group)) groups.set(arm.group, [])
    groups.get(arm.group).push(arm)
  }
  const stability = []
  for (const [group, members] of groups) {
    if (members.length < 2) continue
    const [first, ...rest] = members
    const firstTree = first.workspaceDiff?.tree
    stability.push({
      group,
      runs: members.length,
      allSameStatus: rest.every(m => m.result.status === first.result.status),
      allSameFinalText: rest.every(m => m.result.finalText === first.result.finalText),
      allSameWorkspace: rest.every(m => (firstTree && m.workspaceDiff?.tree)
        ? m.workspaceDiff.tree === firstTree
        : compareFs(first.result.cwd, m.result.cwd, { maxPatchBytes }).sameWorkspace)
    })
  }

  return {
    baseline: baseline.name,
    deltas,
    ...(stability.length && { stability })
  }
}
