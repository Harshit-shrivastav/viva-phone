# What this costs, and what has to be true before judges can call

Figures are from Twilio's own pricing pages, read 24 Dec 2026. Rates change; re-check before committing money.

## Why a trial cannot carry the submission

From Twilio's trial docs (https://www.twilio.com/docs/usage/trials), a trial account:

- **expires 30 days after sign-up.** An account created on 24 Dec 2026 dies around 23 Jan 2027 — before judging even opens on 4 Feb 2027.
- **is restricted to the sign-up country**, determined by the phone number used at registration. His is an Indian number, so a trial can only call and receive within India. A judge in the US dialling the trial number does not get through, and the agent cannot call a US number.
- **can only call verified numbers** (max 5 per account), so an outbound trigger to a judge's own number does not work either.
- **has no Conversation Relay**, which is the API the hackathon is judged on.
- plays Twilio's trial message to callers.

So the trial is a development environment. The submission needs an upgraded account.

## Upgrading

The upgrade flow asks for tax details, a starting balance, and card details. Two paths:

| Path | Upfront charge | Notes |
| --- | --- | --- |
| Upgrade with the hackathon's $25 promo code | **$0** — the payment step reads "PROMO CODE / Applied" instead of a starting balance | Card details are still collected, and auto-recharge must be switched off so nothing is charged later |
| Upgrade paying the minimum starting balance | **$20** (Twilio's documented minimum) | Then apply the promo code later as extra credit once it arrives |

Either way a card (or PayPal) goes on the account. Nothing else in this project spends money.

The promo code is worth **USD $25**, one per entrant, requested through the form in the hackathon's Resources tab, closes 22 Jan 2027 12:00 PM PT, three business days to process, and fulfilment was paused 23 Dec – 4 Jan. Codes expire 25 Jan 2027 5:00 PM PT.

## What a judge's call costs

Rates below are Twilio's published pay-as-you-go prices.

| Item | Price |
| --- | --- |
| US local number | $1.15 / month |
| Inbound call to that number (US) | $0.0085 / min |
| Conversation Relay | $0.07 / min |
| Outbound to US/Canada | $0.0140 / min |
| Media Streams (the fallback path) | $0.0044 / min |
| India inbound (if the number were Indian) | $0.0699 / min local, $0.0496 / min mobile |

A five-minute judge call on the US number with Conversation Relay is about **$0.40**. Thirty judge calls is about **$12**. Recording a demo costs pennies. The number itself is $1.15 a month for the two months that matter (Jan–Feb): about **$2.30**.

So the realistic total for a judged entry is **$15–20 of Twilio credit**, which the $25 promo code covers. Without the promo, the $20 minimum balance covers it.

## What still has to be tested from outside

- **A real outside caller reaching the agent.** Not our own browser, not a call we place. Until someone dials the number from a phone that is not ours and gets a conversation, "judges can dial this" is unproven.
- **Outbound to a US number** from an Indian account. International calling is governed by geo-permissions in the Voice settings and may be off by default; it also needs the destination to be permitted.
- **Number purchase from an Indian account.** Twilio shows the address requirement for each number type in the number search; US local numbers normally need only an address on file, but confirm at purchase rather than assume.
- **Latency on a real PSTN call**, which is worse than the browser path and is what judges will hear.

## The rule this project follows

Test calls use synthetic notes — a made-up chapter, a made-up student — never a real student's notes. Nothing in the deployed demo stores a caller's notes; the report page keeps the questions and answers for fourteen days and nothing else.
