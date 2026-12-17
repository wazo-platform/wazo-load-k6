// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A minimal SIP user agent over a websocket (RFC 7118): it registers, places
// calls, and answers the requests the server sends, as a recorded client
// answered them.

import crypto from "k6/crypto";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";
import { clearTimeout, setTimeout } from "k6/timers";
import { WebSocket } from "k6/websockets";
import { SipWebSocketCall } from "./sip-websocket-call.js";

const ANSWER_WAIT_MS = 10000;
const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, MESSAGE, REFER, NOTIFY";
const REASONS = {
  200: "OK",
  404: "Not Found",
  481: "Call/Transaction Does Not Exist",
  486: "Busy Here",
};

const registerDuration = new Trend("sip_register_duration", true);
const callSetupDuration = new Trend("sip_call_setup_duration", true);
const dropped = new Counter("sip_call_dropped");
const notPlaced = new Counter("sip_call_not_placed");

const random = (bytes) => crypto.hexEncode(crypto.randomBytes(bytes));
const isSuccess = (answer) => answer?.status >= 200 && answer?.status < 300;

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

const pendingKey = (callId, cseq, method) => `${callId} ${cseq} ${method}`;

// answers: the status a recorded client answered each request method with
export class SipWebSocket {
  constructor(url, { domain, username, password, answers, tags }) {
    this.domain = domain;
    this.username = username;
    this.password = password;
    this.answers = answers;
    this.tags = tags;
    const aor = `<sip:${username}@${domain}>`;
    this.registration = { callId: `${random(12)}@load`, tag: random(8) };
    Object.assign(this.registration, { to: aor, remoteTag: null, cseq: 0 });
    // By the flow's call number, and by Call-ID
    this.calls = new Map();
    this.dialogs = new Map();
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
    waiting(message);
  }

  answer(request) {
    const call = this.dialogs.get(request.header("Call-ID"));
    let status = this.answers[request.method];
    if (call && request.method === "BYE") {
      call.state = "dropped";
      dropped.add(1, this.tags);
      status = 200;
    }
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

  // The final answer, or null when none came in time; an ACK gets none
  send(dialog, method, uri, headers, body = "") {
    if (method !== "ACK") dialog.cseq += 1;
    const cseq = String(dialog.cseq);
    const to = dialog.remoteTag
      ? `${dialog.to};tag=${dialog.remoteTag}`
      : dialog.to;
    const lines = [
      `${method} ${uri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bK-${random(8)};rport`,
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
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        resolve(null);
      }, ANSWER_WAIT_MS);
      this.pending.set(key, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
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

  // A message the client sent, as a flow records it ({message, expires,
  // call, to, direction}); false when it is not one this agent replays
  play(sent) {
    if (sent.retry) return false;
    if (sent.message === "REGISTER") return this.register(sent.expires);
    if (sent.call === undefined) return false;
    if (sent.message === "BYE") return this.hangUp(sent.call);
    if (sent.message !== "INVITE") return false;
    if (sent.to !== undefined) return this.dial(sent.call, sent.to);
    return this.update(sent.call, sent.direction);
  }

  // expires 0 unregisters
  register(expires) {
    return this.queued(async () => {
      const tags = { ...this.tags, expires: expires === 0 ? "0" : "set" };
      const answer = (await this.opened)
        ? await this.authenticated(
            this.registration,
            "REGISTER",
            `sip:${this.domain}`,
            [
              `Contact: <sip:${this.username}@${this.domain};transport=ws>`,
              `Expires: ${expires}`,
              `Allow: ${ALLOW}`,
            ],
          )
        : null;
      if (answer) registerDuration.add(answer.duration, tags);
      check(answer, { "sip REGISTER 2xx": isSuccess }, tags);
    });
  }

  // The offer, then the ACK of its 2xx
  async invite(call, direction) {
    const answer = await this.authenticated(
      call,
      "INVITE",
      call.target,
      [
        `Contact: <sip:${this.username}@${this.domain};transport=ws>`,
        `Allow: ${ALLOW}`,
        "Content-Type: application/sdp",
      ],
      call.offer(direction),
    );
    if (!isSuccess(answer)) return answer;
    if (call.state === "dialing") call.answered(answer);
    this.send(call, "ACK", call.target, []);
    return answer;
  }

  // A call to another user waits for them to answer: replayed users are not
  // paired, so only a service such as an echo test is called
  dial(number, to) {
    if (!to.startsWith("*")) {
      notPlaced.add(1, this.tags);
      return false;
    }
    const call = new SipWebSocketCall(to, this.domain);
    this.calls.set(number, call);
    this.dialogs.set(call.callId, call);
    return this.queued(async () => {
      const answer = (await this.opened)
        ? await this.invite(call, "sendrecv")
        : null;
      call.state = isSuccess(answer) ? "up" : "failed";
      if (answer) callSetupDuration.add(answer.duration, this.tags);
      check(answer, { "sip INVITE 2xx": isSuccess }, this.tags);
    });
  }

  // A request in a call: none when the call was never up, failed when the
  // stack hung it up before
  inCall(number, name, request) {
    const call = this.calls.get(number);
    if (call === undefined) return false;
    return this.queued(async () => {
      if (call.state === "failed") return;
      const answer = call.state === "up" ? await request(call) : null;
      check(answer, { [`sip ${name} 2xx`]: isSuccess }, this.tags);
    });
  }

  // direction: sendonly holds, sendrecv resumes
  update(number, direction) {
    return this.inCall(number, "re-INVITE", (call) =>
      this.invite(call, direction),
    );
  }

  hangUp(number) {
    return this.inCall(number, "BYE", (call) => {
      call.state = "closed";
      return this.authenticated(call, "BYE", call.target, []);
    });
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
