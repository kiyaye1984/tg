import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Ignore third-party browser extension scripts (e.g., MetaMask inpage.js) that fail inside sandboxed iframes
function isExtensionNoise(msg: unknown, source?: string, stack?: string): boolean {
  const text = typeof msg === 'string' ? msg : '';
  const hasExtSource =
    (typeof source === 'string' && source.startsWith('chrome-extension://')) ||
    (typeof stack === 'string' && stack.includes('chrome-extension://'));
  return hasExtSource && text.includes('Failed to connect to MetaMask');
}

window.addEventListener(
  'error',
  (event) => {
    const errStack = event.error instanceof Error ? event.error.stack : undefined;
    if (isExtensionNoise(event.message, event.filename, errStack)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },
  true,
);

window.addEventListener(
  'unhandledrejection',
  (event) => {
    const reason = event.reason as { message?: string; stack?: string } | string | undefined;
    const msg = typeof reason === 'string' ? reason : reason?.message ?? '';
    const stack = typeof reason === 'object' && reason ? reason.stack : undefined;
    if (isExtensionNoise(msg, undefined, stack)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },
  true,
);

createRoot(document.getElementById('root')!).render(<App />);
