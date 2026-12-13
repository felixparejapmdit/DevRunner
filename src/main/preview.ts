// Embedded live preview: one isolated WebContentsView positioned over the renderer's preview pane.
import { WebContentsView, type BrowserWindow } from 'electron'
import type { Bounds } from '../shared/types'

let view: WebContentsView | null = null
const isHttp = (url: string) => /^https?:\/\//i.test(url)

export function createPreview(win: BrowserWindow, send: (ch: string, ...args: unknown[]) => void, openExternal: (url: string) => void) {
  const ensure = () => {
    if (view) return view
    view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    view.setVisible(false)
    const wc = view.webContents
    wc.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })
    const report = () =>
      send('preview:state', { url: wc.getURL(), canBack: wc.navigationHistory.canGoBack(), canForward: wc.navigationHistory.canGoForward() })
    wc.on('did-navigate', report)
    wc.on('did-navigate-in-page', report)
    win.contentView.addChildView(view)
    return view
  }

  return {
    load(url: string) {
      if (!isHttp(url)) return
      ensure().webContents.loadURL(url).catch(() => { /* server not answering yet; Refresh retries */ })
    },
    bounds(b: Bounds) {
      const v = ensure()
      v.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.max(0, Math.round(b.width)), height: Math.max(0, Math.round(b.height)) })
      v.setVisible(true)
    },
    hide: () => view?.setVisible(false),
    nav(action: 'back' | 'forward' | 'reload' | 'devtools') {
      const wc = view?.webContents
      if (!wc) return
      if (action === 'back') wc.navigationHistory.goBack()
      else if (action === 'forward') wc.navigationHistory.goForward()
      else if (action === 'reload') wc.reloadIgnoringCache()
      else wc.isDevToolsOpened() ? wc.closeDevTools() : wc.openDevTools({ mode: 'detach' })
    },
    currentUrl: () => view?.webContents.getURL() ?? ''
  }
}
