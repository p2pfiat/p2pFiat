/**
 * Node.js WebRTC PeerConnection factory backed by `werift` (pure TypeScript/JS,
 * zero native bindings). Keep this Node-only; never import it from `mvp/web/`.
 */
import { RTCPeerConnection } from "werift";

function wrapChannel(dc) {
  let onopenFn = null;
  let onmessageFn = null;
  let oncloseFn = null;
  let onerrorFn = null;

  dc.onopen = (ev) => onopenFn?.(ev);
  dc.onmessage = (ev) => onmessageFn?.(ev);
  dc.onclose = (ev) => oncloseFn?.(ev);
  dc.onerror = (ev) => onerrorFn?.(ev);

  return {
    get label() {
      return dc.label;
    },
    get readyState() {
      return dc.readyState;
    },
    get onopen() {
      return onopenFn;
    },
    set onopen(fn) {
      onopenFn = fn;
    },
    get onmessage() {
      return onmessageFn;
    },
    set onmessage(fn) {
      onmessageFn = fn;
    },
    get onclose() {
      return oncloseFn;
    },
    set onclose(fn) {
      oncloseFn = fn;
    },
    get onerror() {
      return onerrorFn;
    },
    set onerror(fn) {
      onerrorFn = fn;
    },
    send(data) {
      return dc.send(data);
    },
    close() {
      try {
        dc.close();
      } catch {}
    },
  };
}

/** Return a W3C-shaped `createPeerConnection(rtcConfig)` factory using `werift`. */
export function createNodePeerConnectionFactory() {
  return (rtcConfig = {}) => {
    const iceServers = Array.isArray(rtcConfig?.iceServers) ? rtcConfig.iceServers : [];
    const pc = new RTCPeerConnection({
      iceServers,
      iceUseDefaultStunServer: false,
      dataChannelBinaryType: "arraybuffer",
    });

    let ondatachannelFn = null;
    let onicegatheringstatechangeFn = null;
    let onconnectionstatechangeFn = null;
    let onicecandidateFn = null;

    pc.ondatachannel = (ev) => {
      if (!ondatachannelFn) return;
      const ch = ev?.channel ? wrapChannel(ev.channel) : null;
      if (ch) ondatachannelFn({ channel: ch });
    };
    pc.onicegatheringstatechange = (ev) => onicegatheringstatechangeFn?.(ev);
    pc.onconnectionstatechange = (ev) => onconnectionstatechangeFn?.(ev);
    pc.onicecandidate = (ev) => onicecandidateFn?.(ev);

    return {
      get localDescription() {
        return pc.localDescription;
      },
      get iceGatheringState() {
        return pc.iceGatheringState;
      },
      get connectionState() {
        return pc.connectionState;
      },
      get ondatachannel() {
        return ondatachannelFn;
      },
      set ondatachannel(fn) {
        ondatachannelFn = fn;
      },
      get onicegatheringstatechange() {
        return onicegatheringstatechangeFn;
      },
      set onicegatheringstatechange(fn) {
        onicegatheringstatechangeFn = fn;
      },
      get onconnectionstatechange() {
        return onconnectionstatechangeFn;
      },
      set onconnectionstatechange(fn) {
        onconnectionstatechangeFn = fn;
      },
      get onicecandidate() {
        return onicecandidateFn;
      },
      set onicecandidate(fn) {
        onicecandidateFn = fn;
      },
      createDataChannel(label, opts) {
        return wrapChannel(pc.createDataChannel(label, opts));
      },
      createOffer(opts) {
        return pc.createOffer(opts);
      },
      createAnswer(opts) {
        return pc.createAnswer(opts);
      },
      setLocalDescription(desc) {
        return pc.setLocalDescription(desc);
      },
      setRemoteDescription(desc) {
        return pc.setRemoteDescription(desc);
      },
      close() {
        return Promise.resolve(pc.close()).catch(() => {});
      },
    };
  };
}

export function loadNodePeerConnectionFactory() {
  return createNodePeerConnectionFactory();
}
