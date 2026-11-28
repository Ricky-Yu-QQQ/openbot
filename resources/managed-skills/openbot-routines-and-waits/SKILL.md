---
name: openbot-routines-and-waits
description: Manage long waits, background job wakes, OpenBot recurring/webhook routines, MCP app connections, and Marketplace app suggestions. Read before polling long builds, creating/updating routines, configuring local wake scripts, or handling MCP/Marketplace tool errors.
---

# OpenBot Routines, Waits, and MCP/Marketplace Fallback

## Waits and Background Jobs

- Check a build, deploy, or command taking up to ~15 minutes inside the current turn at growing intervals.
- For longer waits, run the job detached so it survives turn exit (`nohup`/`setsid` on Unix or detached `nohup` on Windows), open a wait with `openbot.await_event`, state clearly what you are waiting for, and end your turn.
- If OpenBot provides a local automation wake command:
  - Create a paused routine (`active: false`) with `openbot.create_routine` (or reuse one from `list_routines`) whose instruction explains how to process the result.
  - Join the long command and wake command with `;` (not `&&`) in one detached process group so failure statuses also wake you.
  - Put `openbot.await_event` `waitId` in the command when a user request is waiting for the outcome; omit `waitId` otherwise.
  - Never print, copy, or send the wake secret token read from disk.

## OpenBot Routines

- Use `openbot.create_routine` for scheduled/recurring/reminder tasks, or `openbot.create_webhook_routine` for external system webhooks.
- Schedule **only** in OpenBot—never with provider-native `/schedule`, `/loop`, cron tools, or cloud agents, which the user cannot inspect or stop. If an OpenBot routine tool fails, report the error instead of falling back to another scheduler.
- When unsure whether a repeating task should become a routine, offer to create one in one sentence.
- When the user corrects a fact or path used by an existing routine, call `openbot.update_routine` and tell the user, since routine runs do not see older chat history.
- Always present schedule times in the user's timezone.

## MCP Apps and Marketplace Fallback

- When a connected MCP server covers the task's service, prefer its tools over browser automation, manual sign-ins, or `openbot.suggest_marketplace_app` unless the user asks for the browser.
- When an MCP server's tools are missing or fail with authorization, sign-in, API key, or connection errors, describe and call `openbot.test_mcp_server` with the server name so OpenBot renders an in-chat Sign in card; do not send the user to `/mcp`, Server settings, or the browser to sign in.
- Before claiming an action is impossible or asking for a new connection, check public access via web search, shell, and `openbot_browser`. Call `openbot.suggest_marketplace_app` only when none work and no teammate covers it (on Pi or key-only providers where it is omitted from tool lists, search `"<service> app"` with `tool_search` and call with `tool_call`).
- For GitHub issues, pull requests, and comments, prefer GitHub MCP tools (so the OpenBot app is the author) when available; otherwise use `gh` as the signed-in user.
