// Typed, minimal bridge: the renderer gets these functions and nothing else from Node/Electron.
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Bounds, ProjectView, ResolverSettings } from '../shared/types'

type AddResult = { added: string[]; skipped: string[] }
export type PreviewState = { url: string; canBack: boolean; canForward: boolean }

function on<A extends unknown[]>(channel: string) {
  return (cb: (...args: A) => void) => {
    const h = (_e: unknown, ...args: unknown[]) => cb(...(args as A))
    ipcRenderer.on(channel, h)
    return () => { ipcRenderer.removeListener(channel, h) }
  }
}

const api = {
  list: (): Promise<ProjectView[]> => ipcRenderer.invoke('projects:list'),
  pickFolders: (): Promise<AddResult> => ipcRenderer.invoke('projects:pick'),
  addPaths: (paths: string[]): Promise<AddResult> => ipcRenderer.invoke('projects:add', paths),
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  update: (id: string, patch: { command?: string; cwd?: string; port?: number; env?: Record<string, string> }): Promise<void> =>
    ipcRenderer.invoke('projects:update', id, patch),
  getResolverSettings: (): Promise<ResolverSettings> => ipcRenderer.invoke('settings:resolver:get'),
  saveResolverSettings: (settings: { endpoint: string; model: string; apiKey?: string; clearApiKey?: boolean }): Promise<ResolverSettings> =>
    ipcRenderer.invoke('settings:resolver:save', settings),
  remove: (id: string): Promise<void> => ipcRenderer.invoke('projects:remove', id),
  play: (id: string): Promise<void> => ipcRenderer.invoke('run:play', id),
  pause: (id: string): Promise<void> => ipcRenderer.invoke('run:pause', id),
  retry: (id: string): Promise<void> => ipcRenderer.invoke('run:retry', id),
  pickFile: (id: string): Promise<boolean> => ipcRenderer.invoke('run:pickFile', id),
  logs: (id: string): Promise<string> => ipcRenderer.invoke('run:logs', id),
  openFolder: (id: string) => ipcRenderer.invoke('shell:openFolder', id),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),

  ptyOpen: (id: string): Promise<void> => ipcRenderer.invoke('pty:open', id),
  ptyWrite: (id: string, data: string) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id: string, cols: number, rows: number) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id: string) => ipcRenderer.send('pty:kill', id),

  previewLoad: (url: string): Promise<void> => ipcRenderer.invoke('preview:load', url),
  previewBounds: (b: Bounds) => ipcRenderer.send('preview:bounds', b),
  previewHide: () => ipcRenderer.send('preview:hide'),
  previewNav: (action: 'back' | 'forward' | 'reload' | 'devtools') => ipcRenderer.send('preview:nav', action),

  onProjects: on<[ProjectView[]]>('projects'),
  onLog: on<[string, string]>('logs'),
  onNotice: on<[string]>('notice'),
  onPtyData: on<[string, string]>('pty:data'),
  onPtyExit: on<[string]>('pty:exit'),
  onPreviewState: on<[PreviewState]>('preview:state')
}

contextBridge.exposeInMainWorld('api', api)
export type Api = typeof api
