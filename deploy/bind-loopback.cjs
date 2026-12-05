"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- preload runs as CommonJS */

// Preload for deploy/up.sh: Node's `server.listen(port)` binds every interface.
// The plain-process path should stay on loopback unless the operator opts out,
// so insert the host when the caller did not supply one. The API never sets an
// explicit host, so this only affects the default overloads. Set OLB_BIND_HOST
// to choose the address; unset leaves Node's behaviour untouched.
const net = require("node:net");

const host = process.env.OLB_BIND_HOST;
if (host) {
  const originalListen = net.Server.prototype.listen;

  net.Server.prototype.listen = function listen(...args) {
    const first = args[0];
    const isPort =
      typeof first === "number" ||
      (typeof first === "string" && /^\d+$/.test(first));

    if (isPort && typeof args[1] !== "string") {
      // listen(port[, backlog][, callback])
      return originalListen.call(this, first, host, ...args.slice(1));
    }

    if (first && typeof first === "object" && first.host === undefined) {
      // listen({ port, ... })
      return originalListen.call(this, { ...first, host }, ...args.slice(1));
    }

    return originalListen.apply(this, args);
  };
}
