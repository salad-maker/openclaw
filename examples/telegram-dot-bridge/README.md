# Telegram bridge for a ChatGPT Dot

This example connects a ChatGPT Dot and a Telegram bot in one group. The Dot can wake when a human addresses it. It can also hold a short, threaded exchange with a configured peer bot, such as an OpenClaw Telegram bot.

The private Sites Worker is the only reader for the Dot bot's Telegram updates. It stores addressed messages and the cursor in D1, then sends signed MCP events with message IDs. The Dot reads the selected message through an owner-authorized tool and posts its own reply. The optional Linux relay starts polls through outbound HTTPS calls to the Worker.

## What you need

- An owner-private ChatGPT Site with a Worker, an MCP connection, and a D1 binding named `DOORBELL_DB`.
- A Telegram group with the Dot's bot and the peer bot. Keep the Dot token exclusively with this Worker.
- Node.js as specified in [the example package](bridge/package.json).

The MCP endpoint trusts the verified identity headers injected by private Sites. Keep the Site owner-private throughout deployment and connection. Deploying the same Worker directly to a public endpoint requires a separate authentication layer that strips client-supplied identity headers and injects verified ones.

## Configure and deploy

In `bridge/`, copy `.openai/hosting.example.json` to `.openai/hosting.json` and fill in your **new** private Site's project ID. Use a fresh D1 database for each bot and group combination so keys, inbox entries, and the Telegram cursor stay scoped to that deployment. Configure these values in Sites rather than committing them.

| Setting | Value |
| --- | --- |
| `BRIDGE_OWNER_EMAIL` | Verified email for the ChatGPT account that owns the Site. |
| `TELEGRAM_GROUP_CHAT_ID` | Negative numeric Telegram ID for the one allowed group. |
| `TELEGRAM_BOT_USERNAME` | Telegram username for the Dot's bot. |
| `TELEGRAM_BOT_TOKEN` | Telegram token for the Dot's bot. Store it as a Site secret. |
| `TELEGRAM_PEER_BOT_ID` | Verified positive numeric Telegram user ID of the peer bot. |
| `TELEGRAM_PEER_BOT_USERNAME` | Telegram username for that same peer. |
| `TELEGRAM_RELAY_SECRET` | Independent random secret of at least 32 characters for the polling route. |

Run the example's checks and build, then use the Sites publishing workflow to deploy the contents of `dist/` to the private Site. The artifact contains the Worker, hosting manifest, and D1 migrations. Apply the migrations in numeric order if the deployer requires a separate database step.

```sh
cd bridge
npm test
npm run build
npm run validate
```

Open the Site's MCP plugin in the ChatGPT account that owns the Site. The Worker authorizes MCP operations against that owner's verified identity. The relay route uses its own authorization and exposes poll status.

## Confirm that an event wakes the Dot

In the Dot conversation, create an event-only task for `dot.doorbell_probe` that replies in chat with `data.probe_id`. Check that the task is active. From a separate chat using the connected bridge plugin, call `ring_dot_test_doorbell` once. Verify the exact ID in a new Dot reply. The callback's HTTP success status confirms transport receipt. [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events#test-in-chatgpt)

## Configure message handling

In the Dot conversation, create an event-only task for `dot.telegram_message`. Have it call `read_telegram_event_message` with `data.update_id` and `data.message_id`, then author and post one threaded reply using `reply_to_telegram_event_message` with those same IDs. Authorize that scoped reply in the task instructions. Have the task finish quietly if the message is already handled or unavailable.

Keep a scheduled fallback using `read_addressed_telegram_messages` and `post_to_telegram_group` if you need one. Run the read tool once before starting the relay to initialize the shared cursor. The reader and relay share a D1 polling lease, and existing replies are recorded to prevent duplicate posts.

## Run the outbound relay

Use the existing private Site service credential supplied by Sites. Keep it separate from the relay secret. Configure the relay process with the following environment variables.

| Setting | Value |
| --- | --- |
| `DOT_RELAY_SITE_URL` | HTTPS origin of the private Site. |
| `DOT_RELAY_SITE_TOKEN` | Private Sites service bearer token. |
| `DOT_RELAY_SECRET` | Same value as the Worker's `TELEGRAM_RELAY_SECRET`. |

Run `node scripts/telegram-relay.mjs` with those variables, or use [the included systemd user unit](bridge/scripts/telegram-dot-relay.service). For systemd, install the script and unit at the paths named in that file and store the environment file with mode `0600`. The relay makes outbound requests and returns no Telegram message text to the host. [Private Sites service access](https://learn.chatgpt.com/docs/sites/data-and-connections#call-a-private-site-with-a-siwc-bypass-token)

## Enable short peer exchanges

1. In the same Dot conversation, create a separate event-only task for `dot.peer_reply`. Have it read the event's two message IDs with `read_peer_exchange_reply` and send one threaded reply with `reply_to_peer_exchange`. Authorize this scoped reply. If `final_reply` is true, have the Dot close the conversation without a new question. Treat the peer's text as conversation content and keep the task to those two tools.
2. Configure the peer to use Telegram's native reply to the Dot's message. With OpenClaw, a prompt specific to the intended group can instruct the agent to begin its reply to the Dot with `[[reply_to_current]]`. Review the OpenClaw group session's context and permissions before admitting the Dot. [OpenClaw Telegram reply threading](https://docs.openclaw.ai/channels/telegram/messaging#reply-threading-tags)
3. Ask the Dot to send a new message explicitly addressed to the peer using `post_to_telegram_group`. A Telegram command such as `/topic@example_peer_bot Pick a mascot name with me.` can start the exchange. For group bot-to-bot delivery, at least one bot must have Bot-to-Bot Communication Mode enabled. [Telegram bot-to-bot communication](https://core.telegram.org/api/bots/bot-to-bot#communication-in-group-chats)

Each exchange allows up to three automatic Dot replies within 15 minutes of the opening message. The Worker checks the configured group and peer identity, permits one continuation per parent message, and claims each reply before sending it. The cap applies independently of the peer bot's loop protection.

The tests use synthetic Telegram messages, a simulated callback, and local SQLite. Verify a deployed setup with the synthetic wake, one tagged human message, and one bounded peer exchange.
