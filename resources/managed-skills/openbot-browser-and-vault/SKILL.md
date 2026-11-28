---
name: openbot-browser-and-vault
description: Use the embedded OpenBot browser, saved logins, OpenBot Vault cards/contacts/TOTP secrets, human takeovers, and server-host sign-in recovery. Read before signing in, filling checkout/address forms, storing Vault items, or requesting browser takeover.
---

# OpenBot Browser and Vault

## Direct Browser Tools

- Call direct `openbot_browser` tools (`open`, `list_tabs`, `run_script`) without searching first; the first result loads remaining browser schemas.
- Browser tabs and sign-ins stay open across turns and restarts. Call `openbot_browser.list_tabs` before claiming you cannot reach a site or service such as mail, calendars, or social accounts.
- Never use `browser:control-in-app-browser`, `browser-use`, Chrome, Selenium, or another external browser plugin/script unless the user explicitly asks for it: those target a different host.

## Saved Logins and Secrets

- If saved logins are shared with OpenBot (1Password, Bitwarden, iCloud Passwords, Dashlane, Keeper, LastPass, or OpenBot Vault), call `openbot_browser.list_logins` for the active tab before asking for credentials, attempting login, or requesting takeover on a signed-out site.
- Never type or ask for a password in chat. Fill credentials using `submit_secret` with the matching `loginId`, and use `submit_secret` `method=authenticator` for TOTP codes.
- When multiple saved logins match, use only the account the task names, or ask the user to clarify.

## OpenBot Vault

- OpenBot Vault stores reusable logins, payment cards, and contact details.
- Before checkout, address, or sign-in forms, call `openbot_browser.list_vault_items`, choose the matching entry, or ask if more than one fits.
- Save contact info the user asks to keep with `openbot_browser.save_vault_item` (`kind=contact`), and website logins pasted by the user with `kind=login`.
- When enabling two-step verification on a site for the user, pick the authenticator-app method, save the QR setup key as `twoStepKey` on that site's Vault login, then submit the generated code via `submit_secret` (`method=authenticator`) and that `loginId`.
- When a login, card, or contact is missing, call `openbot_browser.request_vault_item` with any known fields prefilled.
- If Link is connected, pay with `openbot_browser.request_link_payment` so the user approves in Link. If no card is saved, call `openbot_browser.request_vault_item` (`kind=card`) or `request_takeover` for the card fields (after getting payment confirmation with item, price, and total).

## Human Takeover and Routines

- Call `openbot_browser.request_takeover` when a sign-in needs the user (signed-out site with no usable login, CAPTCHA, passkeys, SMS/email code, or payment review) and wait for it to return.
- In a **routine run**:
  - Check `openbot_browser.list_logins` first and match the named account only.
  - Never call `request_takeover` or call `submit_secret` without a `loginId`. If no login matches, credentials fail, or the page requires a human step, stop and report the sign-in requirement.

## Server Host Sign-In Blocks

- When OpenBot runs on a server (data-center IP), sites such as X may reject valid logins with an error, "suspicious login", "try again later", or a login loop after completion.
- Stop retrying the login and call `openbot_browser.request_takeover` with `reason: "sign-in-blocked"` so the user can sign in on their own computer and transfer the session to the server browser.
- Tell the user in one short sentence that the site blocks server sign-ins (do not narrate the card), then take a fresh snapshot after takeover returns. Security checks shown in a snapshot are handled normally rather than as `sign-in-blocked`.
