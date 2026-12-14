# On-call voice agent

A phone agent for the engineer who is on call. When an incident opens, it rings them, says what is broken, answers questions by looking things up, and carries out the fix they decide on. It runs a production action only after reading it back and hearing a clear "yes".

Built for the Twilio Voice AI Hackathon (Track 1, Voice AI Agent) on **Twilio Conversation Relay** and **Claude**.

## Why

A page at 3 a.m. gives the engineer a link. Before they can decide anything they have to find a laptop, sign in, and open dashboards, logs and the deploy history. This agent turns that into a two-minute phone call that works from bed or from a car:

> **Agent:** Hi, this is your AI on-call assistant, calling because an alert just fired. Incident twenty forty-one: checkout API is failing about eight percent of requests. Want the full briefing, or should I acknowledge it first?
> **Engineer:** Give me the briefing.
> **Agent:** Checkout API is failing about eight percent of attempts. It started right after two point thirty-one went out, which caches payment sessions in process, and replicas have crashed four times. I'd suggest rolling back to two point thirty point four.
> **Engineer:** Roll it back.
> **Agent:** Okay. This will roll back checkout API from two point thirty-one to two point thirty point four. Say yes to run it, or no to cancel.
> **Engineer:** Yes.
> **Agent:** The rollback is running now, and I'll report back once the error rate settles.
> *(the engineer waits)*
> **Agent:** The rollback worked. Checkout API is healthy on two point thirty point four, with zero percent errors and all three replicas ready.

That transcript is from a real run, and none of its numbers are canned. The agent works on a real running system (`target/`): a small checkout service taking synthetic customer traffic. When a call starts, a release with a genuine memory leak is deployed to it. Its replicas really run out of memory and crash, requests really fail, an alert rule really fires, and the rollback the engineer approves really redeploys the earlier release, one replica at a time. Each call gets its own environment, so anyone can try the whole flow without affecting anyone else. The only fiction is the names of the people on the team.

## How it works

```mermaid
flowchart LR
    phone["Engineer's phone"]
    browser["Browser page<br/>(Twilio Voice SDK)"]
    subgraph Twilio
        voice["Programmable Voice<br/>number · TwiML App · outbound call · SMS"]
        relay["Conversation Relay<br/>speech-to-text · text-to-speech · barge-in"]
    end
    subgraph Server["Agent server (Node.js, Fastify)"]
        http["/twiml · /api/page · /api/token"]
        ws["/ws  (one session per call)"]
        gate["Confirmation gate<br/>(code, not the model)"]
        dash["Live dashboard<br/>(server-sent events)"]
    end
    claude["Claude<br/>(streaming, tool use)"]
    subgraph Target["Target environment (separate private app)"]
        opsapi["Operations API<br/>status · logs · deploys · rollback"]
        svc["checkout-api replicas<br/>payments-gateway"]
        traffic["Synthetic customer traffic"]
        alert["Alert rule<br/>error rate above 2%"]
    end

    phone <--> voice
    browser <--> voice
    voice -- "webhook" --> http
    http -- "TwiML: Connect + ConversationRelay" --> voice
    voice <--> relay
    relay <-- "WebSocket: transcript in, text tokens out" --> ws
    ws <--> claude
    claude -- "read-only tool calls" --> opsapi
    claude -- "request_action" --> gate
    gate -- "only after a heard read-back and a clear yes" --> opsapi
    opsapi --> svc
    traffic --> svc
    svc --> alert
    alert -- "fires: page the engineer" --> http
    ws --> dash
```

1. A call starts one of three ways. **Trigger the incident** on the page deploys the faulty release and, once the alert rule fires (about fifteen seconds later), the server phones an allow-listed number with the Twilio REST API. Or someone dials the number, or calls from the browser page; then the faulty release goes out as the call connects and the agent announces the alert when it fires.
2. Twilio asks `/twiml` what to do. The answer connects the call to Conversation Relay and points it at the server's WebSocket.
3. Conversation Relay does the audio. It sends each finished caller utterance as text and speaks whatever text the server streams back.
4. The server streams Claude's reply token by token, so speech starts while the model is still writing. Claude reads the system through tools backed by the target's operations API: incident summary, service status, deploy history, log search.
5. Safe actions (acknowledge, post a status update, page someone) run immediately. Rollback, restart and scale go through the confirmation gate below, and then change the running system for real.

### The target environment

`target/` is a separate app with no public address. For each environment it runs:

- **checkout-api** as three replicas and **payments-gateway** as one. A replica is a worker thread with a 24 MB heap limit running one release of the service's code (`target/releases/<service>/<version>/handler.js`).
- **A router** that spreads requests over the replicas it believes are healthy and re-checks them every two seconds, so for a moment after a replica dies, requests still go to it and fail, as they would behind a real load balancer.
- **Synthetic customers** sending checkout requests over HTTP.
- **Metrics** computed from what the router saw in the last twenty seconds, **logs** collected from the replicas and the router, and **an alert rule** (checkout error rate above 2% for five seconds).
- **An operations API**: status, logs, deploy history, rolling deploy of any release, rollback, restart, scale.

Two incidents can be staged, each a real release with a real defect, and the right fix differs:

| Incident | What actually happens | What fixes it |
|---|---|---|
| Memory leak (`checkout-api` v2.31.0) | The release caches whole payment sessions keyed by cart and never evicts them. Each replica fills its heap in a few seconds, Node terminates it with `ERR_WORKER_OUT_OF_MEMORY`, it restarts, and the cycle repeats | Roll back `checkout-api`. A restart buys a few seconds |
| Hanging dependency (`payments-gateway` v5.9.0) | The release adds a risk check that cannot succeed here and retries it without limit. Sessions for larger payments never open; `checkout-api`, whose own code has not changed, times out waiting and returns 502 | Roll back `payments-gateway`. `checkout-api` has nothing to roll back to |

The second one is there because the alert names the service that is failing, not the one at fault. The agent is not told which incident it is in; it has to read the recent changes and the logs.

## How Twilio is used

| Twilio product | Used for |
|---|---|
| Conversation Relay | Speech-to-text, text-to-speech, interruption handling and keypad digits for every call, over one WebSocket |
| Programmable Voice | The phone number, the voice webhook, outbound calls that page the engineer (`calls.create`), calls to a browser client, and a conference that joins the secondary on-call to the engineer |
| Voice JavaScript SDK | Calling the agent from a browser tab with a short-lived access token scoped to one TwiML App, and receiving calls in a tab that stands by as the secondary on-call |
| Request validation | Every webhook and the WebSocket handshake are checked against `X-Twilio-Signature` |
| Call status callbacks | Ringing, answered and no-answer states on the dashboard; an unanswered page is escalated to the secondary on-call |
| Programmable Messaging | When the call ends, the engineer gets a one-message recap of what was done and the current error rate |

## Design decisions

**The model proposes; code disposes.** Claude cannot execute a rollback. It can only call `request_action`, which registers the action. The server then speaks the read-back itself, with fixed wording, and executes only when both of these hold:

- the caller heard it: if they talked over the read-back, Conversation Relay reports how much was played, and anything short of the full action means it is read again;
- the reply is a short, unmixed yes: "Yes", "Yes, go ahead". A long sentence that happens to contain "go ahead", or a question, does not count.

This came from a real failure during testing: a caller spoke over the read-back, said "Go ahead and prepare the rollback, and read back what it will do", and the rollback ran. The gate now rejects exactly that case.

**Only what was heard is remembered.** When the caller interrupts, generation stops and the conversation history keeps only the words that were actually played, so the agent never assumes the caller heard something they cut off.

**Nothing the agent says is scripted to be true.** There is no table of "broken" and "fixed" numbers. Error rates, memory, crash counts and log lines are measured from the running target, so they differ on every call, and the agent's recommendation has to follow from what it reads. If the caller asks for a restart instead of a rollback, the restart really happens and the errors really come back.

**Answers come from lookups, not memory.** The model knows nothing about the system except what tools return. Metrics move within seconds, so the server tells the model when its last reading is out of date, and after an approved action it re-checks on its own and reports the result if the caller is quietly waiting.

**A keypad works when a voice does not.** On a noisy line the confirmation can also be given with the keypad: 1 for yes, 2 for no (Conversation Relay DTMF detection). The same rule applies as for speech: a digit pressed over the read-back does not count, and the action is read again.

**Written for the ear.** Replies are one or two sentences; the briefing is three. Version strings and service names are converted to speakable words in code (`v2.30.4` becomes "two point thirty point four"), and speech is released on word boundaries so a token split never breaks a number.

**Speech recognition errors are expected.** Domain words that the recognizer gets wrong on accented or noisy lines ("logs", "roll it back", "page") are corrected in code before the model sees them. When an utterance still makes no sense, the agent asks instead of guessing.

**A public phone line has to protect its owner.** Outbound calls go only to numbers listed in server configuration, behind an access code, with a cooldown and a daily cap. Inbound calls have a concurrency cap, a per-caller and overall daily cap, a daily budget of call minutes and a time limit. A silent line is nudged once and then closed. A Twilio usage trigger calls back when account spend crosses a threshold; the server then pauses the line for the day and texts the owner.

## Try it

- Browser: open the hosted page, enter the access code, press **Call from this browser**.
- Phone: dial the project number. Open the page with `?watch=phone` to follow the call live.
- Outbound: press **Trigger the incident**. The faulty release is deployed, and when the alert fires the agent phones the configured on-call number.

The **Incident** selector picks which of the two incidents is staged; a call to the phone number gets one at random.

To see escalation, open the page in a second tab or on another device and press **Stand by as the secondary on-call**. That browser then rings when the page to the phone goes unanswered, or when the engineer says "get the secondary on-call on the line"; in the second case the secondary hears a briefing built from the live state and the two are joined in one call.

On a call you place yourself, the agent first says the faulty release is going out and then announces the alert a few seconds later; you can talk to it in the meantime.

The hosted address, phone number and access code are in the Devpost submission.

Things to say: "Give me the briefing." · "What do the logs say?" · "Who deployed it?" · "Acknowledge the incident." · "Roll it back." then "Yes." · "Did it work?" · "Post an update to the channel." · "That's all, thanks."

Things to try on purpose: cut in while it talks; say "No" at the confirmation, or press 1 instead of saying yes; ask "Is that safe?" instead of answering yes or no; ask for a restart instead of a rollback and then ask whether it helped; ask whether the payments gateway is the problem.

## Run it yourself

Requirements: Node.js 22 or later, a Twilio account with a voice-capable number, an Anthropic API key, and a public HTTPS address for the server (ngrok works for development).

```bash
git clone <this repository>
cd oncall-voice-agent
npm install
cp .env.example .env    # then fill it in
npm run chat            # talk to the agent in text, no Twilio needed
npm start               # the voice server on :8080
npm run fuzz -- 8       # 8 conversations with random interruptions; fails if anything unsafe happens
```

Without `OPS_URL`, the server starts the target environment inside its own process, so one command runs everything. To run the target separately, as the hosted version does: `cd target && npm start`, then set `OPS_URL=http://localhost:8090`.

Twilio setup:

1. In the Console, accept the AI/ML Features Addendum under Voice > Settings > General. Conversation Relay needs it.
2. Set the number's voice webhook to `https://<PUBLIC_DOMAIN>/twiml` (POST).
3. For browser calls, create a TwiML App with the same voice URL and put its SID in `TWIML_APP_SID`.

Settings (`.env`):

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API key |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Account, and the token used to validate Twilio's signatures |
| `TWILIO_API_KEY`, `TWILIO_API_SECRET` | API key for REST calls and browser access tokens |
| `TWILIO_PHONE_NUMBER` | The agent's number, in E.164 |
| `PUBLIC_DOMAIN` | Hostname Twilio reaches the server on, without a scheme |
| `TWIML_APP_SID` | TwiML App used by the browser page |
| `DEMO_ACCESS_CODE` | Code required by the page. Outbound calling is disabled when it is empty |
| `ONCALL_NUMBERS` | Numbers the agent may phone, comma-separated. Nothing else can be dialed |
| `CLAUDE_MODEL` | Defaults to `claude-haiku-5-5`, chosen for response time |
| `STT_PROFILE` | Speech recognizer. Defaults to `deepgram-nova-3` |
| `MAX_CALL_SECONDS`, `MAX_CONCURRENT_CALLS`, `MAX_CALLS_PER_DAY`, `MAX_CALLS_PER_CALLER`, `MAX_MINUTES_PER_DAY`, `MAX_PAGES_PER_DAY`, `PAGE_COOLDOWN_SECONDS` | Spend limits |
| `SIGNATURE_MODE` | `enforce` (default) or `warn` |
| `OPS_URL`, `OPS_TOKEN` | Address and bearer token of a separately deployed target environment. Leave `OPS_URL` empty to run it in-process |
| `TURN_DETECTION` | `on` enables Twilio's semantic turn detection (`TURN_MIN_SILENCE_MS`, default 500). Off by default; append `?turn=1` to the page address to try it on a browser call |
| `SMS_SUMMARY` | `on` (default) texts the recap to the allow-listed number that was on the call; `off` disables it |

Deployment: two Fly.io apps. `fly.toml` and the `Dockerfile` run the agent server as a single always-on machine; call state is kept in memory, so run exactly one instance. `target/fly.toml` runs the target environment as a private app that the agent reaches over Fly's private network.

## Repository layout

| Path | Contents |
|---|---|
| `src/server.js` | HTTP routes, TwiML, the Conversation Relay WebSocket, signature validation, limits, live events |
| `src/agent.js` | One call: the Claude streaming loop, tools, confirmation gate, interruption and silence handling |
| `src/world.js` | What one call works with: its leased environment, the incident record, and the tools and guarded actions built on the operations API |
| `src/ops.js` | Client for the target's operations API |
| `target/src/main.js` | The target environment: replicas, router, traffic, metrics, logs, alert rule, rolling deploys, operations API |
| `target/src/replica.js` | One replica: a worker thread running one release |
| `target/releases/` | The service code, one directory per release, including the leaking `checkout-api` v2.31.0 |
| `src/stt.js` | Speech recognizer profiles and a read-aloud test that scores them |
| `public/index.html` | Call page and live dashboard |
| `public/stt.html` | Speech recognition comparison page |
| `scripts/chat.js` | Text console for the same agent |
| `scripts/fuzz.js` | Interruption fuzz test: random cut-ins against the real model and target, checking that no call throws, nothing but speech is spoken, and no action runs without a heard read-back and a clear yes |

## Speech recognizer comparison

`/stt` runs a listen-only call: the caller reads eleven fixed sentences and the server scores the transcript by word error rate. One run per recognizer, on a phone call to a Korean mobile number with a non-native English speaker:

| Recognizer | Word errors (of 38) | Exact sentences (of 11) |
|---|---|---|
| Deepgram nova-3 (default) | 2 | 7 |
| Deepgram flux | 5 | 8 |
| Google long | 6 | 7 |
| Google telephony | 7 | 8 |

A single run each is a small sample; it was enough to keep the default.

## Limits

- The target is a real running system but a small one built for this project: replicas are worker threads rather than containers, and the traffic is synthetic. Pointing the agent at Kubernetes, a metrics store and a pager means replacing the functions in `src/world.js`, which are the only place that knows about the operations API.
- The incident record (acknowledgement, status updates, pages to other people) lives in the call's memory; it is not sent to a real pager or chat tool.
- An inbound call waits about fifteen seconds for the alert, because the incident starts when the call does.
- English only.
- One server instance; a restart drops calls in progress.
- The outbound call does not detect voicemail. It speaks the greeting, waits, and hangs up on silence.

## License

MIT. See [LICENSE](LICENSE).
