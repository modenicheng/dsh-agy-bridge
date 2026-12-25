/**
 * Cordis plugin entrypoint for `dsh-agy-bridge` (targets @deepseek-ai/dsh v0.3.0-rc.4).
 *
 * Strictly zero access to credentials, user settings, provider configuration,
 * or plugin management write services.
 */

import { defaultDiscoveryPath, resolveDshHome } from '../shared/protocol.ts';
import { BridgeTokenScrubber } from '../shared/redact.ts';
import type { DshContext } from './dsh-types.ts';
import { GatewayEventPeer } from './gateway-peer.ts';
import { createBridgeHandlers } from './handlers.ts';
import { BridgePipeServer } from './pipe-server.ts';
import { createMonotonicSecurityGuard } from './security-guard.ts';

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
}

export async function apply(ctx: DshContext, config: BridgePluginConfig = {}): Promise<void> {
  const dshHome = config.dshHome ?? resolveDshHome();
  const discoveryPath = config.discoveryPath ?? defaultDiscoveryPath(dshHome);
  const scrubber = new BridgeTokenScrubber();

  // 1. Install non-overridable Monotonic Guard on the tool execution pipeline.
  const removeGuard = ctx.tools.guard(
    createMonotonicSecurityGuard({ dshHome, discoveryPath }),
  );
  ctx.effect(() => removeGuard, 'dsh-agy-bridge: monotonic security guard');

  // 2. Attach first-class Owner Peer to TypertGateway ($events) for atomic Web UI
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

  if (typeof ctx.inject === 'function') {
    ctx.inject(['typertGateway', 'connection'], (gwCtx) => {
      const gateway = gwCtx.get<DshContext['typertGateway']>('typertGateway');
      const connection = gwCtx.get<DshContext['connection']>('connection');
      if (gateway && connection) {
        mountGatewayPeer(gwCtx, gateway, connection);
      }
    });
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

  // 3. Start local Named Pipe JSON-RPC server (zero TCP ports opened).
  const dispatch = createBridgeHandlers(ctx, () => gatewayPeer, dshHome);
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
}

export default { name, inject, apply };
