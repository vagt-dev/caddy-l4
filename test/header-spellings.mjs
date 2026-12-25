// Request headers spelled with "_" or "." reach the backend, except those a CGI
// or PHP backend could mistake for a header a proxy sets, or for another header
// in the same request.
//
// Requests are proxied to a server in this script, which records the header
// names and values it receives.
import http from "node:http";
import net from "node:net";

const HOST = process.env.CADDY_HOST ?? "caddy-under-test";
const ADMIN = `http://${HOST}:2019`;
const SITE_PORT = 8080;

// The address Caddy can reach this script on.
function ownAddress() {
	return new Promise((resolve, reject) => {
		const socket = net.connect(2019, HOST, () => {
			resolve(socket.localAddress);
			socket.destroy();
		});
		socket.once("error", reject);
	});
}

function config(backend) {
	const proxyToBackend = {
		handler: "reverse_proxy",
		// Docker can set HTTP_PROXY in the container, and Caddy would then send
		// these requests to that proxy instead of the backend.
		transport: { protocol: "http", network_proxy: { from: "none" } },
		upstreams: [{ dial: backend }],
	};
	return {
		admin: { listen: "0.0.0.0:2019", origins: [`${HOST}:2019`, ADMIN] },
		apps: {
			http: {
				servers: {
					srv0: {
						listen: [`:${SITE_PORT}`],
						automatic_https: { disable: true },
						client_ip_headers: ["X-Forwarded-For", "X-Edge-Visitor"],
						routes: [{ handle: [proxyToBackend] }],
					},
				},
			},
		},
	};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function load(backend) {
	const res = await fetch(`${ADMIN}/load`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ADMIN },
		body: JSON.stringify(config(backend)),
	});
	if (!res.ok) throw new Error(`load: ${res.status} ${await res.text()}`);
}

// Sends the header lines as written and resolves to the headers the backend
// received: values by lowercased name, in order.
function send(lines) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(SITE_PORT, HOST);
		let response = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => (response += chunk));
		socket.once("error", reject);
		socket.once("end", () => {
			const body = response.slice(response.indexOf("\r\n\r\n") + 4);
			try {
				resolve(JSON.parse(body));
			} catch {
				reject(new Error(`unexpected response: ${response}`));
			}
		});
		const head = ["GET / HTTP/1.0", "Host: app.test", ...lines];
		socket.write(`${head.join("\r\n")}\r\n\r\n`);
	});
}

function receivedHeaders(rawHeaders) {
	const received = {};
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = rawHeaders[i].toLowerCase();
		received[name] = [...(received[name] ?? []), rawHeaders[i + 1]];
	}
	return received;
}

const failures = [];
const expect = (ok, message) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
	if (!ok) failures.push(message);
};

async function expectReceived(name, lines, expected) {
	const received = await send(lines);
	const values = received[name.toLowerCase()] ?? [];
	const matches = JSON.stringify(values) === JSON.stringify(expected);
	expect(matches, `${lines.join(", ")}: the backend gets ${name} ${JSON.stringify(expected)} (got ${JSON.stringify(values)})`);
}

const backend = http.createServer((req, res) => {
	const body = JSON.stringify(receivedHeaders(req.rawHeaders));
	res.writeHead(200, { "Content-Length": Buffer.byteLength(body) });
	res.end(body);
});
await new Promise((resolve) => backend.listen(0, "0.0.0.0", resolve));

for (let attempt = 0; ; attempt++) {
	try {
		await load(`${await ownAddress()}:${backend.address().port}`);
		break;
	} catch (err) {
		if (attempt >= 40) throw err;
		await sleep(250);
	}
}

await expectReceived("X_Api_Key", ["X_Api_Key: k"], ["k"]);
await expectReceived("webhook.id", ["webhook.id: w"], ["w"]);
await expectReceived("trace_id.v1", ["trace_id.v1: t"], ["t"]);
await expectReceived("X_Tag", ["X_Tag: one", "X_Tag: two"], ["one", "two"]);
await expectReceived("event.tag", ["event.tag: one", "event.tag: two"], ["one", "two"]);
await expectReceived("X-Requested-With", ["X-Requested-With: XMLHttpRequest"], ["XMLHttpRequest"]);
await expectReceived("X-Api-Key", ["X-Api-Key: one", "X-Api-Key: two"], ["one", "two"]);

// None of these requests carries the hyphenated name.
const SPOOFED = [
	"X_Forwarded_For",
	"X.Forwarded.For",
	"X_Forwarded.For",
	"X-Forwarded_For",
	"x_forwarded_for",
	"X_FORWARDED_FOR",
	"X_Forwarded_Proto",
	"X.Forwarded.Host",
	"X_Real_IP",
	"CF_Connecting_IP",
	"X_Vagt_Site_Access",
	"X.Vagt.Error.Origins",
	"Remote_User",
	"Transfer_Encoding",
	"X_Edge_Visitor", // from client_ip_headers
];
for (const name of SPOOFED) {
	await expectReceived(name, [`${name}: 203.0.113.9`], []);
}

const withHyphens = ["X-Account-Id: real", "X_Account_Id: other", "X.Account.Id: other"];
await expectReceived("X-Account-Id", withHyphens, ["real"]);
await expectReceived("X_Account_Id", withHyphens, []);
await expectReceived("X.Account.Id", withHyphens, []);

const withoutHyphens = ["X_Account_Id: one", "X.Account.Id: two"];
await expectReceived("X_Account_Id", withoutHyphens, []);
await expectReceived("X.Account.Id", withoutHyphens, []);

process.exit(failures.length === 0 ? 0 : 1);
