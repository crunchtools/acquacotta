// Pass-through worker (caches nothing): required for Chrome to install the
// app, and only an installed app is offered in Android's share sheet.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js', { scope: '/' })
            .catch(e => console.warn('Service worker registration failed:', e));
    });
}
