export function viewLines(state) {
  const lines = []
  lines.push('Phase: ' + (state.phase || 'idle'))
  const messages = state.messages || []
  for (const m of messages) {
    lines.push(String(m))
  }
  return lines
}
