export type Status = 'Paused' | 'Starting' | 'Running' | 'Stopping' | 'Failed'

export interface Detected {
  stack: string // Next.js, Vite, React, Node, Laravel, PHP, Django, FastAPI, Flask, Streamlit, Python, Rust, Docker, Unknown
  packageManager: string
  scripts: string[]
  command: string // may contain {PORT}
  installHint?: string
  ports: number[] // ports found in config files, tried first when allocating
  gitRemote?: string // https URL when it can be derived
}

export interface Project {
  id: string
  name: string
  path: string
  port: number // unique across all registered projects
  command: string
  cwd: string // relative to path, '' = root
  env: Record<string, string>
  detected: Detected
}

export interface Runtime {
  status: Status
  url?: string
  error?: string
}

export type ProjectView = Project & Runtime

export interface Bounds { x: number; y: number; width: number; height: number }
