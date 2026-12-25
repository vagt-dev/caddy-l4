# Patches to Caddy

Applied in order to the Caddy release tag the base image names, by the
`Dockerfile`. A patch that no longer applies fails the build.

## 0001: retire connections on a stopped server

On a config reload `net/http`'s `Server.Shutdown` closes the old server's
listeners and then starts the HTTP/2 graceful shutdown asynchronously, and
`x/net/http2` sends a GOAWAY only to the connections registered with it at that
moment. A connection the old server accepted whose TLS handshake was still in
flight registers afterwards and misses it. Built with Go 1.27 or later, the
server sends that connection a GOAWAY only once none of its streams is open, so
a CDN that multiplexes requests over it, or one long response, keeps it
answering from the superseded config. Built with an older Go, it never receives
a GOAWAY and does so for as long as the client holds it open. Each leaked
connection also keeps the old server's `Shutdown` waiting. A `grace_period`
does not help: once it expires `Shutdown` stops waiting, but nothing closes the
connection.

The patch marks a server as stopping before `Shutdown` and has it answer any
HTTP/2 request with `Connection: close`, which the HTTP/2 server turns into a
GOAWAY for that connection. The leaked connection serves the requests already
sent on it and then closes, so the client's next request reaches the live
config. No in-flight request is cut short.

`test/reload-retires-connections.mjs` reproduces the race deterministically:
it fails against an unpatched build and passes against this one.

Drop the patch once Caddy, Go or `x/net/http2` retires late-registered
connections itself, including those with a stream open, which the test will show.

## 0002: drop only colliding header spellings

CGI-style backends turn `-` into `_` in header names, and PHP also turns `.`
into `_`. Such a backend reads `X_Forwarded_For` or `X.Forwarded.For` as
`X-Forwarded-For`, so a client could use one to fake a header a proxy sets.
Stock Caddy prevents this by dropping every request header with `_` (since
2.11.4, GHSA-f59h-q822-g45g) or `.` (since 2.11.6, GHSA-49wc-4hcv-v58q) in its
name. That also drops headers apps use, such as `X_Api_Key` and `webhook.id`.

The patch drops only the spellings that collide. Two names are the same when
they match after ignoring case and treating `-`, `_` and `.` as one character.
A header with `_` or `.` in its name is dropped when it is the same as:

- a protected name, even if the request does not carry the hyphenated header:
  - any name starting `X-Forwarded-` or `X-Vagt-`
  - `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`
  - `Remote-User`, `Remote-Groups`, `Remote-Name`, `Remote-Email`
  - `Content-Length`, `Transfer-Encoding`, `Early-Data`
  - the names in the server's `client_ip_headers`
- another spelling in the same request. The hyphenated header is kept. If there
  is none, all the spellings are dropped.

Every other header passes with all its values. Names with only hyphens are
never dropped.

### What Vagt has to configure

Nothing. The request headers Vagt sets or trusts are all covered by the list
above. A header Vagt starts to set or trust later is covered if its name starts
with `X-Vagt-` or it is listed in `client_ip_headers`. Any other name has to be
added to `protectedHeaderNames` in the patch. Until it is, a client can send its
`_` or `.` spelling to a backend whenever the hyphenated header is absent from
the client's request, even if a route adds that header afterwards.

Leave `expected_underscore_headers` and `expected_dot_headers` unset. Setting
either one brings back Caddy's stock filter for that whole server, which drops
every `_` and `.` name not listed.

### What is given up compared with stock Caddy

Stock Caddy protects every hyphenated name. This build protects only the names
above, and names sent twice in one request. An app that trusts some other
hyphenated header, for example one its own auth proxy or a `forward_auth` route
adds, can be sent a `_` or `.` spelling of it. This matters only for backends
that treat the spellings as one name.

`test/header-spellings.mjs` covers both sides: ordinary names fail it against a
build without this patch, and spoofed names fail it against Caddy 2.11.2.

Caddy's own tests `LogsDroppedUnderscoreHeader`, `LogsDroppedDotHeader` and
`DropsMixedUnderscoreDotHeaderByDefault` expect the stock filter and fail with
this patch applied.

Drop the patch once Caddy can pass these headers while still dropping the ones
that collide.
