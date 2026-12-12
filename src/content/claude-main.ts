/**
 * Runs in the page's MAIN world at document_start on claude.ai/code*.
 * It wraps the page's own web-notification calls so AgentDock learns when
 * claude.ai itself decided to notify the user. The original call always
 * proceeds unchanged; nothing is blocked, spoofed or stored here.
 * Only {title, body} are forwarded, via window.postMessage, to the isolated
 * content script, which classifies them and discards the text.
 */
(() => {
  const MARK = '__agentdock_notif__';
  const w = window as unknown as Record<string, unknown>;
  if (w[MARK]) return;
  w[MARK] = true;

  const forward = (title: unknown, options: unknown) => {
    const body = (options && typeof options === 'object' && 'body' in options ? String((options as { body: unknown }).body ?? '') : '');
    window.postMessage({ [MARK]: true, title: String(title ?? '').slice(0, 200), body: body.slice(0, 300) }, window.location.origin);
  };

  const Orig = window.Notification;
  if (typeof Orig === 'function') {
    const Wrapped = function (this: unknown, title: string, options?: NotificationOptions) {
      try { forward(title, options); } catch { /* never break the page */ }
      return new Orig(title, options);
    } as unknown as typeof Notification;
    Object.setPrototypeOf(Wrapped, Orig);
    Wrapped.prototype = Orig.prototype;
    Object.defineProperty(Wrapped, 'permission', { get: () => Orig.permission });
    (Wrapped as unknown as { requestPermission: typeof Notification.requestPermission }).requestPermission = Orig.requestPermission.bind(Orig);
    window.Notification = Wrapped;
  }

  const proto = (window as unknown as { ServiceWorkerRegistration?: { prototype: ServiceWorkerRegistration } }).ServiceWorkerRegistration?.prototype;
  if (proto && typeof proto.showNotification === 'function') {
    const origShow = proto.showNotification;
    proto.showNotification = function (this: ServiceWorkerRegistration, title: string, options?: NotificationOptions) {
      try { forward(title, options); } catch { /* ignore */ }
      return origShow.call(this, title, options);
    };
  }
  document.documentElement.dataset.agentdockHook = '1';
})();
