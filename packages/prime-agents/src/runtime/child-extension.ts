import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerRelay } from '../messaging/index.js';

/** Relay-only child entrypoint: deliberately excludes dispatch/fleet registration. */
export default function childRelayExtension(pi: ExtensionAPI): void {
  registerRelay(pi);
}
