// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A call placed on a SIP websocket: its dialog, and a WebRTC offer whose
// media never flows, since a load test has no peer connection

import crypto from "k6/crypto";

const random = (bytes) => crypto.hexEncode(crypto.randomBytes(bytes));

export class SipWebSocketCall {
  constructor(to, domain) {
    this.callId = `${random(12)}@load`;
    this.tag = random(8);
    this.to = `<sip:${to}@${domain}>`;
    this.remoteTag = null;
    this.target = `sip:${to}@${domain}`;
    this.cseq = 0;
    // dialing, up, failed, dropped (by the stack) or closed
    this.state = "dialing";
    this.session = String(parseInt(random(6), 16));
    this.version = 0;
    this.ufrag = random(4);
    this.pwd = random(12);
    this.fingerprint = random(32).toUpperCase().match(/../g).join(":");
  }

  // Later requests follow the dialog the answer opened
  answered(answer) {
    this.remoteTag = /;tag=([^;>\s]+)/.exec(answer.header("To") ?? "")?.[1];
    const contact = /<([^>]+)>/.exec(answer.header("Contact") ?? "")?.[1];
    if (contact) this.target = contact;
  }

  // direction: sendrecv, or sendonly to hold
  offer(direction) {
    this.version += 1;
    const lines = [
      "v=0",
      `o=- ${this.session} ${this.version} IN IP4 127.0.0.1`,
      "s=-",
      "t=0 0",
      "a=group:BUNDLE 0",
      "a=msid-semantic: WMS",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 0 8 126",
      "c=IN IP4 0.0.0.0",
      "a=rtcp:9 IN IP4 0.0.0.0",
      `a=ice-ufrag:${this.ufrag}`,
      `a=ice-pwd:${this.pwd}`,
      `a=fingerprint:sha-256 ${this.fingerprint}`,
      "a=setup:actpass",
      "a=mid:0",
      `a=${direction}`,
      "a=rtcp-mux",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:8 PCMA/8000",
      "a=rtpmap:126 telephone-event/8000",
      "a=end-of-candidates",
    ];
    return `${lines.join("\r\n")}\r\n`;
  }
}
