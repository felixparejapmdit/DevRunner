import { createRoot } from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './index.css'
import App from './App'

createRoot(document.getElementById('root')!).render(<App />)
