export type Status = 'Paused' | 'Starting' | 'Running' | 'Stopping' | 'Failed' | 'Completed'

export interface Detected {
  stack: string // Next.js, Vite, React, Node, Laravel, PHP, Django, FastAPI, Flask, Streamlit, Python, Rust, Docker, Unknown
  packageManager: string
  scripts: string[]
  command: string // may contain {PORT}
  installHint?: string
  ports: number[] // ports found in config files, tried first when allocating
  gitRemote?: string // https URL when it can be derived
  cwd?: string // runnable subfolder found by the deep probe, relative to the project ('' or absent = root)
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
  verified?: boolean // command + cwd reached Running once: Play reuses them as-is
  recipe?: RunRecipe // persisted after a recipe reaches Running
}

export type PortFlagStrategy = 'env_PORT' | 'cli_port' | 'cli_p' | 'artisan' | 'uvicorn' | 'streamlit' | 'static_fallback' | 'none'

export interface RunRecipe {
  workingDirectory: string
  command: string
  envOverrides: Record<string, string>
  portFlagStrategy: PortFlagStrategy
  stack: string
  installCommand?: string
}

export interface ResolverSettings {
  endpoint: string
  model: string
  apiKeyConfigured: boolean
}

export interface Runtime {
  status: Status
  url?: string
  error?: string
  phase?: string // sub-label while Starting: Installing deps…, Compiling…, Waiting for port…
}

export type ProjectView = Project & Runtime

export interface Bounds { x: number; y: number; width: number; height: number }
