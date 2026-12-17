// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A minimal SIP user agent over a websocket (RFC 7118): it registers, places
// calls, and answers the requests the server sends, as a recorded client
// answered them.

import { check } from "k6";
import { Counter, Trend } from "k6/metrics";
import { random, REASONS } from "./sip-message.js";
import { SipTransport } from "./sip-transport.js";
import { SipWebSocketCall } from "./sip-websocket-call.js";

const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, MESSAGE, REFER, NOTIFY";

const registerDuration = new Trend("sip_register_duration", true);
const callSetupDuration = new Trend("sip_call_setup_duration", true);
const dropped = new Counter("sip_call_dropped");
const notPlaced = new Counter("sip_call_not_placed");

const isSuccess = (answer) => answer?.status >= 200 && answer?.status < 300;

// answers: the status a recorded client answered each request method with
export class SipWebSocket extends SipTransport {
  constructor(url, { domain, username, password, answers, tags }) {
    super(url, { domain, username, password });
    this.answers = answers;
    this.tags = tags;
    const aor = `<sip:${username}@${domain}>`;
    this.registration = { callId: `${random(12)}@load`, tag: random(8) };
    Object.assign(this.registration, { to: aor, remoteTag: null, cseq: 0 });
    // By the flow's call number, and by Call-ID
    this.calls = new Map();
    this.dialogs = new Map();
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
