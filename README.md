# On-call voice agent

A phone agent for the engineer who is on call. When an incident opens, it rings them, says what is broken, answers questions by looking things up, and carries out the fix they decide on. It runs a production action only after reading it back and hearing a clear "yes".

Built for the Twilio Voice AI Hackathon (Track 1, Voice AI Agent) on **Twilio Conversation Relay** and **Claude**.

## Why

A page at 3 a.m. gives the engineer a link. Before they can decide anything they have to find a laptop, sign in, and open dashboards, logs and the deploy history. This agent turns that into a two-minute phone call that works from bed or from a car:

> **Agent:** Hi, this is your AI on-call assistant, calling because an incident just opened. Checkout API is failing about eighteen percent of requests. Want the full briefing, or should I acknowledge it first?
> **Engineer:** Give me the briefing.
> **Agent:** Checkout API is failing about eighteen percent of checkout attempts. The likely cause is version two point thirty-one, deployed fourteen minutes ago, which moved the payment-token cache in-process. I'd suggest rolling back to two point thirty point four.
> **Engineer:** Roll it back.
> **Agent:** Okay. This will roll back checkout API from two point thirty-one to two point thirty point four. Say yes to run it, or no to cancel.
> **Engineer:** Yes.
> **Agent:** The rollback ran, and pods are being replaced now.
> *(the engineer waits)*
> **Agent:** It worked. Checkout API is healthy, with the error rate down to about point three percent.

The incident in this repository is simulated (`src/world.js`) and resets on every call, so anyone can try the full flow, including the rollback, without touching a real system.

## How it works

```mermaid
flowchart LR
    phone["Engineer's phone"]
    browser["Browser page<br/>(Twilio Voice SDK)"]
    subgraph Twilio
        voice["Programmable Voice<br/>number · TwiML App · outbound call"]
        relay["Conversation Relay<br/>speech-to-text · text-to-speech · barge-in"]
    end
    subgraph Server["Node.js server (Fastify)"]
        http["/twiml · /api/page · /api/token"]
        ws["/ws  (one session per call)"]
        gate["Confirmation gate<br/>(code, not the model)"]
        world["Simulated production<br/>metrics · logs · deploys"]
    end
    claude["Claude<br/>(streaming, tool use)"]
    dash["Live dashboard<br/>(server-sent events)"]

    phone <--> voice
    browser <--> voice
    voice -- "webhook" --> http
    http -- "TwiML: Connect + ConversationRelay" --> voice
    voice <--> relay
    relay <-- "WebSocket: transcript in, text tokens out" --> ws
    ws <--> claude
    claude -- "tool calls" --> world
    claude -- "request_action" --> gate
    gate -- "runs only after a heard read-back and a clear yes" --> world
    ws --> dash
```

1. A call reaches the server three ways: someone dials the number, someone uses the browser page, or the server pages an allow-listed number with the Twilio REST API.
2. Twilio asks `/twiml` what to do. The answer connects the call to Conversation Relay and points it at the server's WebSocket.
3. Conversation Relay does the audio. It sends each finished caller utterance as text and speaks whatever text the server streams back.
4. The server streams Claude's reply token by token, so speech starts while the model is still writing. Claude reads the incident through tools: incident summary, service status, deploy history, log search.
5. Safe actions (acknowledge, post a status update, page someone) run immediately. Rollback, restart and scale go through the confirmation gate below.

## How Twilio is used

| Twilio product | Used for |
|---|---|
| Conversation Relay | Speech-to-text, text-to-speech and interruption handling for every call, over one WebSocket |
| Programmable Voice | The phone number, the voice webhook, and outbound calls that page the engineer (`calls.create`) |
| Voice JavaScript SDK | Calling the agent from a browser tab with a short-lived access token scoped to one TwiML App |
| Request validation | Every webhook and the WebSocket handshake are checked against `X-Twilio-Signature` |
| Call status callbacks | Ringing, answered and no-answer states shown on the dashboard |
| Programmable Messaging | When the call ends, the engineer gets a one-message recap of what was done and the current error rate |

## Design decisions

**The model proposes; code disposes.** Claude cannot execute a rollback. It can only call `request_action`, which registers the action. The server then speaks the read-back itself, with fixed wording, and executes only when both of these hold:

- the caller heard it: if they talked over the read-back, Conversation Relay reports how much was played, and anything short of the full action means it is read again;
- the reply is a short, unmixed yes: "Yes", "Yes, go ahead". A long sentence that happens to contain "go ahead", or a question, does not count.

This came from a real failure during testing: a caller spoke over the read-back, said "Go ahead and prepare the rollback, and read back what it will do", and the rollback ran. The gate now rejects exactly that case.

**Only what was heard is remembered.** When the caller interrupts, generation stops and the conversation history keeps only the words that were actually played, so the agent never assumes the caller heard something they cut off.

**Answers come from lookups, not memory.** The model knows nothing about the system except what tools return. Metrics move within seconds, so the server tells the model when its last reading is out of date, and after an approved action it re-checks on its own and reports the result if the caller is quietly waiting.

**Written for the ear.** Replies are one or two sentences; the briefing is three. Version strings and service names are converted to speakable words in code (`v2.30.4` becomes "two point thirty point four"), and speech is released on word boundaries so a token split never breaks a number.

**Speech recognition errors are expected.** Domain words that the recognizer gets wrong on accented or noisy lines ("logs", "roll it back", "page") are corrected in code before the model sees them. When an utterance still makes no sense, the agent asks instead of guessing.

**A public phone line has to protect its owner.** Outbound calls go only to numbers listed in server configuration, behind an access code, with a cooldown and a daily cap. Inbound calls have a concurrency cap, a per-caller and overall daily cap, a daily budget of call minutes and a time limit. A silent line is nudged once and then closed. A Twilio usage trigger calls back when account spend crosses a threshold; the server then pauses the line for the day and texts the owner.

## Try it

- Browser: open the hosted page, enter the access code, press **Call from this browser**.
- Phone: dial the project number. Open the page with `?watch=phone` to follow the call live.
- Outbound: press **Trigger the incident** and the agent phones the configured on-call number.

The hosted address, phone number and access code are in the Devpost submission.

Things to say: "Give me the briefing." · "What do the logs say?" · "Who deployed it?" · "Acknowledge the incident." · "Roll it back." then "Yes." · "Did it work?" · "Post an update to the channel." · "That's all, thanks."

Things to try on purpose: cut in while it talks; say "No" at the confirmation; ask "Is that safe?" instead of answering yes or no; ask it to tell the channel you rolled back before you did.

## Run it yourself

Requirements: Node.js 22 or later, a Twilio account with a voice-capable number, an Anthropic API key, and a public HTTPS address for the server (ngrok works for development).

```bash
git clone <this repository>
cd oncall-voice-agent
npm install
cp .env.example .env    # then fill it in
npm run chat            # talk to the agent in text, no Twilio needed
npm start               # the voice server on :8080
```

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
| `SMS_SUMMARY` | `on` (default) texts the recap to the allow-listed number that was on the call; `off` disables it |

Deployment: `fly.toml` and the `Dockerfile` run the server as a single always-on machine on Fly.io. Call state is kept in memory, so run exactly one instance.

## Repository layout

| Path | Contents |
|---|---|
| `src/server.js` | HTTP routes, TwiML, the Conversation Relay WebSocket, signature validation, limits, live events |
| `src/agent.js` | One call: the Claude streaming loop, tools, confirmation gate, interruption and silence handling |
| `src/world.js` | The simulated incident: services, metrics that recover over time, logs, deploys, actions |
| `src/stt.js` | Speech recognizer profiles and a read-aloud test that scores them |
| `public/index.html` | Call page and live dashboard |
| `public/stt.html` | Speech recognition comparison page |
| `scripts/chat.js` | Text console for the same agent |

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

- The production environment is simulated. Connecting real monitoring and deploy tools means replacing the functions in `src/world.js`.
- English only.
- One server instance; a restart drops calls in progress.
- The outbound call does not detect voicemail. It speaks the greeting, waits, and hangs up on silence.

## License

MIT. See [LICENSE](LICENSE).
