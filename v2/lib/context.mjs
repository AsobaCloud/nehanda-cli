export function assembleDiagnoseRequest(options) {
  const systemMessage = {
    role: 'system',
    content: 'Synthesize the collected evidence to answer the original task. Review each relevant artifact and identify its source. Distinguish established facts from inferences and unresolved questions. State when the evidence does not establish a requested conclusion. Use source paths exactly as given. Give the user a substantive answer, with the applicable observed state, expected state, cause, and supporting evidence when those concepts fit the task.'
  }
  const payload = {
    task: options.task,
    evidence: options.evidence || [],
    recall: options.recall || []
  }
  const userMessage = { role: 'user', content: JSON.stringify(payload) }
  return [systemMessage, userMessage]
}

export function countEvidence(options) {
  return (options.evidence || []).length
}
