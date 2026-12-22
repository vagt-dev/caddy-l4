// A rate_limit handler caps the requests one key makes in a time window.
//
// The key is the client IP. The server trusts X-Forwarded-For from any peer
// here, so one test client can stand in for several visitors.
const HOST = process.env.CADDY_HOST ?? "caddy-under-test";
const ADMIN = `http://${HOST}:2019`;
const SITE = `http://${HOST}:8080`;
const MAX_EVENTS = 3;
const WINDOW_SECONDS = 5;

const config = {
	admin: { listen: "0.0.0.0:2019", origins: [`${HOST}:2019`, ADMIN] },
	apps: {
		http: {
			servers: {
				srv0: {
					listen: [":8080"],
					automatic_https: { disable: true },
					trusted_proxies: { source: "static", ranges: ["0.0.0.0/0", "::/0"] },
					routes: [
						{
							handle: [
								{
									handler: "rate_limit",
									rate_limits: {
										per_visitor: {
											key: "{http.vars.client_ip}",
											window: `${WINDOW_SECONDS}s`,
											max_events: MAX_EVENTS,
										},
									},
								},
								{ handler: "static_response", body: "ok" },
							],
						},
					],
				},
			},
		},
	},
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function load() {
	const res = await fetch(`${ADMIN}/load`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ADMIN },
		body: JSON.stringify(config),
	});
	if (!res.ok) throw new Error(`load: ${res.status} ${await res.text()}`);
}

async function visit(ip) {
	const res = await fetch(SITE, { headers: { "X-Forwarded-For": ip } });
	await res.text();
	return { status: res.status, retryAfter: res.headers.get("retry-after") };
}

const failures = [];
const expect = (ok, message) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
	if (!ok) failures.push(message);
};

for (let attempt = 0; ; attempt++) {
	try {
		await load();
		break;
	} catch (err) {
		if (attempt >= 40) throw err;
		await sleep(250);
	}
}

const visitor = "203.0.113.1";
const otherVisitor = "203.0.113.2";

const withinLimit = [];
for (let i = 0; i < MAX_EVENTS; i++) {
	withinLimit.push((await visit(visitor)).status);
}
const overLimit = await visit(visitor);
const other = await visit(otherVisitor);

expect(withinLimit.every((s) => s === 200), `requests up to the limit are served (got ${JSON.stringify(withinLimit)})`);
expect(overLimit.status === 429, `the request over the limit is answered with 429 (got ${overLimit.status})`);

const retryAfter = Number(overLimit.retryAfter);
const retryAfterIsUsable = Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= WINDOW_SECONDS + 1;
expect(retryAfterIsUsable, `Retry-After names a wait within the window (got ${overLimit.retryAfter})`);
expect(other.status === 200, `another visitor is still served (got ${other.status})`);

if (retryAfterIsUsable) {
	await sleep(retryAfter * 1000);
	const afterWait = await visit(visitor);
	expect(afterWait.status === 200, `the visitor is served again after that wait (got ${afterWait.status})`);
}

process.exit(failures.length === 0 ? 0 : 1);
