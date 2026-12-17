// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// A flow's SIP websocket step, replayed as the replay's own user. The other
// user of a call, a party, is played by a peer: another account, which sends
// what the recorded client received from that user.

import { Counter } from "k6/metrics";
import { recordedAnswers, SipWebSocket } from "./sip-websocket.js";

const inUrl = encodeURIComponent;
const skipped = new Counter("flow_skipped");
const PEER_EXPIRES = 600;

// The party of each call with one, by call number
function callParties(step) {
  const parties = new Map();
  for (const message of [...step.send, ...step.receive]) {
    if (message.message === "INVITE" && message.party !== undefined) {
      parties.set(message.call, message.party);
    }
  }
  return parties;
}

// How the side that did not place a call answered it, after how long; null
// when it let it ring. A 487 only follows a CANCEL.
function decision(messages, number, invitedAt) {
  const answer = messages.find(
    ({ message, call }) =>
      call === number &&
      /^\d{3} INVITE$/.test(message) &&
      message !== "487 INVITE",
  );
  if (answer === undefined) return null;
  const after = Math.max(0, (answer.at - invitedAt) * 1000);
  return { status: Number(answer.message.slice(0, 3)), after };
}

// Every party of the step: one in a call, or a transfer's target
function peerAgents(replay, step) {
  const parties = [...step.send, ...step.receive]
    .map((message) => message.party)
    .filter((party) => party !== undefined);
  const peers = new Map();
  for (const party of new Set(parties)) {
    const account = replay.sipAccounts.peers[party - 1];
    const url = `/api/asterisk/ws?userUuid=${inUrl(account.uuid)}`;
    const peer = new SipWebSocket(`wss://${replay.engine}${url}`, {
      domain: replay.engine,
      username: account.username,
      password: account.password,
      answers: recordedAnswers(step),
      tags: { flow: replay.scenario, agent: "peer" },
    });
    peer.register(PEER_EXPIRES);
    peers.set(party, { peer, extension: account.extension });
  }
  return peers;
}

// What the client received from a party, sent by that party's peer: the
// call, its cancel, its hang-up. Its answer is the decision it rings with.
function playReceived(replay, step, agent, peers, parties, timing) {
  const { start, shift } = timing;
  const { extension } = replay.sipAccounts;
  for (const received of step.receive) {
    const { peer, extension: caller } =
      peers.get(parties.get(received.call)) ?? {};
    if (peer === undefined) continue;
    const { message, call } = received;
    let play = null;
    if (message === "INVITE" && received.party !== undefined) {
      play = async () => {
        await Promise.all([agent.registered, peer.registered]);
        agent.expect(call, caller, decision(step.send, call, received.at));
        return peer.dial(call, extension, true);
      };
    } else if (message === "CANCEL") {
      play = () => peer.cancel(call);
    } else if (message === "BYE") {
      play = () => peer.hangUp(call);
    }
    if (play) replay.later(received.at + shift, start, play);
  }
}

// Registers as this replay's user and replays its calls, each request the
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
  const credentials = Boolean(username && password);
  const parties = callParties(step);
  const peers = credentials ? peerAgents(replay, step) : new Map();
  for (const sent of step.send) {
    replay.later(sent.at + shift, start, async () => {
      if (!credentials) {
        if (sent.message === "REGISTER" && !sent.retry) {
          skipped.add(1, { name: "REGISTER" });
        }
        return;
      }
      if (sent.party === undefined) return agent.play(sent);
      const { peer, extension } = peers.get(sent.party);
      if (sent.message === "REFER") {
        return agent.transfer(sent.call, { to: extension });
      }
      await Promise.all([agent.registered, peer.registered]);
      const caller = replay.sipAccounts.extension;
      peer.expect(
        sent.call,
        caller,
        decision(step.receive, sent.call, sent.at),
      );
      return agent.dial(sent.call, extension, true);
    });
  }
  playReceived(replay, step, agent, peers, parties, { start, shift });
  replay.later(end, start, async () => {
    agent.close();
    const all = [...peers.values()].map(({ peer }) => peer);
    await Promise.all(all.map((peer) => peer.register(0)));
    all.forEach((peer) => peer.close());
  });
}
