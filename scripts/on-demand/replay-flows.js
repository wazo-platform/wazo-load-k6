// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// Many users doing what a client's recorded tests did: each iteration logs
// one user in and replays one flow of a traffic capture (a flows file), the
// requests at their recorded pace.

import exec from "k6/execution";
import http from "k6/http";
import { playFlow } from "../../modules/flows.js";
import {
  createToken,
  sipCredentials,
  useWebRtcLines,
} from "../../modules/wazo.js";

const engine = __ENV.WAZO_ENGINE;
const flowsPath = __ENV.FLOWS;
if (!engine || !flowsPath) {
  throw new Error("WAZO_ENGINE and FLOWS are required");
}
const scenarioIds = (__ENV.SCENARIOS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
// One VU per user: a second login of the same user can end the first's
// session
const users = Number(__ENV.USERS || 1);
const usernameTemplate = __ENV.USERNAME_TEMPLATE || "dev+user{i}@wazo.io";
const userPassword = __ENV.USER_PASSWORD || "secret";
const firstUser = Number(__ENV.FIRST_USER || 1);
// k6's default 60 s, longer than a client waits, would pile up waiting
// requests on a saturated stack
const requestTimeout = __ENV.REQUEST_TIMEOUT || "15s";

// A failed run stopped early: its flow is not what the client does. A test
// that never reaches the stack, such as a launcher icon switch, has nothing
// to replay
const flowsFile = JSON.parse(open(flowsPath));
// Requests that create the tenant settings the recorded client read
const tenantSettings = flowsFile.tenantSettings;
const flows = flowsFile.flows.filter(
  (flow) =>
    flow.result === "pass" &&
    flow.steps.length > 0 &&
    (scenarioIds.length === 0 || scenarioIds.includes(flow.scenario)),
);
if (flows.length === 0) {
  throw new Error(`no passing flow in ${flowsPath} for ${scenarioIds}`);
}
const repeat = Number(__ENV.REPEAT || 1);
const unmarked = flows.filter((flow) => flow.body === undefined);
if (repeat > 1 && unmarked.length > 0) {
  const names = unmarked.map((flow) => flow.scenario ?? flow.test);
  throw new Error(`REPEAT needs each flow's body, none in ${names}`);
}

export const options = {
  insecureSkipTLSVerify: true,
  // url carries ids and tokens: a series per user otherwise
  systemTags: [
    "proto",
    "subproto",
    "status",
    "method",
    "name",
    "group",
    "check",
    "error",
    "error_code",
    "tls_version",
    "scenario",
    "service",
    "expected_response",
  ],
  scenarios: {
    flows: {
      executor: "shared-iterations",
      vus: users,
      iterations: Number(__ENV.ITERATIONS || users),
      maxDuration: __ENV.MAX_DURATION || "10m",
    },
  },
  thresholds: {
    checks: ["rate==1.0"],
    flow_skipped: ["count==0"],
  },
};

// A client on the SIP websocket has a WebRTC line: wss contacts, and the
// DTLS offers its calls send
const onSipWebSocket = flows.some((flow) =>
  flow.steps.some((step) => step.sip),
);
// Each replayed user gets a peer for every other user its calls have: the
// accounts after the replayed users'
const partiesPerUser = Math.max(
  0,
  ...flows.flatMap((flow) =>
    flow.steps
      .filter((step) => step.sip)
      .flatMap((step) => step.receive.concat(step.send))
      .map((message) => message.party ?? 0),
  ),
);

export function setup() {
  if (tenantSettings.length === 0 && !onSipWebSocket) return;
  const admin = __ENV.WAZO_ADMIN_USERNAME;
  const adminPassword = __ENV.WAZO_ADMIN_PASSWORD;
  if (!admin || !adminPassword) {
    throw new Error(
      "WAZO_ADMIN_USERNAME and WAZO_ADMIN_PASSWORD are required to set up " +
        "the tenant settings and the users' WebRTC lines",
    );
  }
  const username = usernameTemplate.replaceAll("{i}", String(firstUser));
  const tenant = createToken(engine, username, userPassword).metadata
    .tenant_uuid;
  const headers = {
    "Content-Type": "application/json",
    "Wazo-Tenant": tenant,
    "X-Auth-Token": createToken(engine, admin, adminPassword).token,
  };
  for (const { method, path, body } of tenantSettings) {
    const url = `https://${engine}${path}`;
    const response = http.request(method, url, JSON.stringify(body), {
      headers,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${method} ${path}: HTTP ${response.status}`);
    }
  }
  if (!onSipWebSocket) return;
  const accounts = Array.from(
    { length: users * (1 + partiesPerUser) },
    (_, index) => ({
      username: usernameTemplate.replaceAll("{i}", String(firstUser + index)),
      password: userPassword,
    }),
  );
  const lines = useWebRtcLines(engine, headers, tenant, accounts);
  const peers = lines.slice(users).map((line) => ({
    ...line,
    ...sipCredentials(engine, headers, line.endpoint),
  }));
  return {
    extensions: lines.slice(0, users).map((line) => line.extension),
    peers,
  };
}

export default async function (data) {
  const iteration = exec.scenario.iterationInTest;
  const index = exec.vu.idInTest - 1;
  const user = firstUser + index;
  const flow = flows[iteration % flows.length];
  await playFlow(
    flow,
    engine,
    {
      username: usernameTemplate.replaceAll("{i}", String(user)),
      password: userPassword,
    },
    {
      timeout: requestTimeout,
      repeat,
      sipAccounts: data && {
        extension: data.extensions[index],
        peers: data.peers.slice(
          index * partiesPerUser,
          (index + 1) * partiesPerUser,
        ),
      },
    },
  );
}
