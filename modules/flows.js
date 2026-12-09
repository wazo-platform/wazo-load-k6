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

const PLACEHOLDER = /\{(v\d+)\}/g;
// A recorded failure, such as a 404 from a directory backend the captured
// user had not connected, is a success for a user who has
const SUCCESS = { min: 200, max: 299 };
// An event the recording got may never come on another stack
const EVENT_WAIT_MS = 10000;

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

// The part of a flow replayed: "login" stops at the SIP websocket, the
// moment the client is registered and idle
export function stepsOf(flow, part) {
  if (part !== "login") return flow.steps;
  const sip = flow.steps.findIndex((step) => step.sip);
  return sip === -1 ? flow.steps : flow.steps.slice(0, sip);
}

class Replay {
  constructor(flow, engine, credentials, timeout) {
    this.flow = flow;
    this.engine = engine;
    this.credentials = credentials;
    this.timeout = timeout;
    this.responses = flow.steps.map(() => deferred());
    let login = -1;
    this.sessions = flow.steps.map((step, index) => {
      const current = login;
      if (step.login) login = index;
      return current;
    });
    this.events = new Map();
    this.scenario = flow.scenario ?? flow.test;
  }

  // null when the source never came: the step that needs it is skipped
  async value(name) {
    const source = this.flow.values[name];
    if (source.event) {
      const json = await this.event(source.event);
      return json === null ? null : at(json, source.path);
    }
    const json = await this.responses[source.step].promise;
    return json === null ? null : at(json, source.path);
  }

  event(name) {
    if (!this.events.has(name)) {
      const waiting = deferred();
      const timer = setTimeout(() => {
        lost.add(1, { event: name });
        waiting.resolve(null);
      }, EVENT_WAIT_MS);
      this.events.set(name, { ...waiting, timer });
    }
    return this.events.get(name).promise;
  }

  // A value comes from the first event of its name: a later one is ignored
  received(message) {
    if (message?.op !== "event") return;
    const name = message.data?.name;
    const waiting = this.events.get(name);
    if (!waiting) {
      this.events.set(name, { promise: Promise.resolve(message) });
    } else if (waiting.resolve) {
      clearTimeout(waiting.timer);
      waiting.resolve(message);
      this.events.set(name, { promise: waiting.promise });
    }
  }

  async fill(template) {
    let filled = template;
    for (const [placeholder, name] of template.matchAll(PLACEHOLDER)) {
      const found = await this.value(name);
      if (found === null || found === undefined) return null;
      filled = filled.replace(placeholder, String(found));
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

  async rest(index, step) {
    // Every request carries the token of the latest login before it, a
    // dependency no {vN} names
    const login = this.sessions[index];
    const session = login === -1 ? {} : await this.responses[login].promise;
    const path = session === null ? null : await this.fill(step.path);
    const body = step.body && path !== null ? await this.fill(step.body) : null;
    const name = step.path.split("?")[0];
    if (path === null || (step.body && body === null)) {
      skipped.add(1, { name });
      this.responses[index].resolve(null);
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
    this.responses[index].resolve(json);
  }

  async websocket(step, start, end) {
    const url = await this.fill(step.websocket);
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
        this.later(frame.at, start, async () => {
          const data = await this.fill(frame.data);
          if (data === null) skipped.add(1, { name: frame.message });
          else socket.send(data);
        });
      }
    };
    this.later(end, start, () => socket.close());
  }

  later(atSeconds, start, run) {
    const delay = Math.max(0, start + atSeconds * 1000 - Date.now());
    return new Promise((done) => {
      setTimeout(() => done(run()), delay);
    });
  }

  // Each step at its recorded time; resolves once the last one is done and
  // the websockets held until the flow's end
  async play(part) {
    const steps = stepsOf(this.flow, part);
    const end = Math.max(0, ...steps.map((step) => step.at)) + 1;
    const start = Date.now();
    const runs = steps.map((step, index) => {
      if (step.sip) return Promise.resolve();
      if (step.websocket) {
        return this.later(step.at, start, () =>
          this.websocket(step, start, end),
        );
      }
      return this.later(step.at, start, () => this.rest(index, step));
    });
    for (let index = steps.length; index < this.flow.steps.length; index++) {
      this.responses[index].resolve(null);
    }
    await Promise.all(runs);
    await this.later(end, start, () => {});
    for (const { timer } of this.events.values()) {
      if (timer) clearTimeout(timer);
    }
  }
}

export function playFlow(flow, engine, credentials, { part, timeout }) {
  return new Replay(flow, engine, credentials, timeout).play(part);
}
