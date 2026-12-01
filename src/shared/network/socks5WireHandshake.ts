import net from "node:net";

/**
 * Strict SOCKS5 CONNECT handshake (RFC 1928, with RFC 1929 username/password) over an already
 * connected proxy socket, used by `openSocksTunnel`. Every wire field is checked as soon as it
 * arrives, so a malformed proxy fails at once instead of being trusted (or stalling until the
 * SOCKS cap):
 *
 *  - protocol corruption (bad VER / RSV / ATYP, out-of-range REP, an unoffered method, a failed
 *    auth STATUS, unsolicited bytes before CONNECT, EOF mid-frame) fails as non-retryable
 *    `PROXY_UNREACHABLE`;
 *  - a well-formed RFC 1928 rejection (REP 0x01..0x08) fails with an uncoded
 *    "Socks5 proxy rejected connection - <name>" error, so the next attempt can try the other
 *    address family;
 *  - on success the socket is paused and any bytes the proxy pipelined after the final reply are
 *    unshifted back, in order, for the destination TLS / HTTP layer on top.
 */

export interface Socks5ConnectHandshakeOptions {
  /** An IPv4 / IPv6 literal (ATYP 1 / 4) or a hostname the proxy resolves (ATYP 3). */
  destinationHost: string;
  destinationPort: number;
  username?: string;
  password?: string;
}

const SOCKS_VERSION = 0x05;
const AUTH_VERSION = 0x01;
const METHOD_NO_AUTH = 0x00;
const METHOD_USER_PASS = 0x02;
const METHOD_NONE_ACCEPTABLE = 0xff;
const CMD_CONNECT = 0x01;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;

/** RFC 1928 §6 REP 0x01..0x08, named as `isSocksProxyEstablishmentError` expects. */
const REJECTION_NAMES = [
  "Failure",
  "NotAllowed",
  "NetworkUnreachable",
  "HostUnreachable",
  "ConnectionRefused",
  "TTLExpired",
  "CommandNotSupported",
  "AddressNotSupported",
];

/** A failure of the SOCKS5 proxy itself (never of the destination): non-retryable. */
function proxyProtocolError(message: string): Error {
  return Object.assign(new Error(message), { code: "PROXY_UNREACHABLE" });
}

/** The 16 bytes of an IPv6 literal (full, `::`-compressed or IPv4-embedded; `%zone` dropped). */
function ipv6Bytes(address: string): Buffer {
  let text = address.split("%")[0];
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const [a, b, c, d] = tail.split(".").map(Number);
    const hex = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hex(a, b)}:${hex(c, d)}`;
  }
  const gap = text.indexOf("::");
  const head = (gap === -1 ? text : text.slice(0, gap)).split(":").filter(Boolean);
  const rest =
    gap === -1
      ? []
      : text
          .slice(gap + 2)
          .split(":")
          .filter(Boolean);
  const zeros = new Array<string>(8 - head.length - rest.length).fill("0");
  const out = Buffer.alloc(16);
  [...head, ...zeros, ...rest].forEach((group, i) => out.writeUInt16BE(parseInt(group, 16), i * 2));
  return out;
}

/** RFC 1928 §4 CONNECT request; throws a PROXY_UNREACHABLE error for an unencodable target. */
function encodeConnectRequest(host: string, port: number): Buffer {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw proxyProtocolError("Invalid SOCKS5 destination port");
  }
  let address: Buffer;
  if (net.isIPv4(host)) {
    address = Buffer.from([ATYP_IPV4, ...host.split(".").map(Number)]);
  } else if (net.isIPv6(host)) {
    address = Buffer.concat([Buffer.from([ATYP_IPV6]), ipv6Bytes(host)]);
  } else {
    const name = Buffer.from(host, "utf8");
    if (name.length === 0 || name.length > 255) {
      throw proxyProtocolError("Invalid SOCKS5 destination host name length");
    }
    address = Buffer.concat([Buffer.from([ATYP_DOMAIN, name.length]), name]);
  }
  return Buffer.concat([
    Buffer.from([SOCKS_VERSION, CMD_CONNECT, 0x00]),
    address,
    Buffer.from([port >> 8, port & 0xff]),
  ]);
}

/** RFC 1929 §2 username/password request; throws when a field exceeds 255 bytes. */
function encodeAuthRequest(username: string, password: string): Buffer {
  const user = Buffer.from(username, "utf8");
  const pass = Buffer.from(password, "utf8");
  if (user.length > 255 || pass.length > 255) {
    throw proxyProtocolError("SOCKS5 username or password is longer than 255 bytes");
  }
  return Buffer.concat([
    Buffer.from([AUTH_VERSION, user.length]),
    user,
    Buffer.from([pass.length]),
    pass,
  ]);
}

/**
 * Final-reply frame length once ATYP (and a domain's length byte) has arrived: null while more
 * bytes are needed, -1 for an unknown ATYP.
 */
function finalReplyLength(buf: Buffer): number | null {
  if (buf.length < 4) return null;
  const atyp = buf[3];
  if (atyp === ATYP_IPV4) return 4 + 4 + 2;
  if (atyp === ATYP_IPV6) return 4 + 16 + 2;
  if (atyp !== ATYP_DOMAIN) return -1;
  return buf.length < 5 ? null : 4 + 1 + buf[4] + 2;
}

/**
 * Run the CONNECT handshake on `socket` (already connected to the proxy). `onDone` runs at most
 * once: `null` once the tunnel is up (socket paused, pipelined bytes unshifted), else the error.
 * The returned function detaches every handshake listener synchronously and suppresses `onDone`.
 */
export function performSocks5ConnectHandshake(
  socket: net.Socket,
  options: Socks5ConnectHandshakeOptions,
  onDone: (error: Error | null) => void
): () => void {
  const username = options.username ?? "";
  const password = options.password ?? "";
  const hasCredentials = username.length > 0 || password.length > 0;
  const offered = hasCredentials ? [METHOD_NO_AUTH, METHOD_USER_PASS] : [METHOD_NO_AUTH];
  let stage: "greeting" | "auth" | "reply" = "greeting";
  let buf: Buffer = Buffer.alloc(0);
  let finished = false;

  const detach = () => {
    socket.removeListener("data", onData);
    socket.removeListener("end", onClosed);
    socket.removeListener("close", onClosed);
    socket.removeListener("error", finish);
  };
  function finish(error: Error | null): void {
    if (finished) return;
    finished = true;
    detach();
    onDone(error);
  }
  function onClosed(): void {
    finish(proxyProtocolError("SOCKS5 proxy closed during handshake"));
  }
  const send = (frame: Buffer) => {
    buf = Buffer.alloc(0);
    socket.write(frame, (error?: Error | null) => {
      if (error) finish(error);
    });
  };

  let connectRequest: Buffer;
  let authRequest: Buffer | null;
  try {
    connectRequest = encodeConnectRequest(options.destinationHost, options.destinationPort);
    authRequest = hasCredentials ? encodeAuthRequest(username, password) : null;
  } catch (error) {
    queueMicrotask(() => finish(error as Error));
    return () => {
      finished = true;
    };
  }

  /** Stage 1 (RFC 1928 §3): VER, then a METHOD we offered, and nothing after it. */
  const onGreeting = (): void => {
    if (buf[0] !== SOCKS_VERSION) {
      return finish(proxyProtocolError("Invalid SOCKS5 method selection version"));
    }
    if (buf.length < 2) return;
    if (buf.length > 2) return finish(proxyProtocolError("Unexpected SOCKS5 data before CONNECT"));
    const method = buf[1];
    if (method === METHOD_NONE_ACCEPTABLE || !offered.includes(method)) {
      return finish(proxyProtocolError("SOCKS5 proxy selected no offered authentication method"));
    }
    if (method === METHOD_USER_PASS && authRequest) {
      stage = "auth";
      return send(authRequest);
    }
    stage = "reply";
    send(connectRequest);
  };

  /** Stage 2 (RFC 1929 §2): VER 0x01, STATUS 0x00, and nothing after it. */
  const onAuth = (): void => {
    if (buf[0] !== AUTH_VERSION) {
      return finish(proxyProtocolError("Invalid SOCKS5 authentication reply version"));
    }
    if (buf.length < 2) return;
    if (buf.length > 2) return finish(proxyProtocolError("Unexpected SOCKS5 data before CONNECT"));
    if (buf[1] !== 0x00) return finish(proxyProtocolError("Socks5 Authentication failed"));
    stage = "reply";
    send(connectRequest);
  };

  /** Stage 3 (RFC 1928 §6): VER, REP, RSV and ATYP checked eagerly, then the whole frame. */
  const onReply = (): void => {
    if (buf[0] !== SOCKS_VERSION) {
      return finish(proxyProtocolError("Invalid SOCKS5 final reply version"));
    }
    if (buf.length >= 2 && buf[1] > REJECTION_NAMES.length) {
      return finish(proxyProtocolError("Invalid SOCKS5 final reply code"));
    }
    if (buf.length >= 3 && buf[2] !== 0x00) {
      return finish(proxyProtocolError("Invalid SOCKS5 final reply RSV byte"));
    }
    const frameLength = finalReplyLength(buf);
    if (frameLength === -1) {
      return finish(proxyProtocolError("Invalid SOCKS5 final reply address type"));
    }
    if (frameLength === null || buf.length < frameLength) return;
    const rep = buf[1];
    if (rep !== 0x00) {
      return finish(new Error(`Socks5 proxy rejected connection - ${REJECTION_NAMES[rep - 1]}`));
    }
    socket.pause();
    finished = true;
    detach();
    if (buf.length > frameLength) socket.unshift(Buffer.from(buf.subarray(frameLength)));
    onDone(null);
  };

  function onData(chunk: Buffer): void {
    if (finished) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (stage === "greeting") onGreeting();
    else if (stage === "auth") onAuth();
    else onReply();
  }

  socket.on("data", onData);
  socket.once("end", onClosed);
  socket.once("close", onClosed);
  socket.once("error", finish);
  socket.write(Buffer.from([SOCKS_VERSION, offered.length, ...offered]), (error?: Error | null) => {
    if (error) finish(error);
  });
  return () => {
    finished = true;
    detach();
  };
}
