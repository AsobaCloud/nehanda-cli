import { startApp } from '../lib/app.mjs'
import { getPackageVersion } from '../lib/version.mjs'
import { Controller } from './lib/controller.mjs'
import { createOpenAICompatProvider } from './lib/providers/openai.mjs'

export function attachApp(controller, app) {
  const originalRecord = controller.record.bind(controller)
  controller.record = (entry) => {
    if (entry && entry.type === 'tool_execution') {
      app.addToolStart(entry.tool)
      app.addToolResult(entry.tool, JSON.stringify(entry.result), false)
    }
    return originalRecord(entry)
  }
  controller.onPhase = (phase) => {
    app.addSystemMessage('Phase: ' + phase)
  }
  controller.onMessage = (content) => {
    app.addAssistantMessage(content)
  }
}

function resolveProviderConfig() {
  return {
    baseUrl: process.env.V2_BASE_URL || 'http://localhost:11434/v1',
    apiKey: process.env.V2_API_KEY || 'ollama',
    model: process.env.V2_MODEL || 'llama3'
  }
}

export function main(config) {
  if (!config) config = resolveProviderConfig()
  const provider = createOpenAICompatProvider(config)
  const controller = new Controller({ provider: provider })
  const app = startApp({
    version: getPackageVersion(),
    provider: 'openai_compatible',
    wireModel: config.model,
    endpoint: config.baseUrl + '/chat/completions',
    dbPath: undefined,
    cwd: process.cwd(),
    bare: false,
    permissionMode: 'default',
    onUserInput: async (text) => {
      if (text.charAt(0) === '/') {
        if (text === '/exit' || text === '/quit') {
          app.exit()
        } else {
          app.addSystemMessage('v2 slash commands: /exit, /quit, /help')
        }
        return
      }
      const run = controller.startRun(text)
      if (run && typeof run.then === 'function') {
        run.then(undefined, (e) => { app.addSystemMessage('Error: ' + e.message) })
      }
    },
    onExit: () => {}
  })
  attachApp(controller, app)
  return app
}
