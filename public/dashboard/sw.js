/*
 * A deliberately empty service worker. Browsers want one before they offer "Add to Home Screen",
 * but this dashboard shows guests' names, phone numbers and orders, so nothing is cached here:
 * every request goes straight to the network, exactly as it would without a service worker, and
 * the app does not work offline. The empty fetch handler is on purpose (it never calls
 * respondWith, so the browser carries on as normal).
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
