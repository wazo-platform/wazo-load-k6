// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// Replays a flow: the requests a client made during one recorded test, as a
// traffic capture cuts them (a flows file, one flow per test run). Each {vN}
// is filled from this replay's own traffic, where the flow's values say the
// client took it from: an earlier response or a websocketd event.

import encoding from "k6/encoding";
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";
import { clearTimeout, setTimeout } from "k6/timers";
import { WebSocket } from "k6/websockets";
import { recordedAnswers, SipWebSocket } from "./sip-websocket.js";

const PLACEHOLDER = /\{(v\d+)\}/g;
// A recorded failure, such as a 404 from a directory backend the captured
// user had not connected, is a success for a user who has
const SUCCESS = { min: 200, max: 299 };
// An event the recording got may never come on another stack
const EVENT_WAIT_MS = 10000;

// A filled value stays one value: a space or a & in a URL, a quote in JSON
const inUrl = encodeURIComponent;
const inJson = (text) => JSON.stringify(text).slice(1, -1);

// A step the target stack has no value for, such as a call history shorter
// than the recorded one
const skipped = new Counter("flow_skipped");
const lost = new Counter("flow_event_lost");
// What websocketd pushes to a client, by event: a tenant event reaches every
// connected user
const pushed = new Counter("flow_ws_received");
const pushedBytes = new Counter("flow_ws_received_bytes");

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// "items[1].uuid" or "items[backend=wazo].uuid" in a parsed JSON
function at(json, path) {
  let value = json;
  for (const [, key, item] of path.matchAll(/([^.[\]]+)|\[([^\]]+)\]/g)) {
    if (value === null || value === undefined) return undefined;
    if (key !== undefined) {
      value = value[key];
      continue;
    }
    const [field, wanted] = item.split("=");
    value =
      wanted === undefined
        ? value[Number(field)]
        : value.find?.((entry) => entry?.[field] === wanted);
  }
  return value;
}

class Replay {
  constructor(flow, engine, credentials, timeout) {
    this.flow = flow;
    this.engine = engine;
    this.credentials = credentials;
    this.timeout = timeout;
    this.responses = new Map();
    this.body = flow.body ?? flow.steps.length;
    let login = -1;
    this.sessions = flow.steps.map((step, index) => {
      const current = login;
      if (step.login) login = index;
      return current;
    });
    // A client waits for a write's answer before it sends another request to
    // the same path, such as a retry after a conflict; reads overlap freely
    const latest = new Map();
    this.writesBefore = flow.steps.map((step, index) => {
      if (!step.method) return -1;
      const path = step.path.split("?")[0];
      const previous = latest.get(path);
      latest.set(path, index);
      if (previous === undefined) return -1;
      const isWrite = (method) => method !== "GET";
      const writes = [step.method, flow.steps[previous].method];
      return writes.some(isWrite) ? previous : -1;
    });
    // Each repetition of the body has its own events: rounds[0] also holds
    // the login's and the startup's
    this.rounds = [new Map()];
    this.scenario = flow.scenario ?? flow.test;
  }

  // The login and the startup play once, in round 0
  roundOf(index, round) {
    return index < this.body ? 0 : round;
  }

  response(index, round) {
    const key = `${index}:${this.roundOf(index, round)}`;
    if (!this.responses.has(key)) this.responses.set(key, deferred());
    return this.responses.get(key);
  }

  // null when the source never came: the step that needs it is skipped
  async value(name, round) {
    const source = this.flow.values[name];
    if (source.event) {
      const json = await this.event(source.event, round);
      return json === null ? null : at(json, source.path);
    }
    const json = await this.response(source.step, round).promise;
    return json === null ? null : at(json, source.path);
  }

  event(name, round) {
    const events = this.rounds[round];
    if (!events.has(name)) {
      const waiting = deferred();
      const timer = setTimeout(() => {
        lost.add(1, { event: name });
        waiting.resolve(null);
      }, EVENT_WAIT_MS);
      events.set(name, { ...waiting, timer });
    }
    return events.get(name).promise;
  }

  // A value comes from the first event of its name in the round playing: a
  // later one is ignored
  received(message) {
    if (message?.op !== "event") return;
    const name = message.data?.name;
    const events = this.rounds[this.rounds.length - 1];
    const waiting = events.get(name);
    if (!waiting) {
      events.set(name, { promise: Promise.resolve(message) });
    } else if (waiting.resolve) {
      clearTimeout(waiting.timer);
      waiting.resolve(message);
      events.set(name, { promise: waiting.promise });
    }
  }

  async fill(template, escape, round) {
    let filled = template;
    for (const [placeholder, name] of template.matchAll(PLACEHOLDER)) {
      const found = await this.value(name, round);
      if (found === null || found === undefined) return null;
      filled = filled.replace(placeholder, () => escape(String(found)));
    }
    return filled;
  }

  headers(step) {
    const headers = { "Content-Type": "application/json", ...step.headers };
    if (step.login) {
      const { username, password } = this.credentials;
      headers.Authorization = `Basic ${encoding.b64encode(
        `${username}:${password}`,
      )}`;
    } else {
      headers["X-Auth-Token"] = this.token;
    }
    return headers;
  }

  async rest(index, step, round) {
    // Every request carries the token of the latest login before it, a
    // dependency no {vN} names
    const login = this.sessions[index];
    const session =
      login === -1 ? {} : await this.response(login, round).promise;
    const write = this.writesBefore[index];
    if (write !== -1) await this.response(write, round).promise;
    const path =
      session === null ? null : await this.fill(step.path, inUrl, round);
    const body =
      step.body && path !== null
        ? await this.fill(step.body, inJson, round)
        : null;
    const name = step.path.split("?")[0];
    if (path === null || (step.body && body === null)) {
      skipped.add(1, { name });
      this.response(index, round).resolve(null);
      return;
    }
    const response = await http.asyncRequest(
      step.method,
      `https://${this.engine}${path}`,
      body,
      {
        headers: this.headers(step),
        tags: { name, flow: this.scenario },
        timeout: this.timeout,
        responseCallback: http.expectedStatuses(SUCCESS, step.status),
      },
    );
    check(response, {
      "flow status as recorded or success": (r) =>
        r.status === step.status || (r.status >= 200 && r.status < 300),
    });
    let json = null;
    try {
      json = response.status < 300 ? response.json() : null;
    } catch {
      // An empty or non-JSON body holds no value a later step can take
    }
    if (step.login && json) this.token = json.data.token;
    this.response(index, round).resolve(json);
  }

  // shift: seconds the round plays after the recorded time
  async websocket(step, start, { round, shift, end }) {
    const url = await this.fill(step.websocket, inUrl, round);
    if (url === null) {
      skipped.add(1, { name: "websocketd" });
      return;
    }
    const socket = new WebSocket(`wss://${this.engine}${url}`);
    socket.onmessage = (message) => {
      let json;
      try {
        json = JSON.parse(message.data);
      } catch {
        // Not JSON: no value to take
      }
      const event = json?.op === "event" ? json.data?.name : json?.op;
      const tags = { event: event ?? "unknown" };
      pushed.add(1, tags);
      pushedBytes.add(message.data.length, tags);
      if (json !== undefined) this.received(json);
    };
    socket.onopen = () => {
      for (const frame of step.send) {
        this.later(frame.at + shift, start, async () => {
          const data = await this.fill(frame.data, inJson, round);
          if (data === null) skipped.add(1, { name: frame.message });
          else socket.send(data);
        });
      }
    };
    this.later(end, start, () => socket.close());
  }

  // Registers as this replay's user and places its calls, each request the
  // client started at its recorded time; a retry answering a challenge and
  // an ACK are the agent's own
  async sip(step, start, { round, shift, end }) {
    const url = await this.fill(step.sip, inUrl, round);
    const asIs = (text) => text;
    const username =
      step.username && (await this.fill(step.username, asIs, round));
    const password =
      step.password && (await this.fill(step.password, asIs, round));
    if (url === null) {
      skipped.add(1, { name: "sip" });
      return;
    }
    const agent = new SipWebSocket(`wss://${this.engine}${url}`, {
      domain: this.engine,
      username,
      password,
      answers: recordedAnswers(step),
      tags: { flow: this.scenario },
    });
    for (const sent of step.send) {
      this.later(sent.at + shift, start, () => {
        if (username && password) return agent.play(sent);
        if (sent.message === "REGISTER" && !sent.retry) {
          skipped.add(1, { name: "REGISTER" });
        }
      });
    }
    this.later(end, start, () => agent.close());
  }

  later(atSeconds, start, run) {
    const delay = Math.max(0, start + atSeconds * 1000 - Date.now());
    return new Promise((done) => {
      setTimeout(() => done(run()), delay);
    });
  }

  // Each step at its recorded time, the body `repeat` times back to back on
  // the same login; resolves once the last step is done and the websockets
  // held until the end
  async play(repeat) {
    const { steps } = this.flow;
    // No step of the test's own: nothing to repeat
    if (this.body === steps.length) repeat = 1;
    // A websocket's last message, such as an unregistration, may come after
    // the last step opened
    const times = steps.flatMap((step) => [
      step.at,
      ...(step.send ?? []).map((message) => message.at),
    ]);
    const end = Math.max(0, ...times) + 1;
    const span = this.body < steps.length ? end - steps[this.body].at : 0;
    const finish = end + (repeat - 1) * span;
    const start = Date.now();
    const runs = [];
    for (let round = 1; round < repeat; round++) {
      const at = steps[this.body].at + round * span;
      runs.push(this.later(at, start, () => this.rounds.push(new Map())));
    }
    steps.forEach((step, index) => {
      const rounds = index < this.body ? 1 : repeat;
      for (let round = 0; round < rounds; round++) {
        const shift = round * span;
        const held = {
          round,
          shift,
          end: index < this.body ? finish : end + shift,
        };
        let play = () => this.rest(index, step, round);
        if (step.websocket) play = () => this.websocket(step, start, held);
        if (step.sip) play = () => this.sip(step, start, held);
        runs.push(this.later(step.at + shift, start, play));
      }
    });
    await Promise.all(runs);
    await this.later(finish, start, () => {});
    for (const events of this.rounds) {
      for (const { timer } of events.values()) {
        if (timer) clearTimeout(timer);
      }
    }
  }
}

export function playFlow(flow, engine, credentials, { timeout, repeat = 1 }) {
  return new Replay(flow, engine, credentials, timeout).play(repeat);
}
