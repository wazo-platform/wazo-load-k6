// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A minimal SIP user agent over a websocket (RFC 7118): it registers, places
// and receives calls, and answers the requests the server sends, as a
// recorded client answered them.

import { check } from "k6";
import { Counter, Trend } from "k6/metrics";
import { clearTimeout, setTimeout } from "k6/timers";
import { random, response } from "./sip-message.js";
import { SipTransport } from "./sip-transport.js";
import { SipWebSocketCall } from "./sip-websocket-call.js";

const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, MESSAGE, REFER, NOTIFY";

const registerDuration = new Trend("sip_register_duration", true);
const callSetupDuration = new Trend("sip_call_setup_duration", true);
const dropped = new Counter("sip_call_dropped");

const isSuccess = (answer) => answer?.status >= 200 && answer?.status < 300;
const isFinal = (answer) => answer !== null;
const callerOf = (request) =>
  /<sip:([^@;>]+)@/.exec(request.header("From") ?? "")?.[1];

// answers: the status a recorded client answered each request method with
export class SipWebSocket extends SipTransport {
  constructor(url, { domain, username, password, answers, tags }) {
    super(url, { domain, username, password });
    this.answers = answers;
    this.tags = tags;
    this.contact = `Contact: <sip:${username}@${domain};transport=ws>`;
    const aor = `<sip:${username}@${domain}>`;
    this.registration = { callId: `${random(12)}@load`, tag: random(8) };
    Object.assign(this.registration, { to: aor, remoteTag: null, cseq: 0 });
    // Settles once the last registration has its answer
    this.registered = Promise.resolve();
    // By the flow's call number, and by Call-ID
    this.calls = new Map();
    this.dialogs = new Map();
    // The calls the flow will receive: {number, caller, decision}
    this.expected = [];
  }

  answer(request) {
    const call = this.dialogs.get(request.header("Call-ID"));
    if (request.method === "INVITE" && !call) return this.ring(request);
    if (request.method === "CANCEL" && call) {
      this.socket.send(response(request, 200, call.tag));
      this.cancelled(call);
      return;
    }
    let status = this.answers[request.method];
    // Another user hanging up is part of the flow; the stack hanging up a
    // call to a service is not
    if (call && request.method === "BYE") {
      call.state = call.party ? "closed" : "dropped";
      if (!call.party) dropped.add(1, this.tags);
      status = 200;
    }
    if (status === undefined) return;
    this.socket.send(response(request, status, call?.tag ?? random(8)));
  }

  // A call from caller (a number) will come as the flow's call number, and
  // the recorded client gave it decision: {status, after} in ms of ringing
  expect(number, caller, decision) {
    this.expected.push({ number, caller, decision });
  }

  // A call nobody expects is declined
  ring(invite) {
    const caller = callerOf(invite);
    const index = this.expected.findIndex((call) => call.caller === caller);
    if (index === -1) {
      this.socket.send(response(invite, 486, random(8)));
      return;
    }
    const [{ number, decision }] = this.expected.splice(index, 1);
    const call = SipWebSocketCall.received(invite);
    this.calls.set(number, call);
    this.dialogs.set(call.callId, call);
    check(call, { "sip incoming INVITE": () => true }, this.tags);
    this.socket.send(response(invite, 100, call.tag));
    this.socket.send(response(invite, 180, call.tag));
    if (decision === null) return;
    call.timer = setTimeout(
      () => this.decide(call, decision.status),
      decision.after,
    );
  }

  // 2xx takes the call
  decide(call, status) {
    if (call.state !== "ringing") return;
    if (status >= 300) {
      call.state = "closed";
      this.socket.send(response(call.invite, status, call.tag));
      return;
    }
    call.state = "up";
    const headers = [
      this.contact,
      `Allow: ${ALLOW}`,
      "Content-Type: application/sdp",
    ];
    this.socket.send(
      response(call.invite, 200, call.tag, headers, call.answer()),
    );
  }

  cancelled(call) {
    if (call.state !== "ringing") return;
    if (call.timer) clearTimeout(call.timer);
    call.state = "closed";
    this.socket.send(response(call.invite, 487, call.tag));
  }

  // A message the client sent, as a flow records it ({message, expires,
  // call, to, direction}); false when it is not one this agent replays
  play(sent) {
    if (sent.retry) return false;
    if (sent.message === "REGISTER") return this.register(sent.expires);
    if (sent.call === undefined) return false;
    if (sent.message === "BYE") return this.hangUp(sent.call);
    if (sent.message !== "INVITE") return false;
    if (sent.to !== undefined) return this.dial(sent.call, sent.to, false);
    return this.update(sent.call, sent.direction);
  }

  // expires 0 unregisters
  register(expires) {
    this.registered = this.queued(async () => {
      const tags = { ...this.tags, expires: expires === 0 ? "0" : "set" };
      const answer = (await this.opened)
        ? await this.authenticated(
            this.registration,
            "REGISTER",
            `sip:${this.domain}`,
            [this.contact, `Expires: ${expires}`, `Allow: ${ALLOW}`],
          )
        : null;
      if (answer) registerDuration.add(answer.duration, tags);
      check(answer, { "sip REGISTER 2xx": isSuccess }, tags);
    });
    return this.registered;
  }

  // The offer, then the ACK of its 2xx
  async invite(call, direction) {
    const answer = await this.authenticated(
      call,
      "INVITE",
      call.target,
      [this.contact, `Allow: ${ALLOW}`, "Content-Type: application/sdp"],
      call.offer(direction),
    );
    if (!isSuccess(answer)) return answer;
    if (call.state === "dialing") call.answered(answer);
    this.send(call, "ACK", call.target, []);
    return answer;
  }

  // to: a service, which answers at once, or another user (party), who
  // answers, declines or lets it ring as the recorded one did
  dial(number, to, party) {
    const call = SipWebSocketCall.placed(to, this.domain, party);
    this.calls.set(number, call);
    this.dialogs.set(call.callId, call);
    return this.queued(async () => {
      const answer = (await this.opened)
        ? await this.invite(call, "sendrecv")
        : null;
      if (call.state === "dialing") {
        call.state = isSuccess(answer) ? "up" : "failed";
      }
      if (party) {
        check(answer, { "sip INVITE answered": isFinal }, this.tags);
        return;
      }
      if (answer) callSetupDuration.add(answer.duration, this.tags);
      check(answer, { "sip INVITE 2xx": isSuccess }, this.tags);
    });
  }

  // Before the call is answered: in the INVITE's transaction, so not behind
  // it in the queue
  cancel(number) {
    const call = this.calls.get(number);
    if (call?.state !== "dialing") return false;
    call.state = "closed";
    return this.send(call, "CANCEL", call.target, []);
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

  // An expected call that never came fails
  close() {
    for (const call of this.calls.values()) {
      if (call.timer) clearTimeout(call.timer);
    }
    this.expected.forEach(() =>
      check(null, { "sip incoming INVITE": isFinal }, this.tags),
    );
    super.close();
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
