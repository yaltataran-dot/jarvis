import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './ui/ErrorBoundary.tsx'
import { installFaultLog } from './lib/faultLog.ts'
import { domRepairs, installDomGuard } from './lib/domGuard.ts'
import { embedRequest } from './ui/embed.ts'

installFaultLog()
// Before React's first commit: a page translator that ignores translate="no"
// must not be able to take the interface (and the voice loop) down. See domGuard.ts.
installDomGuard()
Object.defineProperty(window, '__jarvisDomRepairs', { configurable: true, get: domRepairs })

const { embedded } = embedRequest(location.search, window.parent !== window)

// The panel's emblem (`/?embed=core`): no ground of his own from the first
// paint, so the frame is never a dark square on the panel's menu.
if (embedded) document.documentElement.dataset.embed = 'core'

// The interface's fonts, asked for from here rather than imported by
// index.css: a stylesheet in the page holds every script until it arrives, and
// a slow Google Fonts kept him from starting at all (the panel's emblem said
// he had not loaded). Added now, it holds nothing; the text shows in the
// fallback font until it comes (display=swap). The emblem draws no text and
// does not ask for it.
if (!embedded) {
  const fonts = document.createElement('link')
  fonts.rel = 'stylesheet'
  fonts.href =
    'https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@300;400;600&family=JetBrains+Mono:wght@300;400&display=swap'
  document.head.append(fonts)
}

// Deliberately no StrictMode: its double-invoked effects would open the
// microphone and arm the wake-word engine twice, and the second subscription
// steals the audio stream from the first.
createRoot(document.getElementById('root')!).render(
  <ErrorBoundary scope="ui">
    <App />
  </ErrorBoundary>,
)
