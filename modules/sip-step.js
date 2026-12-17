// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A flow's SIP websocket step, replayed as the replay's own user

import { Counter } from "k6/metrics";
import { recordedAnswers, SipWebSocket } from "./sip-websocket.js";

const inUrl = encodeURIComponent;
const skipped = new Counter("flow_skipped");

// Registers as this replay's user and places its calls, each request the
// client started at its recorded time; a retry answering a challenge and
// an ACK are the agent's own
export async function playSipStep(replay, step, start, held) {
  const { round, shift, end } = held;
  const url = await replay.fill(step.sip, inUrl, round);
  const asIs = (text) => text;
  const username =
    step.username && (await replay.fill(step.username, asIs, round));
  const password =
    step.password && (await replay.fill(step.password, asIs, round));
  if (url === null) {
    skipped.add(1, { name: "sip" });
    return;
  }
  const agent = new SipWebSocket(`wss://${replay.engine}${url}`, {
    domain: replay.engine,
    username,
    password,
    answers: recordedAnswers(step),
    tags: { flow: replay.scenario },
  });
  for (const sent of step.send) {
    replay.later(sent.at + shift, start, () => {
      if (username && password) return agent.play(sent);
      if (sent.message === "REGISTER" && !sent.retry) {
        skipped.add(1, { name: "REGISTER" });
      }
    });
  }
  replay.later(end, start, () => agent.close());
}
