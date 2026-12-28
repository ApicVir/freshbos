/** The network a plugin's sandbox gets (./sandbox.ts). Exported by src/server.ts; the rules are in ./outbound.ts. */
import { WorkerEntrypoint } from "cloudflare:workers";
import { sendForPlugin } from "./outbound";
import type { OutboundProps } from "./outbound";

export class PluginGateway extends WorkerEntrypoint<Cloudflare.Env, OutboundProps> {
  override fetch(request: Request): Promise<Response> {
    return sendForPlugin(request, this.ctx.props);
  }
}
