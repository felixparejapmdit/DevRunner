// Atomic JSON persistence in userData: write to a temp file, then rename over the real one.
import { app } from 'electron'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Project } from '../shared/types'

export interface ResolverConfig { endpoint: string; model: string }
interface Database { version?: number; projects?: Project[]; resolver?: ResolverConfig }

const file = () => join(app.getPath('userData'), 'devrunner.json')

function readDatabase(): Database {
  try { return JSON.parse(readFileSync(file(), 'utf8')) as Database } catch { return {} }
}

function writeDatabase(data: Database): void {
  const tmp = `${file()}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...data, version: 1 }, null, 2))
  renameSync(tmp, file())
}

export function loadProjects(): Project[] {
  let raw: string
  try { raw = readFileSync(file(), 'utf8') } catch { return [] } // first run
  try {
    const projects = (JSON.parse(raw) as Database).projects
    return Array.isArray(projects) ? projects : []
  } catch {
    renameSync(file(), `${file()}.corrupt-${Date.now()}`) // keep the unreadable file instead of overwriting it
    return []
  }
}

export function loadResolverConfig(): ResolverConfig {
  const value = readDatabase().resolver
  return {
    endpoint: typeof value?.endpoint === 'string' ? value.endpoint : '',
    model: typeof value?.model === 'string' ? value.model : ''
  }
}

export function saveProjects(projects: Project[]): void {
  writeDatabase({ ...readDatabase(), projects })
}

export function saveResolverConfig(resolver: ResolverConfig): void {
  writeDatabase({ ...readDatabase(), resolver })
}
