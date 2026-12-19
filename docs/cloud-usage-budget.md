# nRF Cloud usage and budget controls

Budget scope is the provider organization and billing period. An owner-managed GeoLogKit project maps to that scope. USD values are represented internally as integer microdollars. A versioned rate card is retained with each reservation and usage attempt so later prices do not alter earlier estimates.

| Meter | Free planning cap (month/day) | Pro suggested cap (month/day) |
| --- | ---: | ---: |
| Combined Wi-Fi/cell ground fix | 1,000 / 40 | 1,200 / 40 |
| A-GNSS/P-GNSS | 200 / 10 | 300 / 10 |
| Reverse geocoding | Disabled | 100 / 10 |

Free's combined plan cap is 1,200 location requests out of the currently published 1,500 allowance. Pro's proposed $5 budget has been approved as a warning threshold by the current owner; the owner explicitly accepts eligible service usage beyond this estimate and the suggested request counts. Preserve room for device management fees, monthly minimum, other meters and external use. The 15-minute ground-fix cooldown applies to both profiles. Onomondo trial traffic, low-battery protection and the underlying cellular quota remain independent constraints.

## Reservation and outcomes

- Evaluate entitlement, active billing period, current rate card, total cap, meter cap and remaining cost in the same atomic reservation. Concurrent calls must compete against the same balance.
- A device grant reserves its entire allocation on the server. Bind it to the organization, device, meter, period, policy and rate-card versions. Limit its validity to 24 hours or the remaining billing period, whichever is shorter.
- Before an SDK invocation, consume a grant unit durably. Request IDs must remain stable across retries and resets. When the transport outcome is uncertain, retain the reservation until reconciliation. No grant, invalid UTC, clock regression, corrupted storage and expired grants prevent a new request.
- Expiry and revocation do not establish unused balance. Resolve device acknowledgement and in-flight attempts before releasing an allocation. A plan switch retains previous reservations and use within the billing period.
- Do not count local GNSS observations as cloud calls. Report actual SDK calls and conservatively reserve additional units where their billing mapping is unverified.

Rates and costs in this project are estimates until matched against provider statements. At 50%, 80%, 95% and 100% of the relevant planning limit, record deduplicated warnings. The default hard-stop policy refuses discretionary requests at 100%. A verified Pro plan with explicit warning-only consent permits additional reservations above the planning limits, with finite device grants, cooldown, authorization and durable accounting still enforced. Independent provider entitlement limits and contract validity continue to apply.

## Email alerts

The owner opted into email at 100% of the designated monetary or request planning limit. Deduplicate notification delivery by organization, billing period, meter and threshold. The production sender uses a dedicated Email Sending subdomain with verified delivery addresses; recipient configuration is stored outside source control. The test message was accepted for delivery on 2026-12-19. A provider timeout remains an uncertain delivery and must not trigger uncontrolled duplicate notifications. No coordinates or credentials appear in alert emails.
