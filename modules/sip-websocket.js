// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A minimal SIP user agent over a websocket (RFC 7118): it registers and
// answers the requests the server sends, as a recorded client answered them.

import crypto from "k6/crypto";
import { check } from "k6";
import { Trend } from "k6/metrics";
import { clearTimeout, setTimeout } from "k6/timers";
import { WebSocket } from "k6/websockets";

const ANSWER_WAIT_MS = 10000;
const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, MESSAGE, REFER, NOTIFY";
const REASONS = {
  200: "OK",
  404: "Not Found",
  481: "Call/Transaction Does Not Exist",
  486: "Busy Here",
};

const registerDuration = new Trend("sip_register_duration", true);

const random = (bytes) => crypto.hexEncode(crypto.randomBytes(bytes));

function parse(text) {
  const [head] = text.split("\r\n\r\n", 1);
  const [firstLine, ...lines] = head.split("\r\n");
  const headers = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  const header = (name) =>
    headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const status = /^SIP\/2\.0 (\d{3})/.exec(firstLine);
  return {
    status: status ? Number(status[1]) : null,
    method: status ? null : firstLine.split(" ", 1)[0],
    headers,
    header,
    cseq: /^(\d+)\s+(\w+)/.exec(header("CSeq") ?? "") ?? [],
  };
}

function digestParams(challenge) {
  const params = {};
  for (const [, key, quoted, bare] of challenge.matchAll(
    /(\w+)=(?:"([^"]*)"|([^\s,]+))/g,
  )) {
    params[key] = quoted ?? bare;
  }
  return params;
}

// RFC 2617, qop=auth or none
function authorization(challenge, method, uri, username, password) {
  const { realm, nonce, opaque, qop } = digestParams(challenge);
  const ha1 = crypto.md5(`${username}:${realm}:${password}`, "hex");
  const ha2 = crypto.md5(`${method}:${uri}`, "hex");
  let value =
    `Digest username="${username}", realm="${realm}", nonce="${nonce}", ` +
    `uri="${uri}", algorithm=MD5`;
  if (qop) {
    const cnonce = random(8);
    const nc = "00000001";
    const response = crypto.md5(
      `${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`,
      "hex",
    );
    value += `, qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
  } else {
    value += `, response="${crypto.md5(`${ha1}:${nonce}:${ha2}`, "hex")}"`;
  }
  return opaque === undefined ? value : `${value}, opaque="${opaque}"`;
}

// answers: the status a recorded client answered each request method with
export class SipWebSocket {
  constructor(url, { domain, username, password, answers, tags }) {
    this.domain = domain;
    this.username = username;
    this.password = password;
    this.answers = answers;
    this.tags = tags;
    this.callId = `${random(12)}@load`;
    this.tag = random(8);
    this.cseq = 0;
    this.pending = new Map();
    // One REGISTER at a time, as a client sends them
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
    const [, cseq] = message.cseq;
    const waiting = this.pending.get(cseq);
    // A provisional answer: the final one follows
    if (!waiting || message.status < 200) return;
    this.pending.delete(cseq);
    waiting(message);
  }

  answer(request) {
    const status = this.answers[request.method];
    if (status === undefined) return;
    const copied = request.headers.filter(([name]) =>
      ["via", "from", "call-id", "cseq"].includes(name.toLowerCase()),
    );
    const to = request.header("To");
    const lines = [
      `SIP/2.0 ${status} ${REASONS[status] ?? "Answer"}`,
      ...copied.map(([name, value]) => `${name}: ${value}`),
      `To: ${to.includes(";tag=") ? to : `${to};tag=${random(8)}`}`,
      "Content-Length: 0",
    ];
    this.socket.send(`${lines.join("\r\n")}\r\n\r\n`);
  }

  // The final answer, or null when none came in time
  send(method, uri, headers) {
    this.cseq += 1;
    const cseq = String(this.cseq);
    const aor = `sip:${this.username}@${this.domain}`;
    const lines = [
      `${method} ${uri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bK-${random(8)};rport`,
      "Max-Forwards: 70",
      `From: <${aor}>;tag=${this.tag}`,
      `To: <${aor}>`,
      `Call-ID: ${this.callId}`,
      `CSeq: ${cseq} ${method}`,
      ...headers,
      "Content-Length: 0",
    ];
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(cseq);
        resolve(null);
      }, ANSWER_WAIT_MS);
      this.pending.set(cseq, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.socket.send(`${lines.join("\r\n")}\r\n\r\n`);
    });
  }

  // The request, sent again with credentials when the server challenges it
  async authenticated(method, uri, headers) {
    const start = Date.now();
    let answer = await this.send(method, uri, headers);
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
      answer = await this.send(method, uri, retry);
    }
    return answer && { ...answer, duration: Date.now() - start };
  }

  // expires 0 unregisters
  register(expires) {
    this.queue = this.queue.then(() => this.registering(expires));
    return this.queue;
  }

  async registering(expires) {
    const tags = { ...this.tags, expires: expires === 0 ? "0" : "set" };
    const answer = (await this.opened)
      ? await this.authenticated("REGISTER", `sip:${this.domain}`, [
          `Contact: <sip:${this.username}@${this.domain};transport=ws>`,
          `Expires: ${expires}`,
          `Allow: ${ALLOW}`,
        ])
      : null;
    if (answer) registerDuration.add(answer.duration, tags);
    check(
      answer,
      { "sip REGISTER 2xx": (a) => a?.status >= 200 && a?.status < 300 },
      tags,
    );
  }

  close() {
    this.socket.close();
  }
}

// "200 OPTIONS" sent by a client answering an OPTIONS it received. Not an
// INVITE: accepting a call takes a session description.
export function recordedAnswers(step) {
  const received = new Set(step.receive.map(({ message }) => message));
  received.delete("INVITE");
  const answers = {};
  for (const { message } of step.send) {
    const [, status, method] = /^(\d{3}) (\w+)$/.exec(message) ?? [];
    if (Number(status) >= 200 && received.has(method) && !(method in answers)) {
      answers[method] = Number(status);
    }
  }
  return answers;
}
