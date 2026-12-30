/*
 * dsh-agy-bridge — Web Client status badge.
 *
 * A classic script (not an ES module) registering a lazy factory in the
 * page's module table. It adds one restrained, read-only badge below the
 * composer that refreshes /ext/agy-bridge/status on visibility/focus/poll.
 * When the target slot is absent or the host changes shape, it stays a
 * silent no-op and never throws during page load.
 */
(function () {
  'use strict';

  if (typeof window === 'undefined') return;
  var loader = window.__ModuleLoader__;
  if (!loader || typeof loader.load !== 'function') return;

  loader.load({
    id: 'dsh-agy-bridge',
    factory: function (require) {
      var React;
      try {
        React = require('react');
      } catch (_) {
        React = null;
      }
      if (
        !React ||
        typeof React.createElement !== 'function' ||
        typeof React.useState !== 'function' ||
        typeof React.useEffect !== 'function'
      ) {
        return { inject: [], apply: function () {} };
      }

      var h = React.createElement;
      var STATUS_PATH = '/ext/agy-bridge/status';
      var POLL_MS = 15000;
      var TARGET_SLOT = 'conversation.composer.dock';
      var TONES = {
        ok: '#16a34a',
        warn: '#d97706',
        off: '#ef4444',
        muted: '#9ca3af',
      };
      var LOADING_STATE = { phase: 'loading', data: null };
      var BADGE_STYLE = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        boxSizing: 'border-box',
        height: '20px',
        padding: '0 8px',
        borderRadius: '999px',
        border: '1px solid rgba(127, 127, 127, 0.22)',
        background: 'rgba(127, 127, 127, 0.08)',
        color: 'var(--dsw-alias-label-secondary, #71717a)',
        fontFamily: 'inherit',
        fontSize: '11px',
        lineHeight: '18px',
        fontWeight: 500,
        letterSpacing: '0.01em',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        cursor: 'default',
        verticalAlign: 'middle',
      };

      function dotStyle(color) {
        return {
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          background: color,
          flex: '0 0 auto',
        };
      }

      function readCount(value) {
        return typeof value === 'number' && isFinite(value) && value >= 0
          ? Math.floor(value)
          : 0;
      }

      function readText(value, maxLength) {
        return typeof value === 'string' && value.length > 0
          ? value.slice(0, maxLength)
          : null;
      }

      function normalizePayload(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        var lastActivityAt =
          typeof raw.lastActivityAt === 'number' &&
          isFinite(raw.lastActivityAt) &&
          raw.lastActivityAt >= 0
            ? Math.floor(raw.lastActivityAt)
            : null;
        return {
          version: readText(raw.version, 40) || '',
          gateway: raw.gatewayPeerConnected === true,
          agy: raw.agyReverseConnected === true,
          pendingApprovals: readCount(raw.pendingApprovals),
          pendingQuestions: readCount(raw.pendingQuestions),
          activeRequests: readCount(raw.activeRequests),
          lastActivityAt: lastActivityAt,
          lastError: readText(raw.lastError, 120),
        };
      }

      function sameStatus(a, b) {
        return (
          a.version === b.version &&
          a.gateway === b.gateway &&
          a.agy === b.agy &&
          a.pendingApprovals === b.pendingApprovals &&
          a.pendingQuestions === b.pendingQuestions &&
          a.activeRequests === b.activeRequests &&
          a.lastActivityAt === b.lastActivityAt &&
          a.lastError === b.lastError
        );
      }

      function describe(state) {
        if (state.phase === 'loading') {
          return {
            label: 'Bridge',
            tone: 'muted',
            title: 'Checking local DSH bridge status…',
          };
        }
        if (state.phase !== 'ready' || !state.data) {
          return {
            label: 'Bridge unavailable',
            tone: 'muted',
            title: 'Local DSH bridge status is unavailable.',
          };
        }
        var data = state.data;
        var online = (data.gateway ? 1 : 0) + (data.agy ? 1 : 0);
        var label = online === 2 ? 'Bridge ready' : online === 1 ? 'Bridge partial' : 'Bridge offline';
        var tone = online === 2 ? 'ok' : online === 1 ? 'warn' : 'off';
        var lines = [
          'DSH bridge' + (data.version ? ' v' + data.version : ''),
          'DSH gateway: ' + (data.gateway ? 'connected' : 'offline'),
          'AGY reverse: ' + (data.agy ? 'connected' : 'offline'),
          'Pending: ' + data.pendingApprovals + ' approvals, ' + data.pendingQuestions + ' questions',
          'Active requests: ' + data.activeRequests,
        ];
        if (data.lastError) lines.push('Last error: ' + data.lastError);
        var title = lines.join('\n');
        return {
          label: label,
          tone: tone,
          title: title,
          aria: label + '. ' + lines.join('. '),
        };
      }

      function BridgeStatusBadge() {
        var pair = React.useState(LOADING_STATE);
        var state = pair[0];
        var setState = pair[1];

        React.useEffect(function () {
          var disposed = false;
          var inFlight = null;
          var timer = 0;
          var hasDocument = typeof document !== 'undefined';
          var hasWindow = typeof window !== 'undefined';

          function isHidden() {
            return hasDocument && document.visibilityState === 'hidden';
          }

          function publish(next) {
            if (disposed) return;
            setState(function (previous) {
              if (
                previous.phase === next.phase &&
                (next.phase !== 'ready' || sameStatus(previous.data, next.data))
              ) {
                return previous;
              }
              return next;
            });
          }

          function refresh() {
            if (disposed || isHidden()) return;
            if (typeof fetch !== 'function') {
              publish({ phase: 'unavailable', data: null });
              return;
            }
            if (inFlight) {
              try {
                inFlight.abort();
              } catch (_) {}
              inFlight = null;
            }
            var controller = typeof AbortController === 'function' ? new AbortController() : null;
            inFlight = controller;
            var options = {
              method: 'GET',
              cache: 'no-store',
              credentials: 'same-origin',
              headers: { Accept: 'application/json' },
            };
            if (controller) options.signal = controller.signal;

            var request;
            try {
              request = fetch(STATUS_PATH, options);
            } catch (_) {
              publish({ phase: 'unavailable', data: null });
              return;
            }

            Promise.resolve(request)
              .then(function (response) {
                if (!response || !response.ok) throw new Error('status');
                return response.json();
              })
              .then(function (payload) {
                if (disposed || (controller && controller.signal.aborted)) return;
                var data = normalizePayload(payload);
                if (!data) throw new Error('status');
                publish({ phase: 'ready', data: data });
              })
              .catch(function () {
                if (disposed || (controller && controller.signal.aborted)) return;
                publish({ phase: 'unavailable', data: null });
              })
              .then(function () {
                if (inFlight === controller) inFlight = null;
              });
          }

          function onVisibility() {
            if (!isHidden()) refresh();
          }
          function onFocus() {
            refresh();
          }
          function onOnline() {
            refresh();
          }

          refresh();
          timer = setInterval(function () {
            if (!isHidden()) refresh();
          }, POLL_MS);
          if (hasDocument && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', onVisibility);
          }
          if (hasWindow && typeof window.addEventListener === 'function') {
            window.addEventListener('focus', onFocus);
            window.addEventListener('online', onOnline);
          }

          return function () {
            disposed = true;
            clearInterval(timer);
            if (hasDocument && typeof document.removeEventListener === 'function') {
              document.removeEventListener('visibilitychange', onVisibility);
            }
            if (hasWindow && typeof window.removeEventListener === 'function') {
              window.removeEventListener('focus', onFocus);
              window.removeEventListener('online', onOnline);
            }
            if (inFlight) {
              try {
                inFlight.abort();
              } catch (_) {}
              inFlight = null;
            }
          };
        }, []);

        var info = describe(state);
        return h(
          'span',
          {
            'data-dsh-agy-bridge-status': state.phase,
            role: 'status',
            'aria-label': info.aria || info.title,
            title: info.title,
            style: BADGE_STYLE,
          },
          h('span', { 'aria-hidden': true, style: dotStyle(TONES[info.tone]) }),
          h('span', null, info.label),
        );
      }

      function apply(ctx) {
        try {
          if (
            !ctx ||
            !ctx.slots ||
            typeof ctx.slots.inject !== 'function' ||
            typeof ctx.slots.register !== 'function'
          ) {
            return;
          }
          ctx.slots.inject(TARGET_SLOT, function () {
            try {
              return ctx.slots.register(
                {
                  name: TARGET_SLOT,
                  id: 'dsh-agy-bridge-status',
                  order: 100,
                },
                BridgeStatusBadge,
              );
            } catch (_) {
              return function () {};
            }
          });
        } catch (_) {
          // Slot infrastructure absent or incompatible: stay silently dormant.
        }
      }

      return {
        inject: ['slots'],
        apply: apply,
      };
    },
  });
})();
