// Copyright 2026 The Wazo Authors  (see the AUTHORS file)
// SPDX-License-Identifier: GPL-3.0-or-later

// SIP messages as text: reading one, and the digest a challenge asks for

import crypto from "k6/crypto";

const REASONS = {
  100: "Trying",
  180: "Ringing",
  200: "OK",
  404: "Not Found",
  481: "Call/Transaction Does Not Exist",
  486: "Busy Here",
  487: "Request Terminated",
  603: "Decline",
};

export const random = (bytes) => crypto.hexEncode(crypto.randomBytes(bytes));

export function parse(text) {
  const [head] = text.split("\r\n\r\n", 1);
  const body = text.slice(head.length + 4);
  const [firstLine, ...lines] = head.split("\r\n");
  const headers = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  const header = (name) =>
    headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const status = /^SIP\/2\.0 (\d{3})/.exec(firstLine);
  return {
    status: status ? Number(status[1]) : null,
    method: status ? null : firstLine.split(" ", 1)[0],
    headers,
    header,
    body,
    cseq: /^(\d+)\s+(\w+)/.exec(header("CSeq") ?? "") ?? [],
  };
}

// tag: the answering side's, for a request that opens a dialog
export function response(request, status, tag, headers = [], body = "") {
  const copied = request.headers.filter(([name]) =>
    ["via", "from", "call-id", "cseq"].includes(name.toLowerCase()),
  );
  const to = request.header("To");
  const lines = [
    `SIP/2.0 ${status} ${REASONS[status] ?? "Answer"}`,
    ...copied.map(([name, value]) => `${name}: ${value}`),
    `To: ${to.includes(";tag=") ? to : `${to};tag=${tag}`}`,
    ...headers,
    `Content-Length: ${body.length}`,
  ];
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

function digestParams(challenge) {
  const params = {};
  for (const [, key, quoted, bare] of challenge.matchAll(
    /(\w+)=(?:"([^"]*)"|([^\s,]+))/g,
  )) {
    params[key] = quoted ?? bare;
  }
  return params;
}

// RFC 2617, qop=auth or none
export function authorization(challenge, method, uri, username, password) {
  const { realm, nonce, opaque, qop } = digestParams(challenge);
  const ha1 = crypto.md5(`${username}:${realm}:${password}`, "hex");
  const ha2 = crypto.md5(`${method}:${uri}`, "hex");
  let value =
    `Digest username="${username}", realm="${realm}", nonce="${nonce}", ` +
    `uri="${uri}", algorithm=MD5`;
  if (qop) {
    const cnonce = random(8);
    const nc = "00000001";
    const response = crypto.md5(
      `${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`,
      "hex",
    );
    value += `, qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
  } else {
    value += `, response="${crypto.md5(`${ha1}:${nonce}:${ha2}`, "hex")}"`;
  }
  return opaque === undefined ? value : `${value}, opaque="${opaque}"`;
}
