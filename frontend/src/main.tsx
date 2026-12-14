import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/latin.css'
import '@fontsource-variable/jetbrains-mono/latin.css'
import App from '@/App'
import { AppErrorBoundary } from '@/components/chrome/AppErrorBoundary'
import '@/index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>
)
