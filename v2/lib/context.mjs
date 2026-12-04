export function assembleDiagnoseRequest(options) {
  const systemMessage = {
    role: 'system',
    content: 'You are the Diagnose phase. Produce a substantive synthesis grounded in the task and the provided evidence artifacts.'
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
