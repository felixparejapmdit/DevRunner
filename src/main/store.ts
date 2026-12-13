// Atomic JSON persistence in userData: write to a temp file, then rename over the real one.
import { app } from 'electron'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Project } from '../shared/types'

const file = () => join(app.getPath('userData'), 'devrunner.json')

export function loadProjects(): Project[] {
  let raw: string
  try { raw = readFileSync(file(), 'utf8') } catch { return [] } // first run
  try {
    return JSON.parse(raw).projects ?? []
  } catch {
    renameSync(file(), `${file()}.corrupt-${Date.now()}`) // keep the unreadable file instead of overwriting it
    return []
  }
}

export function saveProjects(projects: Project[]): void {
  const tmp = `${file()}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, projects }, null, 2))
  renameSync(tmp, file())
}
