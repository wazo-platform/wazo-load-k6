// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// SIP over a websocket (RFC 7118): requests sent one at a time, each with
// its final answer, and the digest retry a challenge asks for. A subclass
// answers the requests the server sends (answer).

import { clearTimeout, setTimeout } from "k6/timers";
import { WebSocket } from "k6/websockets";
import { authorization, parse, random } from "./sip-message.js";

const ANSWER_WAIT_MS = 10000;
// A call rings until answered: the stack's own ring timeout ends it sooner
const RING_WAIT_MS = 120000;

const pendingKey = (callId, cseq, method) => `${callId} ${cseq} ${method}`;

export class SipTransport {
  constructor(url, { domain, username, password }) {
    this.domain = domain;
    this.username = username;
    this.password = password;
    this.pending = new Map();
    // One request at a time, in the order the client sent them
    this.queue = Promise.resolve();
    this.socket = new WebSocket(url, ["sip"]);
    // false when the connection failed: nothing can be sent on it
    this.opened = new Promise((resolve) => {
      this.socket.onopen = () => resolve(true);
      this.socket.onerror = () => resolve(false);
      this.socket.onclose = () => resolve(false);
    });
    this.socket.onmessage = (event) => this.received(event.data);
  }

  received(text) {
    const message = parse(text);
    if (message.status === null) {
      this.answer(message);
      return;
    }
    const [, cseq, method] = message.cseq;
    const key = pendingKey(message.header("Call-ID"), cseq, method);
    const waiting = this.pending.get(key);
    // A provisional answer: the final one follows
    if (!waiting || message.status < 200) return;
    this.pending.delete(key);
    clearTimeout(waiting.timer);
    waiting.resolve(message);
  }

  // The final answer, or null when none came in time; an ACK gets none
  send(dialog, method, uri, headers, body = "") {
    // A CANCEL belongs to the transaction of the INVITE it ends
    const cancels = method === "CANCEL";
    if (method !== "ACK" && !cancels) dialog.cseq += 1;
    const cseq = String(dialog.cseq);
    const branch = cancels ? dialog.branch : `z9hG4bK-${random(8)}`;
    if (method === "INVITE") dialog.branch = branch;
    const to = dialog.remoteTag
      ? `${dialog.to};tag=${dialog.remoteTag}`
      : dialog.to;
    const lines = [
      `${method} ${uri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=${branch};rport`,
      "Max-Forwards: 70",
      `From: <sip:${this.username}@${this.domain}>;tag=${dialog.tag}`,
      `To: ${to}`,
      `Call-ID: ${dialog.callId}`,
      `CSeq: ${cseq} ${method}`,
      ...headers,
      `Content-Length: ${body.length}`,
    ];
    const text = `${lines.join("\r\n")}\r\n\r\n${body}`;
    if (method === "ACK") {
      this.socket.send(text);
      return Promise.resolve(null);
    }
    const key = pendingKey(dialog.callId, cseq, method);
    const rings = method === "INVITE" && dialog.remoteTag === null;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(key);
          resolve(null);
        },
        rings ? RING_WAIT_MS : ANSWER_WAIT_MS,
      );
      this.pending.set(key, { resolve, timer });
      this.socket.send(text);
    });
  }

  // The request, sent again with credentials when the server challenges it
  async authenticated(dialog, method, uri, headers, body) {
    const start = Date.now();
    let answer = await this.send(dialog, method, uri, headers, body);
    const challenges = {
      401: ["Authorization", "WWW-Authenticate"],
      407: ["Proxy-Authorization", "Proxy-Authenticate"],
    };
    const [name, challengeHeader] = challenges[answer?.status] ?? [];
    const challenge = challengeHeader && answer.header(challengeHeader);
    if (challenge) {
      const { username, password } = this;
      const credentials = authorization(
        challenge,
        method,
        uri,
        username,
        password,
      );
      const retry = [...headers, `${name}: ${credentials}`];
      answer = await this.send(dialog, method, uri, retry, body);
    }
    return answer && { ...answer, duration: Date.now() - start };
  }

  queued(run) {
    this.queue = this.queue.then(run);
    return this.queue;
  }

  // A VU ends only once its timers have: an answer still awaited gets none
  close() {
    for (const { resolve, timer } of this.pending.values()) {
      clearTimeout(timer);
      resolve(null);
    }
    this.pending.clear();
    this.socket.close();
  }
}
