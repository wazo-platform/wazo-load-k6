// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

import encoding from "k6/encoding";
import http from "k6/http";

export function createToken(engine, username, password) {
  const credentials = encoding.b64encode(`${username}:${password}`);
  const body = JSON.stringify({ backend: "wazo_user", expiration: 600 });
  const response = http.post(`https://${engine}/api/auth/0.1/token`, body, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${credentials}`,
    },
  });
  if (response.status !== 200) {
    throw new Error(`token for ${username}: HTTP ${response.status}`);
  }
  return response.json("data");
}

function confd(method, url, body, headers) {
  const response = http.request(method, url, body && JSON.stringify(body), {
    headers,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${method} ${url}: HTTP ${response.status}`);
  }
  return response;
}

// Gives each user's lines the templates a WebRTC user gets, as confd's user
// import does: the last one wins, so webrtc comes after global. Returns each
// user's uuid, extension and SIP endpoint.
export function useWebRtcLines(engine, headers, tenant, users) {
  const api = `https://${engine}/api/confd/1.1`;
  const templates = confd("GET", `${api}/tenants/${tenant}`, null, headers);
  const body = {
    templates: [
      { uuid: templates.json("global_sip_template_uuid") },
      { uuid: templates.json("webrtc_sip_template_uuid") },
    ],
  };
  return users.map(({ username, password }) => {
    const { uuid } = createToken(engine, username, password).metadata;
    const user = confd("GET", `${api}/users/${uuid}`, null, headers).json();
    for (const { endpoint_sip: endpoint } of user.lines) {
      if (!endpoint) continue;
      confd("PUT", `${api}/endpoints/sip/${endpoint.uuid}`, body, headers);
    }
    const [line] = user.lines;
    return {
      uuid,
      extension: line?.extensions?.[0]?.exten,
      endpoint: line?.endpoint_sip?.uuid,
    };
  });
}

// What a client registers with
export function sipCredentials(engine, headers, endpoint) {
  const url = `https://${engine}/api/confd/1.1/endpoints/sip/${endpoint}`;
  const options = confd("GET", url, null, headers).json("auth_section_options");
  const option = (key) => options.find(([name]) => name === key)?.[1];
  return { username: option("username"), password: option("password") };
}
