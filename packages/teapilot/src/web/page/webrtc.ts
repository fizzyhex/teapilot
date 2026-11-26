/**
 * Runs in every page before its own scripts. WebRTC sends UDP straight from the browser, past the page host, so with
 * direct connections allowed (`allowed`) the page's peer connections are kept off private and loopback addresses: remote
 * candidates and ICE servers there are dropped, and each one dropped is reported. A peer on the same network can still
 * connect from its side, since only what this page is told to reach is filtered. Without direct connections the browser
 * refuses them itself, and the page's first peer connection is reported so the agent knows why it fails.
 */
export function webrtcGuard(allowed: boolean): string {
  return `(() => {
  const Native = globalThis.RTCPeerConnection;
  if (!Native || Native.__teapilot) return;
  const notice = (kind, detail) => { try { globalThis.__teapilotNotice(JSON.stringify({ kind, detail })); } catch {} };
  ${allowed ? guarded : blocked}
  Object.defineProperty(Replacement, '__teapilot', { value: true });
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) if (globalThis[name]) Object.defineProperty(globalThis, name, { value: Replacement, writable: true, configurable: true });
})();`;
}

const blocked = `let told = false;
  class Replacement extends Native { constructor(...args) { if (!told) { told = true; notice('off'); } super(...args); } }`;

const guarded = `const isPrivate = value => {
    const host = String(value).replace(/^\\[|\\]$/g, '').toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
    if (host.startsWith('::ffff:') && host.includes('.')) return isPrivate(host.slice(7));
    const v4 = /^(\\d+)\\.(\\d+)\\.\\d+\\.\\d+$/.exec(host);
    if (v4) { const a = +v4[1], b = +v4[2]; return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127); }
    return host.includes(':') && (host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host));
  };
  const candidateHost = line => String(line).replace(/^a=/, '').trim().split(/\\s+/)[4];
  const dropped = host => { notice('candidate', host); return false; };
  const keepLine = line => { if (!/^a=candidate:/.test(line)) return true; const host = candidateHost(line); return !host || !isPrivate(host) || dropped(host); };
  const servers = config => {
    if (!config || !Array.isArray(config.iceServers)) return config;
    const iceServers = config.iceServers.map(server => ({ ...server, urls: [].concat(server.urls ?? server.url ?? []).filter(url => {
      const host = /^(?:stuns?|turns?):\\[?([^\\]?:/]+)/i.exec(String(url))?.[1];
      if (host && isPrivate(host)) { notice('server', host); return false; }
      return true;
    }) })).filter(server => server.urls.length);
    return { ...config, iceServers };
  };
  class Replacement extends Native {
    constructor(config, ...rest) { super(servers(config), ...rest); }
    setConfiguration(config) { return super.setConfiguration(servers(config)); }
    setRemoteDescription(description, ...rest) {
      if (description && typeof description.sdp === 'string') description = { type: description.type, sdp: description.sdp.split(/\\r?\\n/).filter(keepLine).join('\\r\\n') };
      return super.setRemoteDescription(description, ...rest);
    }
    addIceCandidate(candidate, ...rest) {
      const line = typeof candidate === 'string' ? candidate : candidate && candidate.candidate;
      const host = line && candidateHost(line);
      if (host && isPrivate(host)) { notice('candidate', host); return Promise.resolve(); }
      return super.addIceCandidate(candidate, ...rest);
    }
  }`;
