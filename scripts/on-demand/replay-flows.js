// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// Many users doing what a client's recorded tests did: each iteration logs
// one user in and replays one flow of a traffic capture (a flows file), the
// requests at their recorded pace.

import exec from "k6/execution";
import http from "k6/http";
import { playFlow } from "../../modules/flows.js";
import { createToken } from "../../modules/wazo.js";

const TENANT_SETTINGS = [
  {
    read: /^\/api\/confd\/1\.1\/users\/[^/]+\/external\/apps\/([^/?{]+)/,
    create: (name) => [
      `/api/confd/1.1/external/apps/${name}`,
      { configuration: {} },
    ],
  },
  {
    read: /^\/api\/auth\/0\.1\/users\/[^/]+\/external\/mobile\/sender_id/,
    // No push credentials: the load registers a recorded device's push token
    create: () => [
      "/api/auth/0.1/external/mobile/config",
      { fcm_sender_id: "1" },
    ],
  },
];

const engine = __ENV.WAZO_ENGINE;
const flowsPath = __ENV.FLOWS;
if (!engine || !flowsPath) {
  throw new Error("WAZO_ENGINE and FLOWS are required");
}
const scenarioIds = (__ENV.SCENARIOS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const users = Number(__ENV.USERS || 1);
const vus = Number(__ENV.VUS || users);
// A second login of the same user can end the first's session, as a mobile
// login does
if (vus > users) {
  throw new Error(`VUS=${vus} would share USERS=${users}: one user per VU`);
}
const usernameTemplate = __ENV.USERNAME_TEMPLATE || "dev+user{i}@wazo.io";
const userPassword = __ENV.USER_PASSWORD || "secret";
const firstUser = Number(__ENV.FIRST_USER || 1);
// k6's default 60 s, longer than a client waits, would pile up waiting
// requests on a saturated stack
const requestTimeout = __ENV.REQUEST_TIMEOUT || "15s";

// A failed run stopped early: its flow is not what the client does. A test
// that never reaches the stack, such as a launcher icon switch, has nothing
// to replay
const flows = JSON.parse(open(flowsPath)).flows.filter(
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
      vus,
      iterations: Number(__ENV.ITERATIONS || users),
      maxDuration: __ENV.MAX_DURATION || "10m",
    },
  },
  thresholds: {
    checks: ["rate==1.0"],
    flow_skipped: ["count==0"],
  },
};

// The tenant settings a flow read with success, which a fresh stack lacks:
// path read -> path and body of the setting to create
function settingsRead() {
  const settings = new Map();
  for (const flow of flows) {
    for (const step of flow.steps) {
      if (step.method !== "GET" || step.status !== 200) continue;
      for (const { read, create } of TENANT_SETTINGS) {
        const match = read.exec(step.path);
        if (match) settings.set(...create(match[1]));
      }
    }
  }
  return settings;
}

export function setup() {
  const settings = settingsRead();
  if (settings.size === 0) return;
  const admin = __ENV.WAZO_ADMIN_USERNAME;
  const adminPassword = __ENV.WAZO_ADMIN_PASSWORD;
  if (!admin || !adminPassword) {
    const paths = [...settings.keys()];
    throw new Error(
      `WAZO_ADMIN_USERNAME and WAZO_ADMIN_PASSWORD are required to create ${paths}`,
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
  for (const [path, body] of settings) {
    const url = `https://${engine}${path}`;
    if (http.get(url, { headers }).status === 200) continue;
    const created = http.post(url, JSON.stringify(body), { headers });
    if (created.status !== 201) {
      throw new Error(`${path}: HTTP ${created.status}`);
    }
  }
}

export default async function () {
  const iteration = exec.scenario.iterationInTest;
  const user = firstUser + exec.vu.idInTest - 1;
  const flow = flows[iteration % flows.length];
  await playFlow(
    flow,
    engine,
    {
      username: usernameTemplate.replaceAll("{i}", String(user)),
      password: userPassword,
    },
    { timeout: requestTimeout, repeat },
  );
}
