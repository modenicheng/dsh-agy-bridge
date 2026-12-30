/**
 * Cordis plugin entrypoint for `dsh-agy-bridge` (targets @deepseek-ai/dsh v0.4.0-rc.2).
 *
 * Strictly zero access to credentials, user settings, provider configuration,
 * or plugin management write services.
 */

import { defaultDiscoveryPath, resolveDshHome } from '../shared/protocol.ts';
import { BridgeTokenScrubber } from '../shared/redact.ts';
import { BRIDGE_VERSION } from '../shared/version.ts';
import { AgyReverseService } from './agy-client.ts';
import { registerAgyTools } from './agy-tools.ts';
import type { DshContext } from './dsh-types.ts';
import { GatewayEventPeer } from './gateway-peer.ts';
import { createBridgeHandlers } from './handlers.ts';
import { BridgePipeServer } from './pipe-server.ts';
import {
  createMonotonicSecurityGuard,
  type SecurityGuardScope,
} from './security-guard.ts';
import {
  registerWebStatusRoute,
  type WebStatusRouteHost,
} from './web-status.ts';

export const name = 'dsh-agy-bridge';

/**
 * Only inject operational services. Deliberately NEVER injects `credentials`,
 * `settings`, `pluginManager`, `deepseekAuth`, or `mcpAccounts`.
 */
export const inject = [
  'sessionController',
  'workspaceController',
  'sessions',
  'agents',
  'approval',
  'permissionPresets',
  'sandboxPolicy',
  'userQuestions',
  'tools',
  'commands',
  'llm',
];

export interface BridgePluginConfig {
  readonly auditLog?: boolean;
  readonly dshHome?: string;
  readonly pipePath?: string;
  readonly discoveryPath?: string;
  /**
   * Controls where the bridge security guard applies:
   * - `'invoke-only'` (default): enforced ONLY at `dsh-agy-bridge`'s own `dsh_invoke`
   *   boundary; NEVER registers a global `ctx.tools.guard`, so ordinary DSH sessions
   *   retain 100% stock DSH behavior.
   * - `'all'`: opt-in legacy global `ctx.tools.guard` across all DSH sessions.
   * - `'off'`: disables the path/tool guard callback completely.
   */
  readonly guardScope?: SecurityGuardScope;
}

function hasConnectionFence(connection: unknown): boolean {
  if (typeof connection !== 'object' || connection === null) return false;
  const rec = connection as Record<string, unknown>;
  return typeof rec.admit === 'function' || typeof rec.requestRejection === 'function';
}

export async function apply(ctx: DshContext, config: BridgePluginConfig = {}): Promise<void> {
  const dshHome = config.dshHome ?? resolveDshHome();
  const discoveryPath = config.discoveryPath ?? defaultDiscoveryPath(dshHome);
  const guardScope: SecurityGuardScope = config.guardScope ?? 'invoke-only';
  const scrubber = new BridgeTokenScrubber();

  // 1. Security guard boundary: by default (`invoke-only`), enforce strictly at
  //    `dsh_invoke` without registering a global `ctx.tools.guard`, so normal DSH
  //    sessions are completely unaffected. Only mount globally on explicit `all`.
  const directInvokeGuard =
    guardScope === 'off'
      ? undefined
      : createMonotonicSecurityGuard({ dshHome, discoveryPath, scope: 'invoke-only' });

  if (guardScope === 'all') {
    const removeGuard = ctx.tools.guard(
      createMonotonicSecurityGuard({ dshHome, discoveryPath, scope: 'all' }),
    );
    ctx.effect(() => removeGuard, 'dsh-agy-bridge: global monotonic security guard');
  }

  // 2. Initialize in-memory AGY reverse endpoint & Connect HTTP client (loopback-only).
  const agyReverse = new AgyReverseService({ scrubber });
  ctx.effect(() => () => agyReverse.dispose(), 'dsh-agy-bridge: agy reverse service');

  // 3. Attach first-class Owner Peer to TypertGateway ($events) for atomic Web UI
  //    bidirectional approval / question / plan-review sync (when Web gateway is mounted).
  //    NEVER read undeclared optional services via direct property access on Cordis `ctx`
  //    (Cordis throws `cannot get property "..." without inject`); use `ctx.inject` or `ctx.get`.
  let gatewayPeer: GatewayEventPeer | undefined;
  const mountGatewayPeer = (
    hostCtx: DshContext,
    gateway: NonNullable<DshContext['typertGateway']>,
    connection: NonNullable<DshContext['connection']>,
  ): void => {
    const peer = new GatewayEventPeer(gateway, connection, hostCtx.logger);
    peer.start();
    gatewayPeer = peer;
    hostCtx.effect(() => () => {
      if (gatewayPeer === peer) gatewayPeer = undefined;
      peer.stop();
    }, 'dsh-agy-bridge: gateway event peer');
  };

  let connectionWithAuth: unknown;
  let connectionBindings = 0;
  const bindConnectionAuth = (connCtx: DshContext): void => {
    connectionWithAuth = connCtx.get('connection');
    connectionBindings += 1;
    connCtx.effect(() => () => {
      connectionBindings = Math.max(0, connectionBindings - 1);
      if (connectionBindings === 0) connectionWithAuth = undefined;
    }, 'dsh-agy-bridge: connection auth binding');
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['typertGateway', 'connection'], (gwCtx) => {
      const gateway = gwCtx.get<DshContext['typertGateway']>('typertGateway');
      const connection = gwCtx.get<DshContext['connection']>('connection');
      if (gateway && connection) {
        mountGatewayPeer(gwCtx, gateway, connection);
      }
    });
    // Support both DSH 0.3 (`connection.authentication`) and DSH 0.4 (`connection:authentication`).
    ctx.inject(['connection', 'connection:authentication'], bindConnectionAuth);
    ctx.inject(['connection', 'connection.authentication'], bindConnectionAuth);
  } else {
    const gateway = ctx.get<DshContext['typertGateway']>('typertGateway');
    const connection = ctx.get<DshContext['connection']>('connection');
    if (gateway && connection) {
      mountGatewayPeer(ctx, gateway, connection);
    } else {
      ctx.logger.warn(
        '[dsh-agy-bridge] typertGateway/connection not mounted; live Web UI approval sync disabled.',
      );
    }
  }

  // 4. Start local Named Pipe JSON-RPC server (zero TCP ports opened).
  const dispatch = createBridgeHandlers(ctx, () => gatewayPeer, dshHome, {
    agyReverse,
    ...(directInvokeGuard === undefined ? {} : { directInvokeGuard }),
  });
  const server = new BridgePipeServer({
    dshHome,
    ...(config.pipePath === undefined ? {} : { pipePath: config.pipePath }),
    discoveryPath,
    auditLog: config.auditLog ?? true,
    scrubber,
    dispatch,
    logger: ctx.logger,
  });

  await server.start();
  ctx.effect(() => () => server.stop(), 'dsh-agy-bridge: named pipe server');

  // 5. Register the 5 native DSH -> AGY collaboration tools (`agy_conversation_*`).
  registerAgyTools(ctx, agyReverse, {
    onAudit: (record) => {
      void server.recordExternalAudit(record);
    },
  });

  // 6. Mount read-only Web UI status endpoint (`GET /ext/agy-bridge/status`) behind
  //    the host Connection fence when `webServer` is available.
  const mountWebStatus = (hostCtx: DshContext, webServer: WebStatusRouteHost): void => {
    const disposeRoute = registerWebStatusRoute(webServer, {
      getStatus: () => ({
        version: BRIDGE_VERSION,
        gatewayPeerConnected: gatewayPeer?.isConnected ?? false,
        ...agyReverse.status(),
        pendingApprovals: gatewayPeer?.listPendingApprovals().length ?? 0,
        pendingQuestions: gatewayPeer?.listPendingQuestions().length ?? 0,
        ...server.getStatusSnapshot(),
      }),
      getConnection: () => {
        if (connectionWithAuth !== undefined) return connectionWithAuth;
        const raw = ctx.get('connection');
        return hasConnectionFence(raw) ? raw : undefined;
      },
    });
    hostCtx.effect(() => disposeRoute, 'dsh-agy-bridge: web status route');
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      const webServer = webCtx.get<WebStatusRouteHost>('webServer');
      if (webServer && typeof webServer.register === 'function') {
        mountWebStatus(webCtx, webServer);
      }
    });
  } else {
    const webServer = ctx.get<WebStatusRouteHost>('webServer');
    if (webServer && typeof webServer.register === 'function') {
      mountWebStatus(ctx, webServer);
    }
  }
}

export default { name, inject, apply };
