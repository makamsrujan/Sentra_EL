import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FirebaseProvider } from './contexts/FirebaseContext';
import { AccessGate } from './components/AccessGate';
import './index.css';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  try {
    registerSW({ immediate: true });
  } catch {
    // Service worker registration skipped if unsupported in this context
  }
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <AccessGate><FirebaseProvider>
      <App />
    </FirebaseProvider></AccessGate>
  </ErrorBoundary>
);
