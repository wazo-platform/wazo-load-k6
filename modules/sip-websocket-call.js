// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A call on a SIP websocket, placed or received: its dialog, and a WebRTC
// session description whose media never flows, since a load test has no
// peer connection

import { random } from "./sip-message.js";

const tagOf = (header) => /;tag=([^;>\s]+)/.exec(header ?? "")?.[1] ?? null;
const uriOf = (header) => /<([^>]+)>/.exec(header ?? "")?.[1];
const ANSWERED = {
  sendonly: "recvonly",
  recvonly: "sendonly",
  inactive: "inactive",
};

export class SipWebSocketCall {
  // to: the other side's address; target: where requests in the call go;
  // party: whether the other side is a user rather than a service
  constructor(to, target, party) {
    this.callId = `${random(12)}@load`;
    this.tag = random(8);
    this.to = to;
    this.remoteTag = null;
    this.target = target;
    this.party = party;
    this.cseq = 0;
    // dialing, ringing (received), up, failed, dropped (by the stack) or
    // closed
    this.state = "dialing";
    this.session = String(parseInt(random(6), 16));
    this.version = 0;
    this.ufrag = random(4);
    this.pwd = random(12);
    this.fingerprint = random(32).toUpperCase().match(/../g).join(":");
  }

  static placed(user, domain, party) {
    const target = `sip:${user}@${domain}`;
    return new SipWebSocketCall(`<${target}>`, target, party);
  }

  // A call the stack placed to this agent: answers go back on its INVITE
  static received(invite) {
    const from = invite.header("From");
    const to = from.replace(/;tag=[^;>\s]+/, "");
    const call = new SipWebSocketCall(
      to,
      uriOf(invite.header("Contact")),
      true,
    );
    call.callId = invite.header("Call-ID");
    call.remoteTag = tagOf(from);
    call.state = "ringing";
    call.invite = invite;
    return call;
  }

  // Later requests follow the dialog the answer opened
  answered(answer) {
    this.remoteTag = tagOf(answer.header("To"));
    const contact = uriOf(answer.header("Contact"));
    if (contact) this.target = contact;
  }

  // direction: sendrecv, or sendonly to hold
  offer(direction) {
    return this.description(direction, "actpass", "0");
  }

  // To a received offer, on its media line: a hold is answered as held
  answer(invite) {
    const mid = /^a=mid:(\S+)/m.exec(invite.body)?.[1] ?? "0";
    const offered = /^a=(sendrecv|sendonly|recvonly|inactive)\s*$/m.exec(
      invite.body,
    )?.[1];
    return this.description(ANSWERED[offered] ?? "sendrecv", "active", mid);
  }

  description(direction, setup, mid) {
    this.version += 1;
    const lines = [
      "v=0",
      `o=- ${this.session} ${this.version} IN IP4 127.0.0.1`,
      "s=-",
      "t=0 0",
      `a=group:BUNDLE ${mid}`,
      "a=msid-semantic: WMS",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 0 8 126",
      "c=IN IP4 0.0.0.0",
      "a=rtcp:9 IN IP4 0.0.0.0",
      `a=ice-ufrag:${this.ufrag}`,
      `a=ice-pwd:${this.pwd}`,
      `a=fingerprint:sha-256 ${this.fingerprint}`,
      `a=setup:${setup}`,
      `a=mid:${mid}`,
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
