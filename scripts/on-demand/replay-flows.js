// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// Many users doing what a client's recorded tests did: each iteration logs
// one user in and replays one flow of a traffic capture (a flows file), the
// requests at their recorded pace.

import exec from "k6/execution";
import { playFlow } from "../../modules/flows.js";

const engine = __ENV.WAZO_ENGINE;
const flowsPath = __ENV.FLOWS;
if (!engine || !flowsPath) {
  throw new Error("WAZO_ENGINE and FLOWS are required");
}
const scenarioIds = (__ENV.SCENARIOS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const part = __ENV.PART || "all";
if (!["all", "login"].includes(part)) {
  throw new Error(`PART must be all or login, not ${part}`);
}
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
const flows = JSON.parse(open(flowsPath)).flows.filter(
  (flow) =>
    flow.result === "pass" &&
    flow.steps.length > 0 &&
    (scenarioIds.length === 0 || scenarioIds.includes(flow.scenario)),
);
if (flows.length === 0) {
  throw new Error(`no passing flow in ${flowsPath} for ${scenarioIds}`);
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
      vus: Number(__ENV.VUS || users),
      iterations: Number(__ENV.ITERATIONS || users),
      maxDuration: __ENV.MAX_DURATION || "10m",
    },
  },
  thresholds: {
    checks: ["rate==1.0"],
    flow_skipped: ["count==0"],
  },
};

// One user per VU at a time: a second login of the same user can end the
// first's session, as a mobile login does
export default async function () {
  const iteration = exec.scenario.iterationInTest;
  const user = firstUser + ((exec.vu.idInTest - 1) % users);
  const flow = flows[iteration % flows.length];
  await playFlow(
    flow,
    engine,
    {
      username: usernameTemplate.replaceAll("{i}", String(user)),
      password: userPassword,
    },
    { part, timeout: requestTimeout },
  );
}
