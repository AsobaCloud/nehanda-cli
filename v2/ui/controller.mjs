import { Controller } from '../lib/controller.mjs'
import fs from 'node:fs'

export class UiController {
  constructor(options) {
    this.provider = options.provider
    this.onPhase = options.onPhase
    this.onMessage = options.onMessage
    const innerOptions = { provider: this.provider }
    if (this.onPhase) innerOptions.onPhase = this.onPhase
    if (this.onMessage) innerOptions.onMessage = this.onMessage
    this.inner = new Controller(innerOptions)
  }

  startRun(task) {
    return this.inner.startRun(task)
  }

  cancel() {
    if (this.inner.cancel) this.inner.cancel()
  }

  getState() {
    return this.inner.getState()
  }
}

export function saveSession(controller, filePath) {
  const state = controller.getState()
  fs.writeFileSync(filePath, JSON.stringify(state))
}

export function loadSession(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}
